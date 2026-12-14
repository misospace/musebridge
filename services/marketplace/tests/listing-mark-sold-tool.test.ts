import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  HmacGrantAuthorizer,
  DenyAllAuthorizer,
  canonicalActionInput,
  subjectDigest,
  type ActionRequest
} from '../src/authorization.js';
import { InMemoryGrantConsumptionStore } from '../src/grant-state.js';
import { FixtureBackend, FixtureProviderState, ProviderError, type ListingPublishReceipt, type MarketplaceBackend } from '../src/backend.js';
import {
  markListingSoldSuccessSchema,
  type MarkListingSoldInput,
  type PreparedListing
} from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const TOOL = 'marketplace_listing_mark_sold';

type CallToolHandler = (
  request: { id?: unknown; params: { name: string; arguments?: Record<string, unknown> } },
  extra: { signal: AbortSignal }
) => Promise<unknown>;

type CapturedHandlers = { call?: CallToolHandler; list?: (...args: unknown[]) => unknown };

function captureHandlers(): { server: Server; handlers: CapturedHandlers } {
  const handlers: CapturedHandlers = {};
  const server = {
    registerCapabilities: () => undefined,
    setRequestHandler: (schema: unknown, handler: (...args: unknown[]) => unknown) => {
      if (schema === CallToolRequestSchema) handlers.call = handler as unknown as CallToolHandler;
      else if (schema === ListToolsRequestSchema) handlers.list = handler;
    }
  };
  return { server: server as unknown as Server, handlers };
}

function register(primary: MarketplaceBackend, options: MarketplaceToolOptions = {}): CapturedHandlers {
  const { server, handlers } = captureHandlers();
  registerMarketplaceTools(server, primary, { error: vi.fn() }, options);
  return handlers;
}

type ToolCallResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent: { ok: boolean } & Record<string, unknown>;
  isError?: boolean;
};

async function invoke(handlers: CapturedHandlers, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  expect(handlers.call).toBeDefined();
  const result = await handlers.call!({ id: 1, params: { name, arguments: args } }, { signal: new AbortController().signal });
  return result as unknown as ToolCallResult;
}

function markSoldInput(overrides: Partial<MarkListingSoldInput> = {}): MarkListingSoldInput {
  return { idempotency_token: 'marksold-0123456789abcdef', listing_id: 'fixture-own-bike-001', ...overrides };
}

function payloadDigest(input: MarkListingSoldInput): string {
  return subjectDigest({ idempotency_token: input.idempotency_token, listing_id: input.listing_id });
}

function freshFixtureBackend(): FixtureBackend {
  return new FixtureBackend(undefined, undefined, new FixtureProviderState());
}

type GrantFields = {
  grant_id: string;
  provider: string;
  account: string;
  surface: string;
  action: string;
  subject_digest: string;
  expires_at: string;
};

function signEnvelope(grant: GrantFields): { grant: GrantFields; signature: string } {
  return { grant, signature: createHmac('sha256', SECRET).update(canonicalActionInput(grant), 'utf8').digest('hex') };
}

function buildGrant(input: MarkListingSoldInput, overrides: Partial<GrantFields> = {}): { grant: GrantFields; signature: string } {
  return signEnvelope({
    grant_id: 'grant-0123456789abcdef0123456789',
    provider: 'facebook',
    account: 'default',
    surface: 'marketplace',
    action: TOOL,
    subject_digest: payloadDigest(input),
    expires_at: EXPIRES_AT,
    ...overrides
  });
}

type MarkSoldBehavior = 'marked_sold' | 'other-listing' | 'unknown' | 'timeout' | 'submit-upstream' | 'upstream' | 'session-invalid';

function fakeMarketplace(behavior: MarkSoldBehavior) {
  const calls = { markListingSold: 0 };
  const backend: MarketplaceBackend = {
    name: 'fixture',
    search: () => ({ listings: [], coverage: { scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' } }),
    fetch: () => null,
    listOwnListings: () => ({ account: { id: 'fake-account', name: 'Fake Seller' }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete' }),
    markListingSold: () => {
      calls.markListingSold += 1;
      if (behavior === 'marked_sold') return { status: 'marked_sold', listing_id: 'fixture-own-bike-001' };
      if (behavior === 'other-listing') return { status: 'marked_sold', listing_id: 'fixture-own-chair-002' };
      if (behavior === 'unknown') return { status: 'unknown' };
      if (behavior === 'timeout') throw new ProviderError('TIMEOUT', 'The backend operation exceeded its deadline.');
      if (behavior === 'submit-upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing status transition could not be confirmed.', { submit_triggered: true });
      if (behavior === 'upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing status transition was rejected before submit.');
      if (behavior === 'session-invalid') throw new ProviderError('SESSION_INVALID', 'The marketplace session is no longer valid.');
      throw new Error('unreachable mark-sold behavior');
    }
  };
  return { backend, calls };
}

describe('marketplace_listing_mark_sold grant enforcement', () => {
  it('marks sold exactly once with a grant bound to the payload digest and reports a confirmed transition', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('marked_sold');
    const approvalGrant = vi.fn((_request: ActionRequest) => buildGrant(input));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'marked_sold',
      listing_id: 'fixture-own-bike-001',
      idempotency_token: input.idempotency_token
    });
    expect(calls.markListingSold).toBe(1);
    expect(approvalGrant).toHaveBeenCalledTimes(1);
    expect(approvalGrant.mock.calls[0]?.[0]).toMatchObject({
      provider: 'facebook',
      account: 'default',
      surface: 'marketplace',
      action: TOOL,
      subjectDigest: subjectDigest({ idempotency_token: input.idempotency_token, listing_id: input.listing_id })
    });
  });

  it('binds the grant to the exact payload: a digest over different listing content is refused without marking sold', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('marked_sold');
    const approvalGrant = vi.fn((_request: ActionRequest) =>
      buildGrant(input, { subject_digest: payloadDigest(markSoldInput({ listing_id: 'fixture-own-chair-002' })) }));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.markListingSold).toBe(0);
  });

  it('fails closed with APPROVAL_REQUIRED when no grant is presented and marks nothing sold', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('marked_sold');
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'APPROVAL_REQUIRED', message: 'A valid approval grant is required for this action.' } });
    expect(calls.markListingSold).toBe(0);
  });

  it('fails closed under a deny-all authorizer: a write is never self-approved', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('marked_sold');
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(calls.markListingSold).toBe(0);
  });

  it('consumes the grant on first use and refuses a replay of the same grant id without marking sold again', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('marked_sold');
    const envelope = buildGrant(input);
    const approvalGrant = vi.fn(() => envelope);
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'marked_sold' });

    const second = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The approval grant has already been used.' } });

    expect(calls.markListingSold).toBe(1);
  });
});

describe('marketplace_listing_mark_sold outcomes', () => {
  it('reports an unconfirmed submit as unknown with reconcile guidance and never resubmits', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('unknown');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'unknown',
      listing_id: null,
      idempotency_token: input.idempotency_token,
      reconciliation: 'reconcile_before_retry'
    });
    expect(calls.markListingSold).toBe(1);
  });

  it('maps a post-submit timeout to unknown without resubmitting', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('timeout');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });
    expect(calls.markListingSold).toBe(1);
  });

  it('maps a submit-triggered upstream failure to unknown without resubmitting', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('submit-upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown' });
    expect(calls.markListingSold).toBe(1);
  });

  it('keeps a pre-submit failure as a typed error, not unknown: the caller learns nothing was marked sold', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing status transition was rejected before submit.' } });
    expect(calls.markListingSold).toBe(1);
  });

  it('surfaces a challenge/session failure as a typed error for the manual flow and never marks sold autonomously', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('session-invalid');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'SESSION_INVALID', message: 'The marketplace session is no longer valid.' } });
    expect(calls.markListingSold).toBe(1);
  });

  it('rejects a receipt naming a different listing than the grant authorized', async () => {
    const input = markSoldInput();
    const { backend, calls } = fakeMarketplace('other-listing');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(calls.markListingSold).toBe(1);
  });
});

describe('marketplace_listing_mark_sold provider reconciliation boundary', () => {
  function hmacAuthorizer() {
    return new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
  }

  function ambiguousSubmit(provider: FixtureBackend) {
    const calls = { markListingSold: 0 };
    const backend: MarketplaceBackend = {
      name: provider.name,
      search: (input, signal) => provider.search(input, signal),
      fetch: (input, signal) => provider.fetch(input, signal),
      listOwnListings: (input, signal) => provider.listOwnListings(input, signal),
      markListingSold: (input, signal) => {
        calls.markListingSold += 1;
        const receipt = provider.markListingSold(input, signal);
        if (calls.markListingSold === 1) throw new ProviderError('TIMEOUT', 'The listing status transition timed out after its submit went out.');
        return receipt;
      }
    };
    return { backend, calls };
  }

  async function ownListingRows(handlers: CapturedHandlers): Promise<Array<Record<string, unknown>>> {
    const page = await invoke(handlers, 'marketplace_my_listings', {});
    expect(page.isError).toBe(false);
    return page.structuredContent.listings as Array<Record<string, unknown>>;
  }

  it('keeps a confirmed transition in the own-listings state the reconcile read serves', async () => {
    const input = markSoldInput();
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const marked = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(marked.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-bike-001' });

    const rows = await ownListingRows(handlers);
    const transitioned = rows.find(({ id }) => id === 'fixture-own-bike-001');
    expect(transitioned).toMatchObject({ status: 'sold' });
  });

  it('serves the same own-listings window on repeated reads: the transition instant is recorded once, not per read', async () => {
    const input = markSoldInput();
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const marked = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(marked.structuredContent).toMatchObject({ ok: true, status: 'marked_sold' });

    const first = await invoke(handlers, 'marketplace_my_listings', {});
    const second = await invoke(handlers, 'marketplace_my_listings', {});
    const instantOf = (result: ToolCallResult) =>
      (result.structuredContent.listings as Array<{ id: string; updated_at: string | null }>)
        .find(({ id }) => id === 'fixture-own-bike-001')?.updated_at;

    expect(instantOf(first)).not.toBeNull();
    expect(instantOf(second)).toBe(instantOf(first));
    expect(second.structuredContent.digest).toBe(first.structuredContent.digest);
  });

  it('reconciles an ambiguous submit through the own-listings read and dedupes the retried transition to the original', async () => {
    const input = markSoldInput();
    const { backend, calls } = ambiguousSubmit(freshFixtureBackend());
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(input, { grant_id: `grant-recon-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });

    const reconciled = await ownListingRows(handlers);
    expect(reconciled.find(({ id }) => id === 'fixture-own-bike-001')).toMatchObject({ status: 'sold' });

    const retry = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-bike-001' });

    expect(calls.markListingSold).toBe(2);
    const final = await ownListingRows(handlers);
    expect(final.filter(({ id }) => id === 'fixture-own-bike-001')).toHaveLength(1);
    expect(final.find(({ id }) => id === 'fixture-own-bike-001')).toMatchObject({ status: 'sold' });
  });

  it('refuses a token reused under a different approved payload instead of returning the unrelated prior receipt', async () => {
    const input = markSoldInput();
    const changed = markSoldInput({ listing_id: 'fixture-own-chair-002' });
    const backend = freshFixtureBackend();
    const grants = [buildGrant(input), buildGrant(changed, { grant_id: 'grant-changed-0123456789abcdef' })];
    let grantIndex = 0;
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => grants[grantIndex++]!) });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-bike-001' });

    const second = await invoke(handlers, TOOL, { idempotency_token: changed.idempotency_token, listing_id: changed.listing_id });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The idempotency token is already bound to a different mark-sold payload.' }
    });

    const rows = await ownListingRows(handlers);
    expect(rows.find(({ id }) => id === 'fixture-own-chair-002')).toMatchObject({ status: 'pending' });
  });

  it('reconciles the replayed token through a shared provider state across a simulated backend reconstruction', async () => {
    // A shared-provider-state simulation, NOT restart evidence: two backend instances in this one
    // Node process share one provider state, standing in for a service re-assembled over surviving
    // provider state. A fresh grant on the second instance reconciles to the original transition
    // instead of transitioning the listing a second time. Durability across a real process restart or
    // a second replica is unverified by any test here — a mandatory gate before any live write enables
    // (docs/seller-listing-contract-research.md gate 4).
    const input = markSoldInput();
    const providerState = new FixtureProviderState();

    const before = register(new FixtureBackend(undefined, undefined, providerState), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-bike-001' });

    const after = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reconstruct-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-bike-001' });

    const rows = await ownListingRows(after);
    expect(rows.filter(({ id }) => id === 'fixture-own-bike-001')).toHaveLength(1);
    expect(rows.find(({ id }) => id === 'fixture-own-bike-001')).toMatchObject({ status: 'sold' });
  });

  it('reconciles a replay across a re-assembled backend through the default shared provider state', async () => {
    // The default wiring — the service assembles `new FixtureBackend()` with no state — keeps the
    // contract's cross-instance dedupe without injection: provider state outlives the backend
    // instance within this one process, so a re-assembled backend reconciles the replayed token to
    // the original transition. Like the injected-state case, this is a reconstruction simulation, not
    // evidence of durability across a real restart or replica.
    const input = markSoldInput({ listing_id: 'fixture-own-shelf-005', idempotency_token: 'marksold-reconstruct-0123456789' });

    const before = register(new FixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-shelf-005' });

    const after = register(new FixtureBackend(), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reassemble-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-own-shelf-005' });

    const rows = await ownListingRows(after);
    expect(rows.filter(({ id }) => id === 'fixture-own-shelf-005')).toHaveLength(1);
    expect(rows.find(({ id }) => id === 'fixture-own-shelf-005')).toMatchObject({ status: 'sold' });
  });

  it('refuses to mark a listing that is not active', async () => {
    const input = markSoldInput({ listing_id: 'fixture-own-lamp-003' });
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'Only an active listing can be marked sold.' }
    });
  });

  it('refuses to mark a listing that does not exist', async () => {
    const input = markSoldInput({ listing_id: 'nonexistent-listing-999' });
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  // The fixture's provider state is one object, so an independently initialized provider can neither
  // confirm a transition another provider made nor serve another provider's override for a listing id
  // that happens to collide.
  const PUBLISHED_LISTING: PreparedListing = {
    status: 'draft',
    title: 'Synthetic kayak',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    description: '',
    images: []
  };

  function providerWithOwnState(): FixtureBackend {
    return new FixtureBackend(undefined, undefined, new FixtureProviderState());
  }

  function publishTo(provider: FixtureBackend, idempotencyToken: string): ListingPublishReceipt {
    return provider.publishListing(
      { idempotency_token: idempotencyToken, listing: PUBLISHED_LISTING },
      new AbortController().signal
    );
  }

  it('refuses a replayed transition in an independently initialized provider that holds no such listing', async () => {
    // Provider A publishes its first listing and marks it sold. Provider B is independently
    // initialized: its own provider state holds no such listing, so replaying A's token against B
    // must not report a confirmed transition for a listing B never transitioned.
    const providerA = providerWithOwnState();
    expect(publishTo(providerA, 'pubtok-provider-a-012345')).toMatchObject({ status: 'published', listing_id: 'fixture-published-001' });
    expect(providerA.markListingSold({ idempotency_token: 'marksold-provider-a-0123', listing_id: 'fixture-published-001' }, new AbortController().signal))
      .toMatchObject({ status: 'marked_sold', listing_id: 'fixture-published-001' });

    const input = markSoldInput({ idempotency_token: 'marksold-provider-a-0123', listing_id: 'fixture-published-001' });
    const handlers = register(providerWithOwnState(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  it("keeps a colliding listing id in an independently initialized provider out of another provider's sold override", () => {
    const providerA = providerWithOwnState();
    publishTo(providerA, 'pubtok-provider-a-012345');
    providerA.markListingSold({ idempotency_token: 'marksold-provider-a-0123', listing_id: 'fixture-published-001' }, new AbortController().signal);

    // Provider B's own first create reuses the same synthetic id, because ids are scoped to one
    // provider. B must still serve its own listing as active: the override belongs to A.
    const providerB = providerWithOwnState();
    expect(publishTo(providerB, 'pubtok-provider-b-012345')).toMatchObject({ status: 'published', listing_id: 'fixture-published-001' });

    const rows = providerB.listOwnListings({ limit: 10 }, new AbortController().signal).listings;
    expect(rows.filter(({ id }) => id === 'fixture-published-001')).toHaveLength(1);
    expect(rows.find(({ id }) => id === 'fixture-published-001')).toMatchObject({ status: 'active' });
  });

  it('reconciles a replay across a reconstructed backend over the same provider state and a published listing', async () => {
    const providerState = new FixtureProviderState();
    const before = new FixtureBackend(undefined, undefined, providerState);
    expect(publishTo(before, 'pubtok-provider-a-012345')).toMatchObject({ status: 'published', listing_id: 'fixture-published-001' });
    before.markListingSold({ idempotency_token: 'marksold-provider-a-0123', listing_id: 'fixture-published-001' }, new AbortController().signal);

    const input = markSoldInput({ idempotency_token: 'marksold-provider-a-0123', listing_id: 'fixture-published-001' });
    const handlers = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reconstruct-published-0123' }))
    });

    const retry = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'marked_sold', listing_id: 'fixture-published-001' });

    const rows = await ownListingRows(handlers);
    expect(rows.filter(({ id }) => id === 'fixture-published-001')).toHaveLength(1);
    expect(rows.find(({ id }) => id === 'fixture-published-001')).toMatchObject({ status: 'sold' });
  });
});

describe('marketplace_listing_mark_sold input validation and schema invariants', () => {
  it('refuses a mark-sold input that is not exactly { idempotency_token, listing_id } as InvalidParams', async () => {
    const input = markSoldInput();
    const backend = new FixtureBackend();
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer() });
    const invalid: Array<Record<string, unknown>> = [
      { listing_id: input.listing_id },
      { idempotency_token: input.idempotency_token },
      { idempotency_token: input.idempotency_token, listing_id: input.listing_id, extra: true },
      { idempotency_token: 'short', listing_id: input.listing_id },
      { idempotency_token: input.idempotency_token, listing_id: '' },
      { idempotency_token: input.idempotency_token, listing_id: { unexpected: true } }
    ];
    for (const args of invalid) {
      await expect(invoke(handlers, TOOL, args)).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  it('refuses a marked_sold result that names no id and an unknown result that names an identity', () => {
    const base = { ok: true, backend: 'fixture', idempotency_token: 'marksold-0123456789abcdef' };
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'marked_sold', listing_id: 'x' }).success).toBe(true);
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'marked_sold', listing_id: null }).success).toBe(false);
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null, reconciliation: 'reconcile_before_retry' }).success).toBe(true);
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: 'x', reconciliation: 'reconcile_before_retry' }).success).toBe(false);
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null }).success).toBe(false);
    expect(markListingSoldSuccessSchema.safeParse({ ...base, status: 'marked_sold', listing_id: 'x', reconciliation: 'reconcile_before_retry' }).success).toBe(false);
  });
});

describe('marketplace_listing_mark_sold registration', () => {
  it('fails registration without an authorizer, so the write tool is never served unapproved', () => {
    const marketplace = new FixtureBackend();
    // The publish and edit paths are withheld here so the guard's failure names the mark-sold tool
    // itself.
    Object.defineProperty(marketplace, 'publishListing', { value: undefined, configurable: true });
    Object.defineProperty(marketplace, 'editListing', { value: undefined, configurable: true });
    const { server } = captureHandlers();

    expect(() => registerMarketplaceTools(server, marketplace, { error: vi.fn() }, {}))
      .toThrow('Tool marketplace_listing_mark_sold requires an authorizer for write actions');
  });

  it('is advertised only when the wired backend implements a mark-sold path', async () => {
    const withMarkSold = captureHandlers();
    registerMarketplaceTools(withMarkSold.server, new FixtureBackend(), { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWith = (await withMarkSold.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWith.tools.map(({ name }) => name)).toContain(TOOL);

    const withoutMarkSold = new FixtureBackend();
    Object.defineProperty(withoutMarkSold, 'markListingSold', { value: undefined, configurable: true });
    const bare = captureHandlers();
    registerMarketplaceTools(bare.server, withoutMarkSold, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWithout = (await bare.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWithout.tools.map(({ name }) => name)).not.toContain(TOOL);
  });

  it('is withheld when the backend offers a mark-sold path but no own-listings reconciliation read', async () => {
    const markSoldOnly = new FixtureBackend();
    Object.defineProperty(markSoldOnly, 'listOwnListings', { value: undefined, configurable: true });
    const handlers = register(markSoldOnly, { authorizer: new DenyAllAuthorizer() });

    const listed = (await handlers.list!()) as { tools: Array<{ name: string }> };
    const names = listed.tools.map(({ name }) => name);
    expect(names).not.toContain(TOOL);
    expect(names).not.toContain('marketplace_my_listings');
    await expect(invoke(handlers, TOOL, markSoldInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });

  it('rejects a mark-sold call as an unknown tool when the backend lacks a mark-sold path', async () => {
    const withoutMarkSold = new FixtureBackend();
    Object.defineProperty(withoutMarkSold, 'markListingSold', { value: undefined, configurable: true });
    const handlers = register(withoutMarkSold, { authorizer: new DenyAllAuthorizer() });

    await expect(invoke(handlers, TOOL, markSoldInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });
});
