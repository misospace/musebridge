import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { DenyAllAuthorizer } from '../src/authorization.js';
import { FixtureBackend, ProviderError, type MarketplaceBackend, type SavedListingsPage } from '../src/backend.js';
import { FIXTURE_LISTINGS } from '../src/fixtures.js';
import { encodeSavedListingsCursor, isSavedListingsCursor, MAX_SAVED_LISTINGS_WINDOW, savedListingsSuccessSchema } from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const TOOL = 'marketplace_saved_listings';
// The deduped saved entries of FIXTURE_SAVED_LISTINGS that resolve against the fixture catalog.
// fixture-gone-404 has no catalog match and must surface in `unavailable_ids`, never silently.
const OBSERVED_IDS = ['fixture-bike-001', 'fixture-sofa-006', 'fixture-camera-003', 'fixture-lamp-004'];
const canonicalUrl = (id: string) => `https://example.com/marketplace/listing/${id}`;
const bikeListing = FIXTURE_LISTINGS.find(({ id }) => id === 'fixture-bike-001');
if (!bikeListing) throw new Error('fixture catalog must contain fixture-bike-001');
const sofaListing = FIXTURE_LISTINGS.find(({ id }) => id === 'fixture-sofa-006');
if (!sofaListing) throw new Error('fixture catalog must contain fixture-sofa-006');

async function withSession<T>(
  action: (client: Client) => Promise<T>,
  primary: MarketplaceBackend = new FixtureBackend(),
  options: MarketplaceToolOptions = {}
): Promise<T> {
  const server = new Server({ name: 'saved-listings-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'saved-listings-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, primary, { error: () => undefined }, { authorizer: new DenyAllAuthorizer(), ...options });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await action(client);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function callTool(name: string, args: Record<string, unknown>, primary?: MarketplaceBackend): Promise<Record<string, unknown>> {
  const result = await withSession((client) => client.callTool({ name, arguments: args }), primary);
  return ((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {});
}

function fixtureBackendWithoutSavedListings(): FixtureBackend {
  const backend = new FixtureBackend();
  Object.defineProperty(backend, 'listSavedListings', { value: undefined, configurable: true });
  return backend;
}

type SavedListingsBehavior = NonNullable<MarketplaceBackend['listSavedListings']>;

function syntheticBackend(behavior: SavedListingsBehavior): MarketplaceBackend {
  return { name: 'synthetic-saved', search: () => [], fetch: () => null, listSavedListings: behavior };
}

type CallToolHandler = (
  request: { id?: unknown; params: { name: string; arguments?: Record<string, unknown> } },
  extra: { signal: AbortSignal }
) => Promise<unknown>;

// The in-memory Client exposes no per-call abort, so cancellation is exercised at the handler
// level where the MCP request signal (extra.signal) is supplied by the caller.
function captureHandler(primary: MarketplaceBackend): CallToolHandler {
  let call: CallToolHandler | undefined;
  const server = {
    registerCapabilities: () => undefined,
    setRequestHandler: (schema: unknown, handler: (...args: unknown[]) => unknown) => {
      if (schema === CallToolRequestSchema) call = handler as unknown as CallToolHandler;
    }
  };
  registerMarketplaceTools(server as unknown as McpServer, primary, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
  if (!call) throw new Error('registerMarketplaceTools did not register a CallTool handler');
  return call;
}

describe('marketplace_saved_listings over the fixture backend', () => {
  it('returns the whole deduplicated saved set with complete coverage on a default call', async () => {
    const output = await callTool(TOOL, {});
    expect(output).toMatchObject({ ok: true, backend: 'fixture', coverage: 'complete', next_cursor: null });
    expect(output.unavailable_ids).toEqual(['fixture-gone-404']);
    const listings = output.listings as Array<{ id: string; url: string }>;
    expect(listings.map(({ id }) => id)).toEqual(OBSERVED_IDS);
    expect(listings.map(({ url }) => url)).toEqual(OBSERVED_IDS.map(canonicalUrl));
  });

  it('pages the saved set: a bounded first window, then the tail completes the chain', async () => {
    const first = await callTool(TOOL, { limit: 2 });
    expect(first).toMatchObject({ ok: true, coverage: 'bounded', unavailable_ids: [] });
    const firstIds = (first.listings as Array<{ id: string }>).map(({ id }) => id);
    // bike once (dedup) and sofa next, in saved order.
    expect(firstIds).toEqual(['fixture-bike-001', 'fixture-sofa-006']);
    expect(typeof first.next_cursor).toBe('string');
    expect(isSavedListingsCursor(first.next_cursor as string)).toBe(true);

    // The window counts saved entries, so the second window holds fixture-gone-404 and reports
    // it as unavailable instead of dropping it, and the set is not yet exhausted.
    const second = await callTool(TOOL, { limit: 2, cursor: first.next_cursor as string });
    expect(second).toMatchObject({ ok: true, coverage: 'bounded', unavailable_ids: ['fixture-gone-404'] });
    expect((second.listings as Array<{ id: string }>).map(({ id }) => id)).toEqual(['fixture-camera-003']);

    const third = await callTool(TOOL, { limit: 2, cursor: second.next_cursor as string });
    expect(third).toMatchObject({ ok: true, coverage: 'complete', next_cursor: null, unavailable_ids: [] });
    // lamp after camera proves order; every saved entry was examined exactly once across pages.
    expect((third.listings as Array<{ id: string }>).map(({ id }) => id)).toEqual(['fixture-lamp-004']);
  });

  it('accepts an encoded offset as a cursor input (round-trip)', async () => {
    // Offset 2 lands on the third saved entry; the default window then covers gone, camera, lamp,
    // so the unresolvable one is named and the chain completes in this single page.
    const output = await callTool(TOOL, { cursor: encodeSavedListingsCursor(2) });
    expect(output).toMatchObject({ ok: true, coverage: 'complete', next_cursor: null, unavailable_ids: ['fixture-gone-404'] });
    expect((output.listings as Array<{ id: string }>).map(({ id }) => id)).toEqual(['fixture-camera-003', 'fixture-lamp-004']);
  });

  it('rejects malformed cursors and limits as InvalidParams', async () => {
    const invalidCursors = [
      'zz',
      '0',
      '!!',
      'A'.repeat(33),
      Buffer.from('abc').toString('base64url')
    ];
    for (const cursor of invalidCursors) {
      await expect(callTool(TOOL, { cursor })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    for (const limit of [0, 21, 1.5]) {
      await expect(callTool(TOOL, { limit })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  it('reports an empty window past the end as unknown coverage, never a false completion', async () => {
    const output = await callTool(TOOL, { cursor: encodeSavedListingsCursor(9) });
    expect(output).toEqual({ ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: null, coverage: 'unknown' });
  });

  it('names every unresolvable saved id when the catalog cannot serve one, claiming a full scan', async () => {
    // An empty catalog resolves no saved id: the page is empty but not silently so — every saved
    // bookmark is named as unavailable, and holding the whole set by construction still proves
    // the scan reached its end, so 'complete' here means "saved set exhausted, nothing renderable".
    const output = await callTool(TOOL, {}, new FixtureBackend([]));
    expect(output).toEqual({
      ok: true,
      backend: 'fixture',
      listings: [],
      unavailable_ids: ['fixture-bike-001', 'fixture-sofa-006', 'fixture-gone-404', 'fixture-camera-003', 'fixture-lamp-004'],
      next_cursor: null,
      coverage: 'complete'
    });
  });

  it('is withheld when the primary backend lacks a saved-listings read path', async () => {
    const primary = fixtureBackendWithoutSavedListings();
    const names = await withSession(async (client) => (await client.listTools()).tools.map(({ name }) => name), primary);
    expect(names).not.toContain(TOOL);
    await expect(callTool(TOOL, {}, primary)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });
});

describe('marketplace_saved_listings passthrough and invariants', () => {
  it('passes through an unknown-coverage page with a null cursor', async () => {
    const page: SavedListingsPage = { listings: [bikeListing], unavailable_ids: [], next_cursor: null, coverage: 'unknown' };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output).toEqual({ ok: true, backend: 'synthetic-saved', listings: [bikeListing], unavailable_ids: [], next_cursor: null, coverage: 'unknown' });
  });

  it('passes through a backend-reported unavailable window untouched', async () => {
    // The disclosure belongs to the backend; dispatch must neither filter it nor invent one.
    const page: SavedListingsPage = { listings: [], unavailable_ids: ['synth-dead-001'], next_cursor: null, coverage: 'complete' };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output).toEqual({ ok: true, backend: 'synthetic-saved', listings: [], unavailable_ids: ['synth-dead-001'], next_cursor: null, coverage: 'complete' });
  });

  it('refuses a page whose combined entries exceed the requested limit as INTERNAL_ERROR', async () => {
    // The page contract counts resolved listings and unavailable ids together against the
    // requested limit. A host-injected backend overshooting it (2 listings + 1 unavailable id
    // for limit=2) is rejected whole: dispatch never slices the page or keeps its cursor.
    const page: SavedListingsPage = {
      listings: [bikeListing, sofaListing],
      unavailable_ids: ['synth-dead-001'],
      next_cursor: encodeSavedListingsCursor(2),
      coverage: 'bounded'
    };
    const output = await callTool(TOOL, { limit: 2 }, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('passes through a valid mixed page whose combined count fits the limit', async () => {
    // 1 resolved + 1 unavailable = 2 saved entries examined for limit=2: within the bound, so the
    // mixed page publishes untouched.
    const page: SavedListingsPage = { listings: [bikeListing], unavailable_ids: ['synth-dead-001'], next_cursor: null, coverage: 'complete' };
    const output = await callTool(TOOL, { limit: 2 }, syntheticBackend(() => page));
    expect(output).toEqual({ ok: true, backend: 'synthetic-saved', listings: [bikeListing], unavailable_ids: ['synth-dead-001'], next_cursor: null, coverage: 'complete' });
  });

  it('bounds the combined page at the maximum window in the success contract', () => {
    // savedListingsSuccessSchema superRefine: per-array max(20) alone would admit 40 saved
    // entries; the combined count is what the window actually bounds.
    const listings = Array.from({ length: MAX_SAVED_LISTINGS_WINDOW }, (_, index) => {
      const id = `synth-live-${String(index).padStart(2, '0')}`;
      return { ...bikeListing, id, url: canonicalUrl(id) };
    });
    const overBound = { ok: true, backend: 'synthetic-saved', listings, unavailable_ids: ['synth-dead-001'], next_cursor: null, coverage: 'complete' };
    expect(savedListingsSuccessSchema.safeParse(overBound).success).toBe(false);
    expect(savedListingsSuccessSchema.safeParse({ ...overBound, unavailable_ids: [] }).success).toBe(true);
  });

  it('refuses a page that omits unavailable_ids as INTERNAL_ERROR', async () => {
    // savedListingsSuccessSchema requires the field: silently omitting the disclosure is a
    // backend contract break, surfaced as the typed internal failure, never passed through.
    const page = { listings: [], next_cursor: null, coverage: 'unknown' } as unknown as SavedListingsPage;
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('maps a thrown ProviderError to the typed failure envelope', async () => {
    for (const code of ['AUTH_EXPIRED', 'RATE_LIMITED'] as const) {
      const output = await callTool(
        TOOL,
        {},
        syntheticBackend(() => {
          throw new ProviderError(code, 'The saved-listings read was refused by the provider.');
        })
      );
      expect(output.ok).toBe(false);
      expect((output.error as { code: string }).code).toBe(code);
    }
  });

  it('refuses a complete page carrying a continuation cursor as INTERNAL_ERROR', async () => {
    // savedListingsSuccessSchema superRefine: coverage 'complete' + non-null next_cursor is a
    // contradiction; the handler turns the output-validation failure into the INTERNAL_ERROR payload.
    const page: SavedListingsPage = {
      listings: [bikeListing],
      unavailable_ids: [],
      next_cursor: encodeSavedListingsCursor(1),
      coverage: 'complete'
    };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('surfaces an aborted MCP request as a rejected call, not a failure payload', async () => {
    const controller = new AbortController();
    const call = captureHandler(syntheticBackend((_input, signal) =>
      new Promise<SavedListingsPage>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('Backend operation aborted')), { once: true });
      })
    ));
    const pending = call({ id: 1, params: { name: TOOL, arguments: {} } }, { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error('caller cancelled the saved-listings read'));
    await expect(pending).rejects.toThrow('caller cancelled the saved-listings read');
  });
});
