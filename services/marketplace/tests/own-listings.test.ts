import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { DenyAllAuthorizer, subjectDigest } from '../src/authorization.js';
import { FixtureBackend, ProviderError, type MarketplaceBackend, type OwnListingsPage } from '../src/backend.js';
import { FIXTURE_OWN_LISTINGS, FIXTURE_OWN_LISTINGS_ACCOUNT } from '../src/fixtures.js';
import { encodeOwnListingsCursor, isOwnListingsCursor } from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const TOOL = 'marketplace_my_listings';
const FIXTURE_IDS = FIXTURE_OWN_LISTINGS.map(({ id }) => id);
const digestOf = (window: Array<{ id: string; status: string }>) =>
  subjectDigest({ account: FIXTURE_OWN_LISTINGS_ACCOUNT, window });
const servedWindow = (output: Record<string, unknown>) =>
  (output.listings as Array<{ id: string; status: string }>).map(({ id, status }) => ({ id, status }));
const servedIds = (output: Record<string, unknown>) => servedWindow(output).map(({ id }) => id);

async function withSession<T>(
  action: (client: Client) => Promise<T>,
  primary: MarketplaceBackend = new FixtureBackend(),
  options: MarketplaceToolOptions = {}
): Promise<T> {
  const server = new Server({ name: 'own-listings-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'own-listings-test-client', version: '1.0.0' });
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

function fixtureBackendWithoutOwnListings(): FixtureBackend {
  const backend = new FixtureBackend();
  Object.defineProperty(backend, 'listOwnListings', { value: undefined, configurable: true });
  return backend;
}

type OwnListingsBehavior = NonNullable<MarketplaceBackend['listOwnListings']>;

function syntheticBackend(behavior: OwnListingsBehavior): MarketplaceBackend {
  return { name: 'synthetic-own', search: () => [], fetch: () => null, listOwnListings: behavior };
}

describe('marketplace_my_listings over the fixture backend', () => {
  it('returns the whole own set in fixture order with complete coverage on a default call', async () => {
    const output = await callTool(TOOL, {});
    expect(output).toMatchObject({
      ok: true,
      backend: 'fixture',
      source: 'own_account',
      coverage: 'complete',
      next_cursor: null,
      observed_count: FIXTURE_OWN_LISTINGS.length
    });
    expect(output.account).toEqual(FIXTURE_OWN_LISTINGS_ACCOUNT);
    expect(servedIds(output)).toEqual(FIXTURE_IDS);
    expect(output.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(output.digest).toBe(digestOf(servedWindow(output)));
  });

  it('narrows the set with the status filter and reports the filtered size as observed_count', async () => {
    const draft = await callTool(TOOL, { status: 'draft' });
    expect(draft).toMatchObject({ ok: true, observed_count: 1 });
    const draftListings = draft.listings as Array<{ id: string; url: string | null }>;
    expect(draftListings.map(({ id }) => id)).toEqual(['fixture-own-draft-004']);
    expect(draftListings[0]?.url).toBeNull();

    const cases = [
      ['active', ['fixture-own-bike-001', 'fixture-own-shelf-005']],
      ['pending', ['fixture-own-chair-002']],
      ['sold', ['fixture-own-lamp-003']]
    ] as const;
    for (const [status, ids] of cases) {
      const output = await callTool(TOOL, { status });
      expect(output).toMatchObject({ ok: true, observed_count: ids.length });
      expect(servedIds(output)).toEqual(ids);
    }
  });

  it('pages the own set through the cursor chain, serving every id exactly once', async () => {
    const first = await callTool(TOOL, { limit: 2 });
    expect(first).toMatchObject({ ok: true, coverage: 'bounded' });
    expect(servedIds(first)).toEqual(['fixture-own-bike-001', 'fixture-own-chair-002']);
    expect(typeof first.next_cursor).toBe('string');
    expect(isOwnListingsCursor(first.next_cursor as string)).toBe(true);

    const second = await callTool(TOOL, { limit: 2, cursor: first.next_cursor as string });
    expect(second).toMatchObject({ ok: true, coverage: 'bounded' });
    expect(servedIds(second)).toEqual(['fixture-own-lamp-003', 'fixture-own-draft-004']);

    const third = await callTool(TOOL, { limit: 2, cursor: second.next_cursor as string });
    expect(third).toMatchObject({ ok: true, coverage: 'complete', next_cursor: null });
    expect(servedIds(third)).toEqual(['fixture-own-shelf-005']);

    const seen = [...servedIds(first), ...servedIds(second), ...servedIds(third)];
    expect([...seen].sort()).toEqual([...FIXTURE_IDS].sort());
  });

  it('rejects malformed statuses, cursors, and limits as InvalidParams', async () => {
    await expect(callTool(TOOL, { status: 'archived' })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    const invalidCursors = ['zz', '0', '!!', 'A'.repeat(33), Buffer.from('abc').toString('base64url')];
    for (const cursor of invalidCursors) {
      await expect(callTool(TOOL, { cursor })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    for (const limit of [0, 21, 1.5]) {
      await expect(callTool(TOOL, { limit })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  it('reports a cursor at or past the end as an empty unknown window, never a false completion', async () => {
    for (const offset of [FIXTURE_OWN_LISTINGS.length, FIXTURE_OWN_LISTINGS.length + 4]) {
      const output = await callTool(TOOL, { cursor: encodeOwnListingsCursor(offset) });
      expect(output).toEqual({
        ok: true,
        backend: 'fixture',
        source: 'own_account',
        account: FIXTURE_OWN_LISTINGS_ACCOUNT,
        listings: [],
        observed_count: FIXTURE_OWN_LISTINGS.length,
        next_cursor: null,
        coverage: 'unknown',
        digest: digestOf([])
      });
    }
  });

  it('is withheld when the primary backend lacks an own-listings read path', async () => {
    const primary = fixtureBackendWithoutOwnListings();
    const names = await withSession(async (client) => (await client.listTools()).tools.map(({ name }) => name), primary);
    expect(names).not.toContain(TOOL);
    await expect(callTool(TOOL, {}, primary)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });

  it('digests the served window deterministically, matching an independent recomputation', async () => {
    const first = await callTool(TOOL, {});
    const second = await callTool(TOOL, {});
    expect(first.digest).toBe(second.digest);
    expect(first.digest).toBe(subjectDigest({
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      window: FIXTURE_OWN_LISTINGS.map(({ id, status }) => ({ id, status }))
    }));
  });

  it('serves the read without any approval grant under a deny-all authorizer', async () => {
    const result = await withSession(
      (client) => client.callTool({ name: TOOL, arguments: {} }),
      new FixtureBackend(),
      { authorizer: new DenyAllAuthorizer() }
    );
    const output = (result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
    expect(output).toMatchObject({ ok: true, source: 'own_account' });
  });
});

describe('marketplace_my_listings passthrough and bounds', () => {
  it('passes a synthetic page through untouched apart from dispatch provenance and digest', async () => {
    const page: OwnListingsPage = {
      account: { id: 'synth-seller-001', name: 'Synthetic Seller' },
      listings: [FIXTURE_OWN_LISTINGS[0]!],
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output).toEqual({
      ok: true,
      backend: 'synthetic-own',
      source: 'own_account',
      account: page.account,
      listings: page.listings,
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete',
      digest: subjectDigest({ account: page.account, window: [{ id: 'fixture-own-bike-001', status: 'active' }] })
    });
  });

  it('refuses a page wider than the requested limit as INTERNAL_ERROR', async () => {
    const page: OwnListingsPage = {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [FIXTURE_OWN_LISTINGS[0]!, FIXTURE_OWN_LISTINGS[1]!],
      observed_count: 2,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, { limit: 1 }, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('refuses a page whose observed set is smaller than the window it serves as INTERNAL_ERROR', async () => {
    const page: OwnListingsPage = {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [FIXTURE_OWN_LISTINGS[0]!, FIXTURE_OWN_LISTINGS[1]!],
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('refuses a draft served with a public url as INTERNAL_ERROR', async () => {
    const page: OwnListingsPage = {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [{ ...FIXTURE_OWN_LISTINGS[3]!, url: 'https://example.com/marketplace/listing/fixture-own-draft-004' }],
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
  });

  it('refuses a page whose rows contradict the requested status filter as INTERNAL_ERROR, publishing no digest', async () => {
    const page: OwnListingsPage = {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [FIXTURE_OWN_LISTINGS[0]!],
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, { status: 'sold' }, syntheticBackend(() => page));
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
    expect(output).not.toHaveProperty('digest');
  });

  it('serves a null currency as the explicit unknown instead of refusing the page', async () => {
    const page: OwnListingsPage = {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [{ ...FIXTURE_OWN_LISTINGS[0]!, currency: null }],
      observed_count: 1,
      next_cursor: null,
      coverage: 'complete'
    };
    const output = await callTool(TOOL, {}, syntheticBackend(() => page));
    expect(output).toMatchObject({ ok: true, source: 'own_account' });
    expect((output.listings as Array<{ id: string; currency: string | null }>)[0]?.currency).toBeNull();
    expect(output.digest).toBe(subjectDigest({ account: page.account, window: [{ id: 'fixture-own-bike-001', status: 'active' }] }));
  });

  it('refuses a currency a host backend serves that is not a supported ISO 4217 code as INTERNAL_ERROR', async () => {
    for (const currency of ['US', 'usd', 'USDT', 'ABC', 'XXX', '']) {
      const page: OwnListingsPage = {
        account: FIXTURE_OWN_LISTINGS_ACCOUNT,
        listings: [{ ...FIXTURE_OWN_LISTINGS[0]!, currency }],
        observed_count: 1,
        next_cursor: null,
        coverage: 'complete'
      };
      const output = await callTool(TOOL, {}, syntheticBackend(() => page));
      expect(output.ok).toBe(false);
      expect((output.error as { code: string }).code).toBe('INTERNAL_ERROR');
    }
  });

  it('maps a thrown ProviderError to the typed failure envelope', async () => {
    const output = await callTool(
      TOOL,
      {},
      syntheticBackend(() => {
        throw new ProviderError('RATE_LIMITED', 'The own-listings read was refused by the provider.');
      })
    );
    expect(output.ok).toBe(false);
    expect((output.error as { code: string }).code).toBe('RATE_LIMITED');
  });
});
