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
  removeListingSuccessSchema,
  type PreparedListing,
  type RemoveListingInput
} from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const TOOL = 'marketplace_listing_remove';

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

function removeInput(overrides: Partial<RemoveListingInput> = {}): RemoveListingInput {
  return { idempotency_token: 'remove-0123456789abcdef', listing_id: 'fixture-own-bike-001', ...overrides };
}

function payloadDigest(input: RemoveListingInput): string {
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

function buildGrant(input: RemoveListingInput, overrides: Partial<GrantFields> = {}): { grant: GrantFields; signature: string } {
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

type RemoveBehavior = 'removed' | 'other-listing' | 'unknown' | 'timeout' | 'submit-upstream' | 'upstream' | 'session-invalid';

function fakeMarketplace(behavior: RemoveBehavior) {
  const calls = { removeListing: 0 };
  const backend: MarketplaceBackend = {
    name: 'fixture',
    search: () => ({ listings: [], coverage: { scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' } }),
    fetch: () => null,
    listOwnListings: () => ({ account: { id: 'fake-account', name: 'Fake Seller' }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete' }),
    removeListing: () => {
      calls.removeListing += 1;
      if (behavior === 'removed') return { status: 'removed', listing_id: 'fixture-own-bike-001' };
      if (behavior === 'other-listing') return { status: 'removed', listing_id: 'fixture-own-chair-002' };
      if (behavior === 'unknown') return { status: 'unknown' };
      if (behavior === 'timeout') throw new ProviderError('TIMEOUT', 'The backend operation exceeded its deadline.');
      if (behavior === 'submit-upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing removal could not be confirmed.', { submit_triggered: true });
      if (behavior === 'upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing removal was rejected before submit.');
      if (behavior === 'session-invalid') throw new ProviderError('SESSION_INVALID', 'The marketplace session is no longer valid.');
      throw new Error('unreachable remove behavior');
    }
  };
  return { backend, calls };
}

describe('marketplace_listing_remove grant enforcement', () => {
  it('removes exactly once with a grant bound to the payload digest and reports a confirmed deletion', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const approvalGrant = vi.fn((_request: ActionRequest) => buildGrant(input));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'removed',
      listing_id: 'fixture-own-bike-001',
      idempotency_token: input.idempotency_token
    });
    expect(calls.removeListing).toBe(1);
    expect(approvalGrant).toHaveBeenCalledTimes(1);
    expect(approvalGrant.mock.calls[0]?.[0]).toMatchObject({
      provider: 'facebook',
      account: 'default',
      surface: 'marketplace',
      action: TOOL,
      subjectDigest: subjectDigest({ idempotency_token: input.idempotency_token, listing_id: input.listing_id })
    });
  });

  it('binds the grant to the exact payload: a digest over a different listing id is refused without removing', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const approvalGrant = vi.fn((_request: ActionRequest) =>
      buildGrant(input, { subject_digest: payloadDigest(removeInput({ listing_id: 'fixture-own-chair-002' })) }));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.removeListing).toBe(0);
  });

  it('refuses a mark-sold grant even when its digest matches: removal authorization is distinct', async () => {
    // Removal is a separate action with its own authorization: a grant minted for the mark-sold
    // action never authorizes a remove, even when its payload digest covers the same listing and
    // token, because the authorizer matches the grant action against the requested action.
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const approvalGrant = vi.fn((_request: ActionRequest) => buildGrant(input, { action: 'marketplace_listing_mark_sold' }));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.removeListing).toBe(0);
  });

  it('fails closed with APPROVAL_REQUIRED when no grant is presented and removes nothing', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'APPROVAL_REQUIRED', message: 'A valid approval grant is required for this action.' } });
    expect(calls.removeListing).toBe(0);
  });

  it('fails closed under a deny-all authorizer: a write is never self-approved', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(calls.removeListing).toBe(0);
  });

  it('consumes the grant on first use and refuses a replay of the same grant id without removing again', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('removed');
    const envelope = buildGrant(input);
    const approvalGrant = vi.fn(() => envelope);
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'removed' });

    const second = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The approval grant has already been used.' } });

    expect(calls.removeListing).toBe(1);
  });
});

describe('marketplace_listing_remove outcomes', () => {
  it('reports an unconfirmed submit as unknown with reconcile guidance and never resubmits', async () => {
    const input = removeInput();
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
    expect(calls.removeListing).toBe(1);
  });

  it('maps a post-submit timeout to unknown without resubmitting', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('timeout');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });
    expect(calls.removeListing).toBe(1);
  });

  it('maps a submit-triggered upstream failure to unknown without resubmitting', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('submit-upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown' });
    expect(calls.removeListing).toBe(1);
  });

  it('keeps a pre-submit failure as a typed error, not unknown: the caller learns nothing was removed', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing removal was rejected before submit.' } });
    expect(calls.removeListing).toBe(1);
  });

  it('surfaces a challenge/session failure as a typed error for the manual flow and never removes autonomously', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('session-invalid');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'SESSION_INVALID', message: 'The marketplace session is no longer valid.' } });
    expect(calls.removeListing).toBe(1);
  });

  it('rejects a receipt naming a different listing than the grant authorized', async () => {
    const input = removeInput();
    const { backend, calls } = fakeMarketplace('other-listing');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(calls.removeListing).toBe(1);
  });
});

describe('marketplace_listing_remove provider reconciliation boundary', () => {
  function hmacAuthorizer() {
    return new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
  }

  function ambiguousSubmit(provider: FixtureBackend) {
    const calls = { removeListing: 0 };
    const backend: MarketplaceBackend = {
      name: provider.name,
      search: (input, signal) => provider.search(input, signal),
      fetch: (input, signal) => provider.fetch(input, signal),
      listOwnListings: (input, signal) => provider.listOwnListings(input, signal),
      removeListing: (input, signal) => {
        calls.removeListing += 1;
        const receipt = provider.removeListing(input, signal);
        if (calls.removeListing === 1) throw new ProviderError('TIMEOUT', 'The listing removal timed out after its submit went out.');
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

  it('keeps a confirmed removal in the own-listings state the reconcile read serves: the listing is gone', async () => {
    const input = removeInput();
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const removed = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(removed.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-bike-001' });

    const rows = await ownListingRows(handlers);
    expect(rows.find(({ id }) => id === 'fixture-own-bike-001')).toBeUndefined();
    expect(rows).toHaveLength(4);
  });

  it('serves the same own-listings window on repeated reads after a removal: the state is stable', async () => {
    const input = removeInput();
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const removed = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(removed.structuredContent).toMatchObject({ ok: true, status: 'removed' });

    const first = await invoke(handlers, 'marketplace_my_listings', {});
    const second = await invoke(handlers, 'marketplace_my_listings', {});
    expect(first.structuredContent.digest).toBe(second.structuredContent.digest);
    expect(first.structuredContent.observed_count).toBe(4);
  });

  it('reconciles an ambiguous submit through the own-listings read and dedupes the retried removal to the original', async () => {
    const input = removeInput();
    const { backend, calls } = ambiguousSubmit(freshFixtureBackend());
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(input, { grant_id: `grant-recon-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });

    const reconciled = await ownListingRows(handlers);
    expect(reconciled.find(({ id }) => id === 'fixture-own-bike-001')).toBeUndefined();

    const retry = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-bike-001' });

    expect(calls.removeListing).toBe(2);
    const final = await ownListingRows(handlers);
    expect(final.find(({ id }) => id === 'fixture-own-bike-001')).toBeUndefined();
    expect(final).toHaveLength(4);
  });

  it('refuses a token reused under a different approved payload instead of returning the unrelated prior receipt', async () => {
    const input = removeInput();
    const changed = removeInput({ listing_id: 'fixture-own-chair-002' });
    const backend = freshFixtureBackend();
    const grants = [buildGrant(input), buildGrant(changed, { grant_id: 'grant-changed-0123456789abcdef' })];
    let grantIndex = 0;
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => grants[grantIndex++]!) });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-bike-001' });

    const second = await invoke(handlers, TOOL, { idempotency_token: changed.idempotency_token, listing_id: changed.listing_id });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The idempotency token is already bound to a different listing-remove payload.' }
    });

    const rows = await ownListingRows(handlers);
    expect(rows.find(({ id }) => id === 'fixture-own-chair-002')).toMatchObject({ status: 'pending' });
  });

  it('reconciles the replayed token through a shared provider state across a simulated backend reconstruction', async () => {
    // A shared-provider-state simulation, NOT restart evidence: two backend instances in this one
    // Node process share one provider state, standing in for a service re-assembled over surviving
    // provider state. A fresh grant on the second instance reconciles to the original removal
    // instead of deleting the listing a second time. Durability across a real process restart or
    // a second replica is unverified by any test here — a mandatory gate before any live write
    // enables (docs/seller-listing-contract-research.md gate 4).
    const input = removeInput();
    const providerState = new FixtureProviderState();

    const before = register(new FixtureBackend(undefined, undefined, providerState), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-bike-001' });

    const after = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reconstruct-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-bike-001' });

    const rows = await ownListingRows(after);
    expect(rows.find(({ id }) => id === 'fixture-own-bike-001')).toBeUndefined();
    expect(rows).toHaveLength(4);
  });

  it('reconciles a replay across a re-assembled backend through the default shared provider state', async () => {
    // The default wiring — the service assembles `new FixtureBackend()` with no state — keeps the
    // contract's cross-instance dedupe without injection: provider state outlives the backend
    // instance within this one process, so a re-assembled backend reconciles the replayed token to
    // the original removal. Like the injected-state case, this is a reconstruction simulation, not
    // evidence of durability across a real restart or replica.
    const input = removeInput({ listing_id: 'fixture-own-shelf-005', idempotency_token: 'removereconstruct-0123456789ab' });

    const before = register(new FixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-shelf-005' });

    const after = register(new FixtureBackend(), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reassemble-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-own-shelf-005' });

    const rows = await ownListingRows(after);
    expect(rows.find(({ id }) => id === 'fixture-own-shelf-005')).toBeUndefined();
  });

  it('refuses to remove a listing that does not exist', async () => {
    const input = removeInput({ listing_id: 'nonexistent-listing-999' });
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  it('refuses to remove a catalog listing that is not in the own-listings state', async () => {
    // A real consumer-catalog id is not the operator's own listing: removal is bounded to the
    // own-listings state, so a wrong listing id fails closed instead of deleting a stranger's item.
    const input = removeInput({ listing_id: 'fixture-bike-001' });
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  it('refuses a fresh token for a listing that is already removed: stale provider state fails closed', async () => {
    const input = removeInput();
    const stale = removeInput({ idempotency_token: 'remove-stale-0123456789abcdef' });
    const grants = [buildGrant(input), buildGrant(stale, { grant_id: 'grant-stale-0123456789abcdef01' })];
    let grantIndex = 0;
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => grants[grantIndex++]!) });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'removed' });

    const second = await invoke(handlers, TOOL, { idempotency_token: stale.idempotency_token, listing_id: stale.listing_id });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  // The fixture's provider state is one object, so an independently initialized provider can neither
  // confirm a removal another provider made nor serve another provider's removal state for a listing
  // id that happens to collide.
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

  it('refuses a replayed removal in an independently initialized provider that holds no such listing', async () => {
    // Provider A publishes its first listing and removes it. Provider B is independently
    // initialized: its own provider state holds no such listing, so replaying A's token against B
    // must not report a confirmed removal for a listing B never removed.
    const providerA = providerWithOwnState();
    expect(publishTo(providerA, 'pubtok-provider-a-012345')).toMatchObject({ status: 'published', listing_id: 'fixture-published-001' });
    expect(providerA.removeListing({ idempotency_token: 'remove-provider-a-0123456', listing_id: 'fixture-published-001' }, new AbortController().signal))
      .toMatchObject({ status: 'removed', listing_id: 'fixture-published-001' });

    const input = removeInput({ idempotency_token: 'remove-provider-a-0123456', listing_id: 'fixture-published-001' });
    const handlers = register(providerWithOwnState(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The listing does not exist in the own-listings state.' }
    });
  });

  it("keeps a colliding listing id in an independently initialized provider out of another provider's removal state", () => {
    const providerA = providerWithOwnState();
    publishTo(providerA, 'pubtok-provider-a-012345');
    providerA.removeListing({ idempotency_token: 'remove-provider-a-0123456', listing_id: 'fixture-published-001' }, new AbortController().signal);

    // Provider B's own first create reuses the same synthetic id, because ids are scoped to one
    // provider. B must still serve its own listing as active: the removal belongs to A.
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
    before.removeListing({ idempotency_token: 'remove-provider-a-0123456', listing_id: 'fixture-published-001' }, new AbortController().signal);

    const input = removeInput({ idempotency_token: 'remove-provider-a-0123456', listing_id: 'fixture-published-001' });
    const handlers = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reconstruct-published-0123' }))
    });

    const retry = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'removed', listing_id: 'fixture-published-001' });

    const rows = await ownListingRows(handlers);
    expect(rows.find(({ id }) => id === 'fixture-published-001')).toBeUndefined();
  });

  it('refuses a mark-sold replay for a listing this provider has already removed', async () => {
    // Removal deletes the listing from the held own-set, so a mark-sold transition recorded for it
    // under its original token can no longer be confirmed: the receipt would name a listing the
    // provider does not hold.
    const providerState = new FixtureProviderState();
    const provider = new FixtureBackend(undefined, undefined, providerState);
    provider.markListingSold({ idempotency_token: 'marksold-before-remove-0123456', listing_id: 'fixture-own-bike-001' }, new AbortController().signal);
    provider.removeListing({ idempotency_token: 'remove-after-marksold-012345', listing_id: 'fixture-own-bike-001' }, new AbortController().signal);

    const input = removeInput({ idempotency_token: 'marksold-before-remove-0123456', listing_id: 'fixture-own-bike-001' });
    const handlers = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { action: 'marketplace_listing_mark_sold' }))
    });

    const result = await invoke(handlers, 'marketplace_listing_mark_sold', { idempotency_token: input.idempotency_token, listing_id: input.listing_id });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The recorded transition does not name a listing this provider holds.' }
    });
  });

  it('refuses a publish replay for a listing this provider has already removed', async () => {
    // Removal deletes the listing from the held own-set, so a publish create recorded for it under
    // its original token can no longer reconcile: the receipt would name a listing the provider no
    // longer holds.
    const providerState = new FixtureProviderState();
    const provider = new FixtureBackend(undefined, undefined, providerState);
    publishTo(provider, 'pubtok-before-remove-012345');
    provider.removeListing({ idempotency_token: 'remove-after-publish-01234', listing_id: 'fixture-published-001' }, new AbortController().signal);

    const idempotency_token = 'pubtok-before-remove-012345';
    const handlers = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => signEnvelope({
        grant_id: 'grant-publish-replay-0123456789',
        provider: 'facebook',
        account: 'default',
        surface: 'marketplace',
        action: 'marketplace_listing_publish',
        subject_digest: subjectDigest({ idempotency_token, listing: PUBLISHED_LISTING }),
        expires_at: EXPIRES_AT
      }))
    });

    const result = await invoke(handlers, 'marketplace_listing_publish', { idempotency_token, listing: PUBLISHED_LISTING });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The recorded create does not name a listing this provider holds.' }
    });
  });
});

describe('marketplace_listing_remove input validation and schema invariants', () => {
  it('refuses a remove input that is not exactly { idempotency_token, listing_id } as InvalidParams', async () => {
    const input = removeInput();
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

  it('refuses a removed result that names no id and an unknown result that names an identity', () => {
    const base = { ok: true, backend: 'fixture', idempotency_token: 'remove-0123456789abcdef' };
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'removed', listing_id: 'x' }).success).toBe(true);
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'removed', listing_id: null }).success).toBe(false);
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null, reconciliation: 'reconcile_before_retry' }).success).toBe(true);
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: 'x', reconciliation: 'reconcile_before_retry' }).success).toBe(false);
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null }).success).toBe(false);
    expect(removeListingSuccessSchema.safeParse({ ...base, status: 'removed', listing_id: 'x', reconciliation: 'reconcile_before_retry' }).success).toBe(false);
  });
});

describe('marketplace_listing_remove registration', () => {
  it('fails registration without an authorizer, so the write tool is never served unapproved', () => {
    const marketplace = new FixtureBackend();
    // The publish, edit, and mark-sold paths are withheld here so the guard's failure names the remove
    // tool itself.
    Object.defineProperty(marketplace, 'publishListing', { value: undefined, configurable: true });
    Object.defineProperty(marketplace, 'editListing', { value: undefined, configurable: true });
    Object.defineProperty(marketplace, 'markListingSold', { value: undefined, configurable: true });
    const { server } = captureHandlers();

    expect(() => registerMarketplaceTools(server, marketplace, { error: vi.fn() }, {}))
      .toThrow('Tool marketplace_listing_remove requires an authorizer for write actions');
  });

  it('is advertised only when the wired backend implements a remove path', async () => {
    const withRemove = captureHandlers();
    registerMarketplaceTools(withRemove.server, new FixtureBackend(), { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWith = (await withRemove.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWith.tools.map(({ name }) => name)).toContain(TOOL);

    const withoutRemove = new FixtureBackend();
    Object.defineProperty(withoutRemove, 'removeListing', { value: undefined, configurable: true });
    const bare = captureHandlers();
    registerMarketplaceTools(bare.server, withoutRemove, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWithout = (await bare.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWithout.tools.map(({ name }) => name)).not.toContain(TOOL);
  });

  it('is withheld when the backend offers a remove path but no own-listings reconciliation read', async () => {
    const removeOnly = new FixtureBackend();
    Object.defineProperty(removeOnly, 'listOwnListings', { value: undefined, configurable: true });
    const handlers = register(removeOnly, { authorizer: new DenyAllAuthorizer() });

    const listed = (await handlers.list!()) as { tools: Array<{ name: string }> };
    const names = listed.tools.map(({ name }) => name);
    expect(names).not.toContain(TOOL);
    expect(names).not.toContain('marketplace_my_listings');
    await expect(invoke(handlers, TOOL, removeInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });

  it('rejects a remove call as an unknown tool when the backend lacks a remove path', async () => {
    const withoutRemove = new FixtureBackend();
    Object.defineProperty(withoutRemove, 'removeListing', { value: undefined, configurable: true });
    const handlers = register(withoutRemove, { authorizer: new DenyAllAuthorizer() });

    await expect(invoke(handlers, TOOL, removeInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });
});
