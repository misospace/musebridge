import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { DenyAllAuthorizer } from '../src/authorization.js';
import { FixtureBackend, type MarketplaceBackend, type MarketplaceSearchPage } from '../src/backend.js';
import { listingSchema, type Listing, type MarketplaceSearchFilterField } from '../src/domain.js';
import { registerMarketplaceTools } from '../src/tools.js';

const TOOL = 'marketplace_search';

function makeListing(id: string, overrides: Partial<Listing> = {}): Listing {
  return listingSchema.parse({
    id,
    url: `https://example.com/marketplace/listing/${id}`,
    title: `Contract item ${id}`,
    price: 10,
    currency: 'USD',
    location: 'Portland, OR',
    posted_at: '2025-06-14T12:00:00.000Z',
    updated_at: null,
    description: 'Contract item for filter tests.',
    images: [],
    seller: null,
    state: 'active',
    ...overrides
  });
}

async function callSearch(args: Record<string, unknown>, backend: MarketplaceBackend = new FixtureBackend()): Promise<Record<string, unknown>> {
  const server = new Server({ name: 'search-filter-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'search-filter-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, backend, { error: () => undefined }, { authorizer: new DenyAllAuthorizer() });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: TOOL, arguments: args });
    return (result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function expectInvalidParams(args: Record<string, unknown>, backend: MarketplaceBackend = new FixtureBackend()): Promise<void> {
  await expect(callSearch(args, backend)).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
}

// A synthetic backend reports exactly the window it is handed and records what it received, so the
// report and the coverage composition are attributed to dispatch, never to the backend.
function syntheticPageBackend(
  listings: readonly Listing[],
  options: { coverage?: boolean; support?: readonly MarketplaceSearchFilterField[]; completeness?: 'unknown' | 'provider_confirmed' } = {}
): MarketplaceBackend & { received: Record<string, unknown>[] } {
  const backend = {
    received: [] as Record<string, unknown>[],
    name: 'synthetic-filters',
    ...(options.support !== undefined ? { searchFilterSupport: options.support } : {}),
    search(input: { [key: string]: unknown }): MarketplaceSearchPage | Listing[] {
      this.received.push(input as Record<string, unknown>);
      const page: Listing[] = [...listings];
      return options.coverage === false
        ? page
        : {
          listings: page,
          coverage: {
            scope: 'observed_window',
            observed_cards: listings.length,
            truncated: false,
            completeness: options.completeness ?? 'unknown'
          }
        };
    },
    fetch: () => null
  };
  return backend;
}

// The fixture's catalog descriptions all carry this phrase, so the tool-level tests read the
// reference backend's real listings instead of an empty window.
const baseArgs = { query: 'synthetic fixture', location: 'Portland', limit: 20 };

describe('marketplace_search filter contract', () => {
  it('serves an old caller a response with no filters key at all', async () => {
    const output = await callSearch(baseArgs);
    expect(output.ok).toBe(true);
    expect('filters' in output).toBe(false);
    expect(output.coverage).toMatchObject({ scope: 'observed_window' });
  });

  it('echoes an empty filters request as an empty report over the observed window', async () => {
    const withFilters = await callSearch({ ...baseArgs, filters: {} });
    expect(withFilters.filters).toEqual({ scope: 'observed_window', applied: [], unapplied: [] });
  });

  it('reports which requested dimensions the fixture backend enforced', async () => {
    // The fixture catalog is historically dated, so the schema-max age keeps a non-empty window;
    // a short bound would empty it and sort would truthfully report unapplied (see below).
    const output = await callSearch({
      ...baseArgs,
      filters: { conditions: ['used_good'], max_age_days: 3650, delivery: 'shipping', sort: 'price_asc' }
    });
    expect(output.filters).toEqual({
      scope: 'observed_window',
      applied: ['conditions', 'max_age_days', 'sort'],
      unapplied: ['delivery']
    });
  });

  it('marks a filter drop as a truncated window without erasing the observed card count', async () => {
    const baseline = await callSearch(baseArgs);
    const filtered = await callSearch({ ...baseArgs, filters: { conditions: ['refurbished'] } });
    expect((filtered.listings as Listing[]).map(({ id }) => id)).toEqual(['fixture-lamp-004']);
    expect(filtered.coverage).toMatchObject({ observed_cards: (baseline.coverage as Record<string, unknown>).observed_cards });
  });

  it('refuses malformed filters as JSON-RPC InvalidParams before any listing work', async () => {
    for (const filters of [
      { conditions: [] },
      { conditions: ['unknown'] },
      { max_age_days: 0 },
      { max_age_days: 2.5 },
      { delivery: 'carboot' },
      { sort: 'closest' },
      { unsupported: true }
    ]) {
      await expectInvalidParams({ ...baseArgs, filters });
    }
    await expectInvalidParams({ ...baseArgs, filter: {} });
  });

  it('never trims a backend that declares no filter support, and names every dimension unapplied', async () => {
    const listings = [makeListing('f-keep-a', { condition: 'used_fair' }), makeListing('f-keep-b')];
    const backend = syntheticPageBackend(listings);
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'], delivery: 'pickup', sort: 'price_asc' } }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-keep-a', 'f-keep-b']);
    expect(output.filters).toEqual({
      scope: 'observed_window',
      applied: [],
      unapplied: ['conditions', 'delivery', 'sort']
    });
    expect(backend.received[0]).toMatchObject({ filters: { conditions: ['new'], delivery: 'pickup', sort: 'price_asc' } });
  });

  it('truncates the window when a supported filter drops an otherwise valid card', async () => {
    const listings = [makeListing('f-trunc-keep', { condition: 'new' }), makeListing('f-trunc-drop', { condition: 'used' })];
    const backend = syntheticPageBackend(listings, { support: ['conditions'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-trunc-keep']);
    expect(output.coverage).toMatchObject({ observed_cards: 2, truncated: true, completeness: 'unknown' });
  });

  it('leaves the truncation flag a backend set alone when the filter drops nothing', async () => {
    const backend = syntheticPageBackend([makeListing('f-honest', { condition: 'new' })], { support: ['conditions'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect(output.coverage).toMatchObject({ truncated: false });
  });

  it('reports the filter scope for a bare-array backend that predates the coverage page', async () => {
    const backend = syntheticPageBackend([makeListing('f-bare')], { coverage: false, support: ['sort'] });
    const output = await callSearch({ ...baseArgs, filters: { sort: 'relevance' } }, backend);
    expect('coverage' in output).toBe(false);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['sort'], unapplied: [] });
  });

  it('keeps an undated listing out of a max_age_days window on the backend that observes posting times', async () => {
    // Dispatch measures age against the live clock, so the kept row is dated relative to now.
    const recentPost = new Date(Date.now() - 86_400_000).toISOString();
    const listings = [makeListing('f-aged-keep', { posted_at: recentPost }), makeListing('f-aged-drop', { posted_at: null })];
    const backend = syntheticPageBackend(listings, { support: ['max_age_days'] });
    const output = await callSearch({ ...baseArgs, filters: { max_age_days: 30 } }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-aged-keep']);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['max_age_days'], unapplied: [] });
  });

  it('fails closed when a filter would hide a malformed row instead of returning an empty success', async () => {
    // A host backend declaring conditions support returns a row that breaks the listing contract
    // (no title) while carrying a condition value. A `conditions: ['new']` request must not drop the
    // invalid row before validation and report an empty success: the malformed window fails closed.
    const malformedRow = {
      id: 'f-drift-title',
      url: 'https://example.com/marketplace/listing/f-drift-title',
      price: 5,
      currency: 'USD',
      location: 'Portland, OR',
      posted_at: '2025-06-14T12:00:00.000Z',
      updated_at: null,
      description: 'Deliberately missing a title.',
      images: [],
      seller: null,
      state: 'active',
      condition: 'used_good'
    } as unknown as Listing;
    const backend = syntheticPageBackend([malformedRow], { support: ['conditions'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect(output).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('fails closed when a filter would hide an over-bound page instead of returning a trimmed success', async () => {
    // A backend returns one row past the 20-row window bound. Even though `conditions: ['new']`
    // would trim the window under the bound, the original page is validated first and rejected.
    const rows: Listing[] = [];
    for (let i = 0; i < 21; i += 1) rows.push(makeListing(`f-over-${i}`, { condition: i < 5 ? 'new' : 'used' }));
    const backend = syntheticPageBackend(rows, { support: ['conditions'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect(output).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('still returns a legitimate empty window when valid rows simply do not match', async () => {
    // The same filter that must fail on drift still succeeds when every row is valid and none match:
    // an empty observed window, truncated because a valid card was dropped, never provider-confirmed.
    const backend = syntheticPageBackend([makeListing('f-valid-used', { condition: 'used_good' })], { support: ['conditions'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect(output.ok).toBe(true);
    expect((output.listings as Listing[])).toHaveLength(0);
    expect(output.coverage).toMatchObject({ observed_cards: 1, truncated: true, completeness: 'unknown' });
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['conditions'], unapplied: [] });
  });

  it('downgrades a provider-confirmed claim whenever a filter drops a card', async () => {
    // The listing contract allows a coverage-carrying backend to pair provider_confirmed with
    // non-empty rows. Once a filter drops one of those rows, the provider's exhaustion claim no
    // longer describes the returned window: the result stays a success but reads as truncated and
    // unknown, never as provider-confirmed absence (or a provider-confirmed trimmed subset).
    const backend = syntheticPageBackend(
      [makeListing('f-confirm-keep', { condition: 'new' }), makeListing('f-confirm-drop', { condition: 'used' })],
      { support: ['conditions'], completeness: 'provider_confirmed' }
    );
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'] } }, backend);
    expect(output.ok).toBe(true);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-confirm-keep']);
    expect(output.coverage).toMatchObject({ observed_cards: 2, truncated: true, completeness: 'unknown' });
  });

  it('never reports sort applied over a window a hard filter emptied', async () => {
    // The report must reflect what rows proved, not what was requested: an empty window has no
    // ordering fact, so the supported sort is named unapplied even though it was supported.
    const backend = syntheticPageBackend([makeListing('f-drained', { condition: 'used_good', price: 5 })], { support: ['conditions', 'sort'] });
    const output = await callSearch({ ...baseArgs, filters: { conditions: ['new'], sort: 'price_asc' } }, backend);
    expect(output.ok).toBe(true);
    expect((output.listings as Listing[])).toHaveLength(0);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['conditions'], unapplied: ['sort'] });
  });
});

describe('marketplace_search price bounds (#340)', () => {
  it('reports the bounds applied over a single-currency window and drops the rows outside it', async () => {
    const backend = syntheticPageBackend([
      makeListing('f-bound-keep', { price: 20 }),
      makeListing('f-bound-drop', { price: 5 })
    ]);
    const output = await callSearch({ ...baseArgs, min_price: 10, max_price: 100 }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-bound-keep']);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['min_price', 'max_price'], unapplied: [] });
    expect(output.coverage).toMatchObject({ observed_cards: 2, truncated: true, completeness: 'unknown' });
  });

  it('declines the bounds over a mixed-currency window and leaves every row untouched', async () => {
    const backend = syntheticPageBackend([
      makeListing('f-bound-eur', { price: 5, currency: 'EUR' }),
      makeListing('f-bound-usd', { price: 300 })
    ]);
    const output = await callSearch({ ...baseArgs, min_price: 10, max_price: 100 }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-bound-eur', 'f-bound-usd']);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: [], unapplied: ['min_price', 'max_price'] });
    expect(output.coverage).toMatchObject({ truncated: false, completeness: 'unknown' });
  });

  it('declines the bounds over a mixed-currency window even when a filters object is requested', async () => {
    const backend = syntheticPageBackend([
      makeListing('f-bound-mix-eur', { price: 5, currency: 'EUR' }),
      makeListing('f-bound-mix-usd', { price: 300 })
    ], { support: ['sort'] });
    const output = await callSearch({ ...baseArgs, min_price: 10, filters: { sort: 'relevance' } }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-bound-mix-eur', 'f-bound-mix-usd']);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: ['sort'], unapplied: ['min_price'] });
  });

  it('does not re-apply a declined bound over a narrowed mixed-currency slice (#340)', async () => {
    const backend = new FixtureBackend([
      makeListing('f-bound-limit-eur', { price: 5, currency: 'EUR' }),
      makeListing('f-bound-limit-usd', { price: 300 })
    ]);
    const output = await callSearch({
      query: 'Contract item',
      location: 'Portland, OR',
      limit: 1,
      min_price: 10
    }, backend);
    expect((output.listings as Listing[]).map(({ id }) => id)).toEqual(['f-bound-limit-eur']);
    expect(output.filters).toEqual({ scope: 'observed_window', applied: [], unapplied: ['min_price'] });
    expect(output.coverage).toMatchObject({ observed_cards: 2, truncated: true });
  });

  it('reports a bound request even without a filters object, and stays silent without either', async () => {
    const backend = syntheticPageBackend([makeListing('f-bound-report', { price: 20 })]);
    const bounded = await callSearch({ ...baseArgs, min_price: 5 }, backend);
    expect(bounded.filters).toEqual({ scope: 'observed_window', applied: ['min_price'], unapplied: [] });
    const plain = await callSearch(baseArgs, backend);
    expect('filters' in plain).toBe(false);
  });
});
