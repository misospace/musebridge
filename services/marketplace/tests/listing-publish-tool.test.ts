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
import { FixtureBackend, FixtureProviderState, ProviderError, type MarketplaceBackend } from '../src/backend.js';
import {
  listingPublishSuccessSchema,
  type ListingPublishInput,
  type PreparedListing
} from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const TOOL = 'marketplace_listing_publish';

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

// A canonical prepared listing exactly as marketplace_listing_prepare would return it. The publish
// input carries it back verbatim so the dispatch digest reproduces the prepare digest the grant binds.
function canonicalListing(overrides: Partial<PreparedListing> = {}): PreparedListing {
  return {
    status: 'draft',
    title: 'Synthetic kayak',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    description: '',
    images: [],
    ...overrides
  };
}

function publishInput(overrides: Partial<ListingPublishInput> = {}): ListingPublishInput {
  return { idempotency_token: 'pubtok-0123456789abcdef', listing: canonicalListing(), ...overrides };
}

// The digest a #223 publish is authorized against is exactly the prepare digest: subjectDigest over
// { idempotency_token, listing }. Every valid grant below binds this digest.
function payloadDigest(input: ListingPublishInput): string {
  return subjectDigest({ idempotency_token: input.idempotency_token, listing: input.listing });
}

// A fixture backend with its own pristine provider state, so a scenario test never reconciles against
// another test's provider state through the process-wide default state.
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

function buildGrant(input: ListingPublishInput, overrides: Partial<GrantFields> = {}): { grant: GrantFields; signature: string } {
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

type PublishBehavior = 'published' | 'unknown' | 'timeout' | 'submit-upstream' | 'upstream' | 'session-invalid';

// A marketplace backend whose publishListing serves one behavior and counts every call, so a test can
// assert the authorized submit runs exactly once and is never resubmitted. The registration gate
// requires the own-listings reconciliation read alongside the create path, so the stub serves an inert
// empty page; a publish call never consults it.
function fakeMarketplace(behavior: PublishBehavior) {
  const calls = { publishListing: 0 };
  const backend: MarketplaceBackend = {
    name: 'fixture',
    search: () => ({ listings: [], coverage: { scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' } }),
    fetch: () => null,
    listOwnListings: () => ({ account: { id: 'fake-account', name: 'Fake Seller' }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete' }),
    publishListing: () => {
      calls.publishListing += 1;
      if (behavior === 'published') return { status: 'published', listing_id: 'pub-listing-001', url: 'https://example.com/marketplace/listing/pub-listing-001' };
      if (behavior === 'unknown') return { status: 'unknown' };
      if (behavior === 'timeout') throw new ProviderError('TIMEOUT', 'The backend operation exceeded its deadline.');
      if (behavior === 'submit-upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing create could not be confirmed.', { submit_triggered: true });
      if (behavior === 'upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing create was rejected before submit.');
      if (behavior === 'session-invalid') throw new ProviderError('SESSION_INVALID', 'The marketplace session is no longer valid.');
      throw new Error('unreachable publish behavior');
    }
  };
  return { backend, calls };
}

describe('marketplace_listing_publish grant enforcement', () => {
  it('publishes exactly once with a grant bound to the prepare digest and reports a confirmed listing', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('published');
    const approvalGrant = vi.fn((_request: ActionRequest) => buildGrant(input));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'published',
      listing_id: 'pub-listing-001',
      url: 'https://example.com/marketplace/listing/pub-listing-001',
      idempotency_token: input.idempotency_token
    });
    expect(calls.publishListing).toBe(1);
    expect(approvalGrant).toHaveBeenCalledTimes(1);
    // The action the grant is checked against carries the SAME digest the publish input hashes to.
    expect(approvalGrant.mock.calls[0]?.[0]).toMatchObject({
      provider: 'facebook',
      account: 'default',
      surface: 'marketplace',
      action: TOOL,
      subjectDigest: subjectDigest({ idempotency_token: input.idempotency_token, listing: input.listing })
    });
  });

  it('binds the grant to the exact prepared payload: a digest over different listing content is refused without publishing', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('published');
    const approvalGrant = vi.fn((_request: ActionRequest) =>
      buildGrant(input, { subject_digest: payloadDigest(publishInput({ listing: canonicalListing({ title: 'A different, unapproved listing.' }) })) }));
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.publishListing).toBe(0);
  });

  it('fails closed with APPROVAL_REQUIRED when no grant is presented and publishes nothing', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('published');
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'APPROVAL_REQUIRED', message: 'A valid approval grant is required for this action.' } });
    expect(calls.publishListing).toBe(0);
  });

  it('fails closed under a deny-all authorizer: a write is never self-approved', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('published');
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(calls.publishListing).toBe(0);
  });

  it('consumes the grant on first use and refuses a replay of the same grant id without publishing again', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('published');
    const envelope = buildGrant(input);
    const approvalGrant = vi.fn(() => envelope);
    const authorizer = new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
    const handlers = register(backend, { authorizer, approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'published' });

    const second = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The approval grant has already been used.' } });

    // Consumption closes a replay of THIS grant: the second call never reaches the create path. It is
    // not the guard against a fresh approval — that boundary is the backend's provider-side token
    // idempotency, proven over the real retry path in the reconciliation section below.
    expect(calls.publishListing).toBe(1);
  });
});

describe('marketplace_listing_publish outcomes', () => {
  it('reports an unconfirmed submit as unknown with reconcile guidance and never resubmits', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('unknown');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'unknown',
      listing_id: null,
      url: null,
      idempotency_token: input.idempotency_token,
      reconciliation: 'reconcile_before_retry'
    });
    expect(calls.publishListing).toBe(1);
  });

  it('maps a post-submit timeout to unknown without resubmitting', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('timeout');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });
    expect(calls.publishListing).toBe(1);
  });

  it('maps a submit-triggered upstream failure to unknown without resubmitting', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('submit-upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown' });
    expect(calls.publishListing).toBe(1);
  });

  it('keeps a pre-submit failure as a typed error, not unknown: the caller learns nothing was published', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('upstream');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing create was rejected before submit.' } });
    expect(calls.publishListing).toBe(1);
  });

  it('surfaces a challenge/session failure as a typed error for the manual flow and never publishes autonomously', async () => {
    const input = publishInput();
    const { backend, calls } = fakeMarketplace('session-invalid');
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'SESSION_INVALID', message: 'The marketplace session is no longer valid.' } });
    expect(calls.publishListing).toBe(1);
  });
});

describe('marketplace_listing_publish prepare-to-publish digest binding', () => {
  it('publishes the payload marketplace_listing_prepare digested, authorized over that exact digest', async () => {
    // End-to-end: prepare locally, read its published digest, bind a grant to it, and publish. This is
    // the invariant the issue demands — the approved payload is authorization-bound and publish ships it
    // whole. A digest drift between the two tools would make the grant fail here.
    const primary = new FixtureBackend();
    const { server, handlers } = captureHandlers();
    const prepared = await (async () => {
      registerMarketplaceTools(server, primary, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
      const result = await handlers.call!({ id: 1, params: { name: 'marketplace_listing_prepare', arguments: { title: 'Synthetic   kayak', price: 240, currency: 'usd', location: ' Portland,  OR ' } } }, { signal: new AbortController().signal });
      return (result as { structuredContent: Record<string, unknown> }).structuredContent;
    })();

    const token = prepared.idempotency_token as string;
    const listing = prepared.canonical_listing as PreparedListing;
    expect(prepared.subject_digest).toBe(subjectDigest({ idempotency_token: token, listing }));

    // The publish input is exactly the prepare output; its dispatch digest equals the prepare digest.
    const approvalGrant = vi.fn((_request: ActionRequest) =>
      signEnvelope({ grant_id: 'grant-bind-0123456789abcdef', provider: 'facebook', account: 'default', surface: 'marketplace', action: TOOL, subject_digest: prepared.subject_digest as string, expires_at: EXPIRES_AT }));
    const publishServer = captureHandlers();
    registerMarketplaceTools(publishServer.server, freshFixtureBackend(), { error: vi.fn() }, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant });

    const result = await publishServer.handlers.call!({ id: 2, params: { name: TOOL, arguments: { idempotency_token: token, listing } } }, { signal: new AbortController().signal });
    const structured = (result as { structuredContent: Record<string, unknown> }).structuredContent;

    expect(approvalGrant).toHaveBeenCalledTimes(1);
    expect(approvalGrant.mock.calls[0]?.[0]).toMatchObject({ subjectDigest: prepared.subject_digest });
    expect(structured).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001', idempotency_token: token });
  });

  it('treats a replayed publish of the same token and payload against the same provider as a no-duplicate reconcile', async () => {
    // Two separately-approved publishes that carry the SAME idempotency token AND the same canonical
    // payload (a caller that retried after an unknown submit, with a fresh grant) reach the same
    // provider create rather than a second. A DIFFERENT payload under the token is a separate case:
    // see the payload-binding test in the reconciliation section below.
    const input = publishInput();
    const backend = freshFixtureBackend();
    let callIndex = 0;
    const granting = vi.fn(() => buildGrant(input, { grant_id: `grant-replay-${String(callIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() }), approvalGrant: granting });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    const second = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });

    expect(first.structuredContent).toMatchObject({ ok: true, status: 'published' });
    expect(second.structuredContent).toMatchObject({ ok: true, status: 'published' });
    // Same token, same canonical id and URL: the create was reconciled to the original, not duplicated.
    expect(second.structuredContent.listing_id).toBe(first.structuredContent.listing_id);
    expect(second.structuredContent.url).toBe(first.structuredContent.url);
  });
});

// The retry boundary #223 advertises is provider-side: after an `unknown` submit the caller reconciles
// through the own-listings read, and the retry that follows arrives as a FRESH grant whose spend-grant
// guard no longer applies. These cases prove the fixture reference honors that contract end to end:
// creates land in the own-listings state, the token reconciles the retry, and the state can outlive
// the backend instance it was created through.
describe('marketplace_listing_publish provider reconciliation boundary', () => {
  function hmacAuthorizer() {
    return new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
  }

  // A FixtureBackend whose first publishListing submit throws TIMEOUT AFTER the create was persisted —
  // the fixture equivalent of a submit that went out before the connection died.
  function ambiguousSubmit(provider: FixtureBackend) {
    const calls = { publishListing: 0 };
    const backend: MarketplaceBackend = {
      name: provider.name,
      search: (input, signal) => provider.search(input, signal),
      fetch: (input, signal) => provider.fetch(input, signal),
      listOwnListings: (input, signal) => provider.listOwnListings(input, signal),
      publishListing: (input, signal) => {
        calls.publishListing += 1;
        const receipt = provider.publishListing(input, signal);
        if (calls.publishListing === 1) throw new ProviderError('TIMEOUT', 'The listing create timed out after its submit went out.');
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

  it('keeps a confirmed create in the own-listings state the reconcile read serves', async () => {
    const input = publishInput();
    const handlers = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const published = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(published.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001' });

    const page = await invoke(handlers, 'marketplace_my_listings', {});
    expect(page.structuredContent).toMatchObject({ ok: true, source: 'own_account', observed_count: 6, coverage: 'complete' });
    const created = (await ownListingRows(handlers)).find(({ id }) => id === 'fixture-published-001');
    expect(created).toMatchObject({
      status: 'active',
      title: 'Synthetic kayak',
      price: 240,
      currency: 'USD',
      location: 'Portland, OR',
      url: 'https://example.com/marketplace/listing/fixture-published-001'
    });
    // Filtered counts include the create, so a status-filtered reconcile page stays truthful.
    const active = await invoke(handlers, 'marketplace_my_listings', { status: 'active' });
    expect(active.structuredContent).toMatchObject({ observed_count: 3, coverage: 'complete' });
    const drafts = await invoke(handlers, 'marketplace_my_listings', { status: 'draft' });
    expect(drafts.structuredContent).toMatchObject({ observed_count: 1, coverage: 'complete' });
  });

  it('reconciles an ambiguous submit through the own-listings read and dedupes the retried publish to the original create', async () => {
    const input = publishInput();
    const { backend, calls } = ambiguousSubmit(freshFixtureBackend());
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(input, { grant_id: `grant-recon-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });

    // The reconcile step the unknown receipt directs: the read discovers the create the timeout hid.
    const reconciled = await ownListingRows(handlers);
    expect(reconciled.find(({ id }) => id === 'fixture-published-001')).toMatchObject({ status: 'active', title: 'Synthetic kayak' });

    // The retry step with a FRESH grant (the spent one is gone): the token-bound create dedupes.
    const retry = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001', url: 'https://example.com/marketplace/listing/fixture-published-001' });

    // Exactly one create exists after the ambiguous submit and the retry.
    expect(calls.publishListing).toBe(2);
    const final = await ownListingRows(handlers);
    expect(final.filter(({ id }) => String(id).startsWith('fixture-published-'))).toHaveLength(1);
    expect(final).toHaveLength(6);
  });

  it('refuses a token reused under a different approved payload instead of returning the unrelated prior receipt', async () => {
    const input = publishInput();
    const changed = publishInput({ listing: canonicalListing({ title: 'A different listing reusing the token.' }) });
    const backend = freshFixtureBackend();
    const grants = [buildGrant(input), buildGrant(changed, { grant_id: 'grant-changed-0123456789abcdef' })];
    let grantIndex = 0;
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => grants[grantIndex++]!) });

    const first = await invoke(handlers, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001' });

    // The changed payload is validly granted, so it reaches the provider — which refuses the token
    // collision pre-submit rather than minting a second create or replaying the unrelated receipt.
    const second = await invoke(handlers, TOOL, { idempotency_token: changed.idempotency_token, listing: changed.listing });
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({
      ok: false,
      error: { code: 'UPSTREAM_ERROR', message: 'The idempotency token is already bound to a different listing payload.' }
    });

    const rows = await ownListingRows(handlers);
    const created = rows.filter(({ id }) => String(id).startsWith('fixture-published-'));
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ id: 'fixture-published-001', title: 'Synthetic kayak' });
  });

  it('reconciles the replayed token through a shared provider state across a simulated backend reconstruction', async () => {
    // A shared-provider-state simulation, NOT restart evidence: two backend instances in this one
    // Node process share one provider state, standing in for a service re-assembled over surviving
    // provider state. A fresh grant on the second instance reconciles to the original create instead
    // of minting fixture-published-002. Durability across a real process restart or a second replica
    // is unverified by any test here — a mandatory gate before any live write enables
    // (docs/seller-listing-contract-research.md gate 4).
    const input = publishInput();
    const providerState = new FixtureProviderState();

    const before = register(new FixtureBackend(undefined, undefined, providerState), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001' });

    const after = register(new FixtureBackend(undefined, undefined, providerState), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-restart-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: 'fixture-published-001', url: 'https://example.com/marketplace/listing/fixture-published-001' });

    const rows = await ownListingRows(after);
    expect(rows.filter(({ id }) => String(id).startsWith('fixture-published-'))).toHaveLength(1);
    expect(rows).toHaveLength(6);
  });

  it('reconciles a replay across a re-assembled backend through the default shared provider state', async () => {
    // The default wiring — the service assembles `new FixtureBackend()` with no state — keeps the
    // contract's cross-instance dedupe without injection: provider state outlives the backend
    // instance within this one process, so a re-assembled backend reconciles the replayed token to
    // the original create. Like the injected-state case, this is a reconstruction simulation, not
    // evidence of durability across a real restart or replica.
    const input = publishInput();
    const before = register(new FixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });
    const first = await invoke(before, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'published' });
    const listingId = first.structuredContent.listing_id as string;

    const after = register(new FixtureBackend(), {
      authorizer: hmacAuthorizer(),
      approvalGrant: vi.fn(() => buildGrant(input, { grant_id: 'grant-reassemble-0123456789abcdef' }))
    });
    const retry = await invoke(after, TOOL, { idempotency_token: input.idempotency_token, listing: input.listing });
    // Same token and payload on a second default instance: reconciled to the original create, never a duplicate.
    expect(retry.structuredContent).toMatchObject({ ok: true, status: 'published', listing_id: listingId });

    const rows = await ownListingRows(after);
    expect(rows.filter(({ id }) => id === listingId)).toHaveLength(1);
  });
});

describe('marketplace_listing_publish input validation and schema invariants', () => {
  it('refuses a publish input that is not exactly { idempotency_token, listing } as InvalidParams', async () => {
    const input = publishInput();
    const backend = new FixtureBackend();
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer() });
    const invalid: Array<Record<string, unknown>> = [
      { listing: input.listing },
      { idempotency_token: input.idempotency_token },
      { idempotency_token: input.idempotency_token, listing: input.listing, extra: true },
      { idempotency_token: input.idempotency_token, listing: { ...input.listing, status: 'active' } },
      { idempotency_token: input.idempotency_token, listing: { ...input.listing, currency: 'usd' } },
      { idempotency_token: 'short', listing: input.listing },
      { idempotency_token: input.idempotency_token, listing: { ...input.listing, unexpected_field: 1 } }
    ];
    for (const args of invalid) {
      await expect(invoke(handlers, TOOL, args)).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  it('refuses a published result that names no id and an unknown result that names an identity', () => {
    const base = { ok: true, backend: 'fixture', idempotency_token: 'pubtok-0123456789abcdef' };
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'published', listing_id: 'x', url: null }).success).toBe(true);
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'published', listing_id: null, url: null }).success).toBe(false);
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null, url: null, reconciliation: 'reconcile_before_retry' }).success).toBe(true);
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: 'x', url: null, reconciliation: 'reconcile_before_retry' }).success).toBe(false);
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'unknown', listing_id: null, url: null }).success).toBe(false);
    // A confirmed create has nothing left to reconcile: the directive belongs to `unknown` only.
    expect(listingPublishSuccessSchema.safeParse({ ...base, status: 'published', listing_id: 'x', url: null, reconciliation: 'reconcile_before_retry' }).success).toBe(false);
  });
});

describe('marketplace_listing_publish registration', () => {
  it('is advertised only when the wired backend implements a publish path', async () => {
    const withPublish = captureHandlers();
    registerMarketplaceTools(withPublish.server, new FixtureBackend(), { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWith = (await withPublish.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWith.tools.map(({ name }) => name)).toContain(TOOL);

    const withoutPublish = new FixtureBackend();
    Object.defineProperty(withoutPublish, 'publishListing', { value: undefined, configurable: true });
    const bare = captureHandlers();
    registerMarketplaceTools(bare.server, withoutPublish, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWithout = (await bare.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWithout.tools.map(({ name }) => name)).not.toContain(TOOL);
  });

  it('is withheld when the backend offers a create path but no own-listings reconciliation read', async () => {
    // The reconcile-before-retry contract is half of what publish advertises; a backend that cannot
    // serve the read cannot be advertised with the write.
    const createOnly = new FixtureBackend();
    Object.defineProperty(createOnly, 'listOwnListings', { value: undefined, configurable: true });
    const handlers = register(createOnly, { authorizer: new DenyAllAuthorizer() });

    const listed = (await handlers.list!()) as { tools: Array<{ name: string }> };
    const names = listed.tools.map(({ name }) => name);
    expect(names).not.toContain(TOOL);
    expect(names).not.toContain('marketplace_my_listings');
    await expect(invoke(handlers, TOOL, publishInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });

  it('rejects a publish call as an unknown tool when the backend lacks a create path', async () => {
    const withoutPublish = new FixtureBackend();
    Object.defineProperty(withoutPublish, 'publishListing', { value: undefined, configurable: true });
    const handlers = register(withoutPublish, { authorizer: new DenyAllAuthorizer() });

    await expect(invoke(handlers, TOOL, publishInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });
});
