import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { DenyAllAuthorizer } from '../src/authorization.js';
import { FixtureBackend, ProviderError, type MarketplaceBackend, type SavedListingsPage } from '../src/backend.js';
import { FIXTURE_LISTINGS } from '../src/fixtures.js';
import { encodeSavedListingsCursor, isSavedListingsCursor } from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const TOOL = 'marketplace_saved_listings';
// Deduped and skip-missing view of FIXTURE_SAVED_LISTINGS resolved against the fixture catalog.
const OBSERVED_IDS = ['fixture-bike-001', 'fixture-sofa-006', 'fixture-camera-003', 'fixture-lamp-004'];
const canonicalUrl = (id: string) => `https://example.com/marketplace/listing/${id}`;
const bikeListing = FIXTURE_LISTINGS.find(({ id }) => id === 'fixture-bike-001');
if (!bikeListing) throw new Error('fixture catalog must contain fixture-bike-001');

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
    const listings = output.listings as Array<{ id: string; url: string }>;
    expect(listings.map(({ id }) => id)).toEqual(OBSERVED_IDS);
    expect(listings.map(({ url }) => url)).toEqual(OBSERVED_IDS.map(canonicalUrl));
  });

  it('pages the saved set: a bounded first window, then the tail completes the chain', async () => {
    const first = await callTool(TOOL, { limit: 2 });
    expect(first).toMatchObject({ ok: true, coverage: 'bounded' });
    const firstIds = (first.listings as Array<{ id: string }>).map(({ id }) => id);
    // bike once (dedup) and sofa next, in saved order.
    expect(firstIds).toEqual(['fixture-bike-001', 'fixture-sofa-006']);
    expect(typeof first.next_cursor).toBe('string');
    expect(isSavedListingsCursor(first.next_cursor as string)).toBe(true);

    const second = await callTool(TOOL, { limit: 2, cursor: first.next_cursor as string });
    expect(second).toMatchObject({ ok: true, coverage: 'complete', next_cursor: null });
    // camera after sofa proves order; fixture-gone-404 never appears because it has no match.
    expect((second.listings as Array<{ id: string }>).map(({ id }) => id)).toEqual(['fixture-camera-003', 'fixture-lamp-004']);
  });

  it('accepts an encoded offset as a cursor input (round-trip)', async () => {
    const output = await callTool(TOOL, { cursor: encodeSavedListingsCursor(2) });
    expect(output).toMatchObject({ ok: true, coverage: 'complete', next_cursor: null });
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
    expect(output).toEqual({ ok: true, backend: 'fixture', listings: [], next_cursor: null, coverage: 'unknown' });
  });

  it('reports a verified-empty saved set as a complete empty page', async () => {
    // An empty catalog resolves every saved id to nothing: the fixture still holds the whole
    // (empty) set by construction, so this is a verified empty, not an error or a guess.
    const output = await callTool(TOOL, {}, new FixtureBackend([]));
    expect(output).toEqual({ ok: true, backend: 'fixture', listings: [], next_cursor: null, coverage: 'complete' });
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
    const page: SavedListingsPage = { listings: [bikeListing], next_cursor: null, coverage: 'unknown' };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output).toEqual({ ok: true, backend: 'synthetic-saved', listings: [bikeListing], next_cursor: null, coverage: 'unknown' });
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
