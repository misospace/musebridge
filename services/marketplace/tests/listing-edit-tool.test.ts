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
import { FixtureBackend, FixtureProviderState, ProviderError, type ListingEditReceipt, type MarketplaceBackend } from '../src/backend.js';
import {
  editedListingSchema,
  listingEditInputSchema,
  listingEditSuccessSchema,
  LISTING_EDIT_FIELDS,
  type EditedListing,
  type ListingEditInput,
  type PreparedListing
} from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';
const EXPIRES_AT = '2099-01-01T00:00:00.000Z';
const TOOL = 'marketplace_listing_edit';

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

// The fixture's own bike listing as marketplace_my_listings serves it before any edit: active,
// updated 2025-03-05. Every valid expectation below starts from this row.
const BIKE_EXPECTED = { status: 'active' as const, updated_at: '2025-03-05T12:30:00.000Z' };

function editInput(overrides: Partial<ListingEditInput> = {}): ListingEditInput {
  return {
    listing_id: 'fixture-own-bike-001',
    operation: 'edit',
    expected: { ...BIKE_EXPECTED },
    changes: { title: 'Vintage road bike, fully restored' },
    ...overrides
  };
}

// The digest an edit is authorized against is dispatch's subjectDigest over the parsed input: the
// listing id, the operation marker, the expected state, and the changed fields together. Every
// valid grant below binds exactly this digest.
function payloadDigest(input: ListingEditInput): string {
  return subjectDigest(listingEditInputSchema.parse(input));
}

function editedRecord(overrides: Partial<EditedListing> = {}): EditedListing {
  return {
    id: 'fixture-own-bike-001',
    status: 'active',
    title: 'Vintage road bike, fully restored',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    url: 'https://example.com/marketplace/listing/fixture-own-bike-001',
    posted_at: '2025-03-04T10:00:00.000Z',
    updated_at: '2026-12-14T00:00:00.000Z',
    description: '',
    images: [],
    ...overrides
  };
}

function preparedListingWithImages(images: string[]): PreparedListing {
  return {
    status: 'draft',
    title: 'Synthetic kayak',
    price: 240,
    currency: 'USD',
    location: 'Portland, OR',
    description: '',
    images
  };
}

// A fixture backend with its own pristine provider state, so a scenario test never reconciles
// against another test's creates, edits, or transitions through the process-wide default state.
function freshFixtureBackend(): FixtureBackend {
  return new FixtureBackend(undefined, undefined, new FixtureProviderState());
}

// A fixture backend whose first edit applies the change and then loses the confirmation: the
// provider applied the edit, but the caller never learns that it landed. Later edits behave as the
// reference implementation does.
class UnconfirmedEditBackend extends FixtureBackend {
  private unconfirmed = true;

  override editListing(input: ReturnType<typeof listingEditInputSchema.parse>, signal: AbortSignal): ListingEditReceipt | null {
    const receipt = super.editListing(input, signal);
    if (this.unconfirmed) {
      this.unconfirmed = false;
      throw new ProviderError('UPSTREAM_ERROR', 'The listing edit could not be confirmed.', { submit_triggered: true });
    }
    return receipt;
  }
}

// A fixture backend whose first edit loses the confirmation WITHOUT applying: the submit went out,
// but the provider state never changed. Later edits behave as the reference implementation does.
class UnappliedUnconfirmedEditBackend extends FixtureBackend {
  private unapplied = true;

  override editListing(input: ReturnType<typeof listingEditInputSchema.parse>, signal: AbortSignal): ListingEditReceipt | null {
    if (this.unapplied) {
      this.unapplied = false;
      throw new ProviderError('UPSTREAM_ERROR', 'The listing edit could not be confirmed.', { submit_triggered: true });
    }
    return super.editListing(input, signal);
  }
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

function buildGrant(input: ListingEditInput, overrides: Partial<GrantFields> = {}): { grant: GrantFields; signature: string } {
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

function hmacAuthorizer(): HmacGrantAuthorizer {
  return new HmacGrantAuthorizer({ secret: SECRET, store: new InMemoryGrantConsumptionStore() });
}

type EditBehavior = 'edited' | 'unknown' | 'timeout' | 'submit-upstream' | 'upstream' | 'session-invalid' | 'stale' | 'not-found' | 'other-listing' | 'wrong-status';

// A marketplace backend whose editListing serves one behavior and counts every call, so a test can
// assert the authorized edit runs exactly once and is never resubmitted. The registration gate
// requires the own-listings read alongside the edit path, so the stub serves an inert empty page;
// an edit call never consults it.
function fakeMarketplace(behavior: EditBehavior) {
  const calls = { editListing: 0 };
  const backend: MarketplaceBackend = {
    name: 'fixture',
    search: () => ({ listings: [], coverage: { scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' } }),
    fetch: () => null,
    listOwnListings: () => ({ account: { id: 'fake-account', name: 'Fake Seller' }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete' }),
    editListing: () => {
      calls.editListing += 1;
      if (behavior === 'edited') return { status: 'edited', listing: editedRecord() };
      if (behavior === 'other-listing') return { status: 'edited', listing: editedRecord({ id: 'fixture-own-shelf-002' }) };
      if (behavior === 'wrong-status') return { status: 'edited', listing: editedRecord({ status: 'sold' }) };
      if (behavior === 'unknown') return { status: 'unknown' };
      if (behavior === 'timeout') throw new ProviderError('TIMEOUT', 'The backend operation exceeded its deadline.');
      if (behavior === 'submit-upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing edit could not be confirmed.', { submit_triggered: true });
      if (behavior === 'upstream') throw new ProviderError('UPSTREAM_ERROR', 'The listing edit was rejected before submit.');
      if (behavior === 'session-invalid') throw new ProviderError('SESSION_INVALID', 'The marketplace session is no longer valid.');
      if (behavior === 'stale') throw new ProviderError('UPSTREAM_ERROR', 'The listing state no longer matches the approved expectation, so nothing was edited.');
      if (behavior === 'not-found') return null;
      throw new Error('unreachable edit behavior');
    }
  };
  return { backend, calls };
}

describe('marketplace_listing_edit grant enforcement', () => {
  it('edits exactly once with a grant bound to the edit payload and reports the updated record', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('edited');
    const approvalGrant = vi.fn((_request: ActionRequest) => buildGrant(input));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      backend: 'fixture',
      status: 'edited',
      listing: { id: 'fixture-own-bike-001', title: 'Vintage road bike, fully restored' }
    });
    expect(calls.editListing).toBe(1);
    expect(approvalGrant).toHaveBeenCalledTimes(1);
    // The action the grant is checked against carries the digest of the exact edit payload: the
    // listing id, the operation marker, the expected state, and the changed fields together.
    expect(approvalGrant.mock.calls[0]?.[0]).toMatchObject({
      provider: 'facebook',
      account: 'default',
      surface: 'marketplace',
      action: TOOL,
      subjectDigest: payloadDigest(input)
    });
  });

  it('binds the grant to the exact payload: a digest over different changed fields is refused without editing', async () => {
    const input = editInput();
    const changed = editInput({ changes: { title: 'A different, unapproved title.' } });
    const { backend, calls } = fakeMarketplace('edited');
    const approvalGrant = vi.fn(() => buildGrant(changed));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.editListing).toBe(0);
  });

  it('refuses a grant bound to the publish action: a publish approval never authorizes an edit', async () => {
    // The edit is a separate action, so a correctly signed grant over the publish action — even
    // one whose digest matches this edit payload — does not authorize it.
    const input = editInput();
    const { backend, calls } = fakeMarketplace('edited');
    const approvalGrant = vi.fn(() => signEnvelope({
      grant_id: 'grant-0123456789abcdef0123456789',
      provider: 'facebook',
      account: 'default',
      surface: 'marketplace',
      action: 'marketplace_listing_publish',
      subject_digest: payloadDigest(input),
      expires_at: EXPIRES_AT
    }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The presented grant does not authorize this action.' } });
    expect(calls.editListing).toBe(0);
  });

  it('fails closed with APPROVAL_REQUIRED when no grant is presented and edits nothing', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('edited');
    const handlers = register(backend, { authorizer: hmacAuthorizer() });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'APPROVAL_REQUIRED', message: 'A valid approval grant is required for this action.' } });
    expect(calls.editListing).toBe(0);
  });

  it('fails closed under a deny-all authorizer: a write is never self-approved', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('edited');
    const handlers = register(backend, { authorizer: new DenyAllAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(calls.editListing).toBe(0);
  });

  it('consumes the grant on first use and refuses a replay of the same grant id without editing again', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('edited');
    const envelope = buildGrant(input);
    const approvalGrant = vi.fn(() => envelope);
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const first = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);
    expect(first.structuredContent).toMatchObject({ ok: true, status: 'edited' });

    const second = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);
    expect(second.isError).toBe(true);
    expect(second.structuredContent).toEqual({ ok: false, error: { code: 'ACTION_FORBIDDEN', message: 'The approval grant has already been used.' } });
    expect(calls.editListing).toBe(1);
  });
});

describe('marketplace_listing_edit outcomes', () => {
  it('reports an unconfirmed submit as unknown with reconcile guidance and never resubmits', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('unknown');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      ok: true,
      backend: 'fixture',
      status: 'unknown',
      listing: null,
      reconciliation: 'reconcile_before_retry'
    });
    expect(calls.editListing).toBe(1);
  });

  it('maps a post-submit timeout to unknown without resubmitting', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('timeout');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });
    expect(calls.editListing).toBe(1);
  });

  it('maps a submit-triggered upstream failure to unknown without resubmitting', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('submit-upstream');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ ok: true, status: 'unknown' });
    expect(calls.editListing).toBe(1);
  });

  it('keeps a pre-submit failure as a typed error, not unknown: the caller learns nothing was edited', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('upstream');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing edit was rejected before submit.' } });
    expect(calls.editListing).toBe(1);
  });

  it('surfaces a challenge/session failure as a typed error for the manual flow and never edits autonomously', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('session-invalid');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'SESSION_INVALID', message: 'The marketplace session is no longer valid.' } });
    expect(calls.editListing).toBe(1);
  });

  it('surfaces a stale-state refusal as a typed pre-submit error, never an unknown outcome', async () => {
    // The expectation stopped matching before submit: nothing went out, so the caller learns the
    // edit was never attempted instead of reconciling a phantom submit.
    const input = editInput();
    const { backend, calls } = fakeMarketplace('stale');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing state no longer matches the approved expectation, so nothing was edited.' } });
    expect(calls.editListing).toBe(1);
  });

  it('reports a listing outside the operator\'s own set as NOT_FOUND', async () => {
    const input = editInput();
    const { backend, calls } = fakeMarketplace('not-found');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'No listing matched the supplied identifier.' } });
    expect(calls.editListing).toBe(1);
  });

  it('rejects a confirmed receipt naming a different listing than the grant authorized', async () => {
    // A host backend that confirms an edit on the wrong listing must not be reported as success: the
    // receipt has to answer the listing the grant authorized, so dispatch fails it closed.
    const input = editInput();
    const { backend, calls } = fakeMarketplace('other-listing');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(calls.editListing).toBe(1);
  });

  it('rejects a confirmed receipt whose status moved off the approved expectation: an edit never changes status', async () => {
    // The grant authorized an edit of an active listing; a receipt reporting it sold contradicts the
    // expectation an edit cannot change the status, so dispatch fails it closed rather than confirm it.
    const input = editInput();
    const { backend, calls } = fakeMarketplace('wrong-status');
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(calls.editListing).toBe(1);
  });
});

describe('marketplace_listing_edit over the fixture backend', () => {
  it('applies the explicitly changed fields, keeps omitted fields, and advances updated_at', async () => {
    const input = editInput({ changes: { title: 'Vintage road bike, fully restored', price: 210 } });
    const backend = freshFixtureBackend();
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    const listing = (result.structuredContent as unknown as { listing: EditedListing }).listing;
    expect(listing).toMatchObject({
      id: 'fixture-own-bike-001',
      status: 'active',
      title: 'Vintage road bike, fully restored',
      price: 210,
      // Omitted fields keep their current values.
      currency: 'USD',
      location: 'Portland, OR',
      url: 'https://example.com/marketplace/listing/fixture-own-bike-001',
      posted_at: '2025-03-04T10:00:00.000Z'
    });
    expect(listing.updated_at).not.toBe(BIKE_EXPECTED.updated_at);

    // The edit lands in the own-listings state the reconcile read serves.
    const page = await invoke(handlers, 'marketplace_my_listings', {});
    expect(page.isError).toBe(false);
    const row = (page.structuredContent.listings as Array<{ id: string; title: string; price: number }>).find(({ id }) => id === 'fixture-own-bike-001');
    expect(row).toMatchObject({ title: 'Vintage road bike, fully restored', price: 210 });
    expect(page.structuredContent.observed_count).toBe(5);
  });

  it('fails closed on a stale expectation and applies nothing, while the new expectation edits cleanly', async () => {
    const backend = freshFixtureBackend();
    let current = editInput();
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(current, { grant_id: `grant-seq-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    const applied = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(applied.structuredContent).toMatchObject({ ok: true, status: 'edited' });
    const updated = (applied.structuredContent as unknown as { listing: EditedListing }).listing.updated_at!;

    // The pre-edit expectation is now stale: the backend refuses it and changes nothing.
    current = editInput({ changes: { price: 190 } });
    const refused = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing state no longer matches the approved expectation, so nothing was edited.' } });

    // The stale attempt changed nothing: the row still carries the first edit's values.
    const page = await invoke(handlers, 'marketplace_my_listings', {});
    const row = (page.structuredContent.listings as Array<{ id: string; title: string; price: number; updated_at: string | null }>).find(({ id }) => id === 'fixture-own-bike-001');
    expect(row).toMatchObject({ title: 'Vintage road bike, fully restored', price: 240, updated_at: updated });

    // The expectation taken from the applied edit edits cleanly on top of it.
    current = editInput({ expected: { status: 'active', updated_at: updated! }, changes: { price: 190 } });
    const approved = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(approved.structuredContent).toMatchObject({ ok: true, status: 'edited', listing: { price: 190 } });
  });

  it('advances updated_at past the marker it replaced, so two edits in one millisecond stay apart', async () => {
    const backend = freshFixtureBackend();
    let current = editInput();
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(current, { grant_id: `grant-mono-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });
    // A frozen clock puts both edits in the same millisecond: only a monotonic marker keeps their
    // expectations apart.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      const first = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
      expect(first.structuredContent).toMatchObject({ ok: true, status: 'edited' });
      const firstMarker = (first.structuredContent as unknown as { listing: EditedListing }).listing.updated_at!;

      current = editInput({ expected: { status: 'active', updated_at: firstMarker }, changes: { price: 190 } });
      const second = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
      expect(second.structuredContent).toMatchObject({ ok: true, status: 'edited' });
      const secondMarker = (second.structuredContent as unknown as { listing: EditedListing }).listing.updated_at!;
      expect(secondMarker > firstMarker).toBe(true);

      // The first edit's marker is stale now, so the backend refuses it and changes nothing.
      current = editInput({ changes: { price: 150 } });
      const refused = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing state no longer matches the approved expectation, so nothing was edited.' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a status expectation that no longer matches, never editing a listing that moved on', async () => {
    // The sold lamp: an expectation of `active` is stale even though its updated_at is untouched.
    const input = editInput({
      listing_id: 'fixture-own-lamp-003',
      expected: { status: 'active', updated_at: '2025-01-03T14:00:00.000Z' },
      changes: { price: 30 }
    });
    const backend = freshFixtureBackend();
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing state no longer matches the approved expectation, so nothing was edited.' } });
  });

  it('never changes the listing status: an edit over a sold listing keeps it sold', async () => {
    const input = editInput({
      listing_id: 'fixture-own-lamp-003',
      expected: { status: 'sold', updated_at: '2025-01-03T14:00:00.000Z' },
      changes: { title: 'Mid-century desk lamp (sold)' }
    });
    const backend = freshFixtureBackend();
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect((result.structuredContent as unknown as { listing: EditedListing }).listing).toMatchObject({ id: 'fixture-own-lamp-003', status: 'sold', title: 'Mid-century desk lamp (sold)' });
  });

  it('refuses a wrong or non-owned listing id as NOT_FOUND without touching any record', async () => {
    const backend = freshFixtureBackend();
    let current = editInput();
    let grantIndex = 0;
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(current, { grant_id: `grant-nf-${String(grantIndex++).padStart(20, '0')}` })) });

    // `fixture-bike-001` exists in the public catalog but is not one of the operator's own
    // listings; the unknown id is not in the own set at all. Both are NOT_FOUND — each call
    // arrives under a grant bound to its own exact payload.
    for (const listing_id of ['fixture-bike-001', 'fixture-own-nonexistent-999']) {
      current = editInput({ listing_id });
      const result = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'No listing matched the supplied identifier.' } });
    }

    const page = await invoke(handlers, 'marketplace_my_listings', {});
    expect(page.structuredContent.observed_count).toBe(5);
  });

  it('refuses an edit on an approved-removed listing as NOT_FOUND, even with the pre-removal expectation', async () => {
    const providerState = new FixtureProviderState();
    const backend = new FixtureBackend(undefined, undefined, providerState);
    backend.removeListing({ idempotency_token: 'remove-0123456789abcdef', listing_id: 'fixture-own-bike-001' }, new AbortController().signal);

    // The expectation is exactly the pre-removal state the underlying record still holds, so only
    // the own-set membership check can catch this: a removed listing is not the operator's.
    const input = editInput({ changes: { title: 'Vintage road bike, still for sale' } });
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'No listing matched the supplied identifier.' } });
    expect(providerState.editedListings.has('fixture-own-bike-001')).toBe(false);

    const page = await invoke(handlers, 'marketplace_my_listings', {});
    expect(page.structuredContent.observed_count).toBe(4);
    expect((page.structuredContent.listings as Array<{ id: string }>).some(({ id }) => id === 'fixture-own-bike-001')).toBe(false);
  });

  it('replaces the photo set with the new one, never appending, with both sides carried in the payload', async () => {
    const backend = freshFixtureBackend();
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg'];
    const newImages = ['https://fbcdn.net/synthetic/kayak-new-1.jpg', 'https://fbcdn.net/synthetic/kayak-new-2.jpg'];
    // Publish a listing carrying the old set so the fixture seeds the edit contract's content
    // from the create the publish actually submitted.
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    const input = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: oldImages },
      changes: { images: newImages }
    });
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    const listing = (result.structuredContent as unknown as { listing: EditedListing }).listing;
    expect(listing.images).toEqual(newImages);
    expect(listing.images).not.toContain(oldImages[0]);
  });

  it('refuses a photo replacement whose declared old set no longer matches, leaving the set untouched', async () => {
    const backend = freshFixtureBackend();
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg'];
    const newImages = ['https://fbcdn.net/synthetic/kayak-new-1.jpg'];
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    const input = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: ['https://fbcdn.net/synthetic/kayak-stale.jpg'] },
      changes: { images: newImages }
    });
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing photo set no longer matches the approved expectation, so nothing was edited.' } });
  });

  it('verifies a declared old photo set even when the edit does not change it', async () => {
    const backend = freshFixtureBackend();
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg'];
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    const staleExpectation = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: ['https://fbcdn.net/synthetic/kayak-stale.jpg'] },
      changes: { title: 'Synthetic kayak, repriced' }
    });
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(staleExpectation)) });

    const result = await invoke(handlers, TOOL, staleExpectation as unknown as Record<string, unknown>);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing photo set no longer matches the approved expectation, so nothing was edited.' } });
  });

  it('accepts a declared old photo set listed in a different order as the same set', async () => {
    const backend = freshFixtureBackend();
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg', 'https://fbcdn.net/synthetic/kayak-old-2.jpg'];
    const newImages = ['https://fbcdn.net/synthetic/kayak-new-1.jpg'];
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    const input = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: [...oldImages].reverse() },
      changes: { images: newImages }
    });
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const result = await invoke(handlers, TOOL, input as unknown as Record<string, unknown>);

    expect(result.isError).toBe(false);
    expect((result.structuredContent as unknown as { listing: EditedListing }).listing.images).toEqual(newImages);
  });

  it('recovers a photo edit whose outcome stayed unconfirmed: the reconcile read and the photo-set check resolve the current set', async () => {
    const backend = new UnconfirmedEditBackend(undefined, undefined, new FixtureProviderState());
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg'];
    const newImages = ['https://fbcdn.net/synthetic/kayak-new-1.jpg'];
    const nextImages = ['https://fbcdn.net/synthetic/kayak-newest-1.jpg'];
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    let current = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: oldImages },
      changes: { images: newImages }
    });
    let grantIndex = 0;
    const approvalGrant = vi.fn(() => buildGrant(current, { grant_id: `grant-rec-${String(grantIndex++).padStart(20, '0')}` }));
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant });

    // The edit went out, but the outcome never came back.
    const unconfirmed = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(unconfirmed.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });

    // The reconcile read shows the listing moved, so the edit landed and the listing holds the set
    // the edit sent.
    const page = await invoke(handlers, 'marketplace_my_listings', {});
    const row = (page.structuredContent.listings as Array<{ id: string; updated_at: string | null }>).find(({ id }) => id === 'fixture-published-001');
    const landed = row?.updated_at ?? null;
    expect(landed).not.toBeNull();

    // The old set is not the one the listing holds now: the backend refuses it and changes nothing.
    current = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: landed, images: oldImages },
      changes: { images: nextImages }
    });
    const refused = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The listing photo set no longer matches the approved expectation, so nothing was edited.' } });

    // The set the edit sent is the one the listing holds, so the next photo edit declares it and applies.
    current = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: landed, images: newImages },
      changes: { images: nextImages }
    });
    const applied = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(applied.structuredContent).toMatchObject({ ok: true, status: 'edited', listing: { images: nextImages } });
  });

  it('keeps an unapplied edit unknown across an unrelated edit: the advanced marker proves nothing about the ambiguous submit', async () => {
    const providerState = new FixtureProviderState();
    const backend = new UnappliedUnconfirmedEditBackend(undefined, undefined, providerState);
    const oldImages = ['https://fbcdn.net/synthetic/kayak-old-1.jpg'];
    const newImages = ['https://fbcdn.net/synthetic/kayak-new-1.jpg'];
    backend.publishListing({ idempotency_token: 'pubtok-0123456789abcdef', listing: preparedListingWithImages(oldImages) }, new AbortController().signal);

    let current = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null, images: oldImages },
      changes: { images: newImages }
    });
    let grantIndex = 0;
    const handlers = register(backend, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(current, { grant_id: `grant-unap-${String(grantIndex++).padStart(20, '0')}` })) });

    // The photo edit went out unconfirmed and never applied: the provider state holds no edit at all.
    const unconfirmed = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(unconfirmed.structuredContent).toMatchObject({ ok: true, status: 'unknown', reconciliation: 'reconcile_before_retry' });
    expect(providerState.editedListings.has('fixture-published-001')).toBe(false);

    // An unrelated title edit over the same expectation lands: same status, advanced marker, photos untouched.
    current = editInput({
      listing_id: 'fixture-published-001',
      expected: { status: 'active', updated_at: null },
      changes: { title: 'Synthetic kayak, retitled' }
    });
    const unrelated = await invoke(handlers, TOOL, current as unknown as Record<string, unknown>);
    expect(unrelated.structuredContent).toMatchObject({ ok: true, status: 'edited' });

    // The reconcile read shows an advanced marker — but it moved because of the unrelated edit, not
    // the ambiguous submit. The listing still holds the old set: the marker is a staleness signal,
    // not causal proof that the outstanding edit landed.
    const page = await invoke(handlers, 'marketplace_my_listings', {});
    const row = (page.structuredContent.listings as Array<{ id: string; status: string; updated_at: string | null }>).find(({ id }) => id === 'fixture-published-001');
    expect(row?.status).toBe('active');
    expect(row?.updated_at).not.toBeNull();
    expect(providerState.editedListings.get('fixture-published-001')?.images).toEqual(oldImages);
  });

  it('refuses an edit with no changed fields as InvalidParams', async () => {
    const handlers = register(freshFixtureBackend(), { authorizer: new DenyAllAuthorizer() });
    await expect(invoke(handlers, TOOL, editInput({ changes: {} }) as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams
    });
  });
});

describe('marketplace_listing_edit provider state isolation and reconstruction', () => {
  it('keeps an applied edit in the provider state that made it: an independently initialized provider still serves the pristine record', async () => {
    const input = editInput({ changes: { title: 'Vintage road bike, fully restored', price: 210 } });
    const handlersA = register(freshFixtureBackend(), { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const applied = await invoke(handlersA, TOOL, input as unknown as Record<string, unknown>);
    expect(applied.structuredContent).toMatchObject({ ok: true, status: 'edited' });

    // Provider B is independently initialized: its own pristine state holds no such edit, so its
    // reconcile read serves the original record even though the listing id is the same.
    const rowB = freshFixtureBackend()
      .listOwnListings({ limit: 10 }, new AbortController().signal)
      .listings.find(({ id }) => id === 'fixture-own-bike-001');
    expect(rowB).toMatchObject({ title: 'Vintage road bike', price: 240 });
  });

  it('reconciles an applied edit across a reconstructed backend over the same provider state', async () => {
    const providerState = new FixtureProviderState();
    const before = new FixtureBackend(undefined, undefined, providerState);
    const input = editInput({ changes: { title: 'Vintage road bike, fully restored', price: 210 } });
    const handlersBefore = register(before, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(input)) });

    const applied = await invoke(handlersBefore, TOOL, input as unknown as Record<string, unknown>);
    expect(applied.structuredContent).toMatchObject({ ok: true, status: 'edited' });
    const marker = (applied.structuredContent as unknown as { listing: EditedListing }).listing.updated_at!;

    // A backend re-created over the same provider state serves the edited record on the reconcile
    // read, because the provider's state has one lifetime across its creates, edits, and transitions.
    const after = new FixtureBackend(undefined, undefined, providerState);
    const row = after.listOwnListings({ limit: 10 }, new AbortController().signal)
      .listings.find(({ id }) => id === 'fixture-own-bike-001');
    expect(row).toMatchObject({ title: 'Vintage road bike, fully restored', price: 210 });

    // The next edit expects the advanced marker the reconcile read serves, so it applies on top.
    const next = editInput({ expected: { status: 'active', updated_at: marker }, changes: { price: 190 } });
    const handlersAfter = register(after, { authorizer: hmacAuthorizer(), approvalGrant: vi.fn(() => buildGrant(next, { grant_id: 'grant-reconstruct-edit-0123456789ab' })) });
    const second = await invoke(handlersAfter, TOOL, next as unknown as Record<string, unknown>);
    expect(second.structuredContent).toMatchObject({ ok: true, status: 'edited', listing: { price: 190 } });
  });
});

describe('marketplace_listing_edit input validation and schema invariants', () => {
  it('refuses a malformed edit payload as InvalidParams', async () => {
    const input = editInput();
    const handlers = register(freshFixtureBackend(), { authorizer: new DenyAllAuthorizer() });
    const invalid: Array<Record<string, unknown>> = [
      { operation: input.operation, expected: input.expected, changes: input.changes },
      { listing_id: input.listing_id, expected: input.expected, changes: input.changes },
      { listing_id: input.listing_id, operation: input.operation, changes: input.changes },
      { listing_id: input.listing_id, operation: input.operation, expected: input.expected },
      { ...input, extra: true },
      { ...input, operation: 'publish' },
      { ...input, operation: 'EDIT' },
      { ...input, listing_id: '' },
      { ...input, expected: { ...input.expected, status: 'archived' } },
      { ...input, expected: { ...input.expected, updated_at: 'not-a-date' } },
      { ...input, expected: { status: 'active', updated_at: null, extra: true } },
      { ...input, changes: { currency: 'usd' } },
      { ...input, changes: { currency: 'ABC' } },
      { ...input, changes: { title: 'Double  space title' } },
      { ...input, changes: { title: '   ' } },
      { ...input, changes: { price: -5 } },
      { ...input, changes: { images: ['https://evil.example/kayak.jpg'] } },
      { ...input, changes: { images: Array.from({ length: 7 }, (_, index) => `https://fbcdn.net/synthetic/kayak-${String(index)}.jpg`) } },
      // A photo replacement must carry the old set it replaces.
      { ...input, changes: { images: ['https://fbcdn.net/synthetic/kayak-new-1.jpg'] } }
    ];
    for (const args of invalid) {
      await expect(invoke(handlers, TOOL, args)).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  it('accepts the canonical form of every changed field and the old-set declaration it requires', async () => {
    const input = editInput({
      changes: {
        title: 'Vintage road bike',
        price: null,
        currency: 'EUR',
        location: 'Portland, OR',
        description: 'Fully restored, rides clean.',
        condition: 'used_like_new',
        images: ['https://fbcdn.net/synthetic/kayak-new-1.jpg']
      },
      expected: { status: 'active', updated_at: BIKE_EXPECTED.updated_at, images: [] }
    });
    expect(() => listingEditInputSchema.parse(input)).not.toThrow();
  });

  it('accepts each field of the edit vocabulary as a sole change', () => {
    const soleChanges: Record<string, Record<string, unknown>> = {
      title: { title: 'Vintage road bike' },
      price: { price: 190 },
      currency: { currency: 'EUR' },
      location: { location: 'Seattle, WA' },
      description: { description: 'Fully restored, rides clean.' },
      condition: { condition: 'used_like_new' },
      images: { images: ['https://fbcdn.net/synthetic/kayak-new-1.jpg'] }
    };
    expect(LISTING_EDIT_FIELDS).toEqual(Object.keys(soleChanges));
    for (const field of LISTING_EDIT_FIELDS) {
      const expected = field === 'images'
        ? { ...BIKE_EXPECTED, images: [] }
        : { ...BIKE_EXPECTED };
      expect(() => listingEditInputSchema.parse({
        listing_id: 'fixture-own-bike-001',
        operation: 'edit',
        expected,
        changes: soleChanges[field]
      })).not.toThrow();
    }
  });

  it('refuses an edited result that names no record and an unknown result that names one', () => {
    const base = { ok: true, backend: 'fixture' };
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'edited', listing: editedRecord() }).success).toBe(true);
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'edited', listing: null }).success).toBe(false);
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'edited', listing: editedRecord(), reconciliation: 'reconcile_before_retry' }).success).toBe(false);
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'unknown', listing: null, reconciliation: 'reconcile_before_retry' }).success).toBe(true);
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'unknown', listing: null }).success).toBe(false);
    expect(listingEditSuccessSchema.safeParse({ ...base, status: 'unknown', listing: editedRecord(), reconciliation: 'reconcile_before_retry' }).success).toBe(false);
  });

  it('refuses an edited draft record that carries a public url', () => {
    expect(editedListingSchema.safeParse({ ...editedRecord(), status: 'draft', url: 'https://example.com/marketplace/listing/fixture-own-bike-001' }).success).toBe(false);
    expect(editedListingSchema.safeParse({ ...editedRecord(), status: 'draft', url: null }).success).toBe(true);
  });
});

describe('marketplace_listing_edit registration', () => {
  it('is advertised only when the wired backend implements an edit path', async () => {
    const withEdit = captureHandlers();
    registerMarketplaceTools(withEdit.server, new FixtureBackend(), { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWith = (await withEdit.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWith.tools.map(({ name }) => name)).toContain(TOOL);

    const withoutEdit = new FixtureBackend();
    Object.defineProperty(withoutEdit, 'editListing', { value: undefined, configurable: true });
    const bare = captureHandlers();
    registerMarketplaceTools(bare.server, withoutEdit, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
    const listedWithout = (await bare.handlers.list!()) as { tools: Array<{ name: string }> };
    expect(listedWithout.tools.map(({ name }) => name)).not.toContain(TOOL);
  });

  it('is withheld when the backend offers an edit path but no own-listings read', async () => {
    // The expectation the edit verifies against, and the reconcile-before-retry path its unknown
    // outcome directs to, are both the own-listings read: a backend that cannot serve it cannot
    // be advertised with the write.
    const editOnly = new FixtureBackend();
    Object.defineProperty(editOnly, 'listOwnListings', { value: undefined, configurable: true });
    const handlers = register(editOnly, { authorizer: new DenyAllAuthorizer() });

    const listed = (await handlers.list!()) as { tools: Array<{ name: string }> };
    const names = listed.tools.map(({ name }) => name);
    expect(names).not.toContain(TOOL);
    expect(names).not.toContain('marketplace_my_listings');
    await expect(invoke(handlers, TOOL, editInput() as unknown as Record<string, unknown>)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });

  it('fails registration without an authorizer, naming the edit tool', () => {
    // Removing the publish path leaves the edit as the first registered write tool, so the guard
    // names it specifically.
    const backend = new FixtureBackend();
    Object.defineProperty(backend, 'publishListing', { value: undefined, configurable: true });
    const { server } = captureHandlers();
    expect(() => registerMarketplaceTools(server, backend, { error: vi.fn() }, {}))
      .toThrow('Tool marketplace_listing_edit requires an authorizer for write actions');
  });
});
