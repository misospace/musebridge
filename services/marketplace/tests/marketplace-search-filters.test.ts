import { describe, expect, it } from 'vitest';
import { FixtureBackend } from '../src/backend.js';
import {
  listingSchema,
  marketplaceSearchFiltersSchema,
  searchInputSchema,
  type Listing,
  type MarketplaceSearchFilterField,
  type MarketplaceSearchFilters
} from '../src/domain.js';
import { applyMarketplaceSearchFilters, listingMatchesSearchFilters, sortListingsForSearchOrder } from '../src/marketplace-search-filters.js';

const DAY = 86_400_000;
const NOW = new Date('2025-06-15T12:00:00.000Z');
const signal = new AbortController().signal;

function makeListing(id: string, overrides: Partial<Listing> = {}): Listing {
  return listingSchema.parse({
    id,
    url: `https://example.com/marketplace/listing/${id}`,
    title: `Synthetic test item ${id}`,
    price: 10,
    currency: 'USD',
    location: 'Portland, OR',
    posted_at: '2025-06-14T12:00:00.000Z',
    updated_at: null,
    description: 'Synthetic fixture item for filter tests.',
    images: [],
    seller: null,
    state: 'active',
    ...overrides
  });
}

const ids = (listings: readonly Listing[]) => listings.map(({ id }) => id);
const daysBeforeNow = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
// FixtureBackend.search reads the live clock, so its windows are built relative to Date.now().
const nowMinus = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const portlandSearch = (overrides: Record<string, unknown> = {}) =>
  searchInputSchema.parse({ query: 'fixture listing', location: 'Portland, OR', limit: 20, ...overrides });
const testItemSearch = (overrides: Record<string, unknown> = {}) =>
  searchInputSchema.parse({ query: 'synthetic test item', location: 'Portland', limit: 20, ...overrides });

describe('listingMatchesSearchFilters', () => {
  it('keeps only listings whose observed condition is requested; absent and unknown never satisfy it', () => {
    const good = makeListing('f-cond-good', { condition: 'used_good' });
    const absent = makeListing('f-cond-absent');
    const unknown = makeListing('f-cond-unknown', { condition: 'unknown' });
    expect(listingMatchesSearchFilters(good, { conditions: ['used_good'] }, NOW)).toBe(true);
    expect(listingMatchesSearchFilters(good, { conditions: ['new'] }, NOW)).toBe(false);
    expect(listingMatchesSearchFilters(absent, { conditions: ['used_good'] }, NOW)).toBe(false);
    expect(listingMatchesSearchFilters(unknown, { conditions: ['used_good'] }, NOW)).toBe(false);
  });

  it('treats max_age_days as inclusive of exactly N days and never lets a null posted_at satisfy it', () => {
    expect(listingMatchesSearchFilters(makeListing('f-age-exact', { posted_at: daysBeforeNow(7) }), { max_age_days: 7 }, NOW)).toBe(true);
    expect(listingMatchesSearchFilters(makeListing('f-age-over', { posted_at: daysBeforeNow(8) }), { max_age_days: 7 }, NOW)).toBe(false);
    expect(listingMatchesSearchFilters(makeListing('f-age-null', { posted_at: null }), { max_age_days: 7 }, NOW)).toBe(false);
  });

  it('combines requested dimensions with AND semantics', () => {
    const filters: MarketplaceSearchFilters = { conditions: ['used_good'], max_age_days: 7 };
    expect(listingMatchesSearchFilters(makeListing('f-and-ok', { condition: 'used_good', posted_at: daysBeforeNow(6) }), filters, NOW)).toBe(true);
    expect(listingMatchesSearchFilters(makeListing('f-and-old', { condition: 'used_good', posted_at: daysBeforeNow(60) }), filters, NOW)).toBe(false);
    expect(listingMatchesSearchFilters(makeListing('f-and-cond', { condition: 'new', posted_at: daysBeforeNow(1) }), filters, NOW)).toBe(false);
  });
});

describe('sortListingsForSearchOrder', () => {
  it('relevance preserves the input order exactly', () => {
    const shuffled = [makeListing('f-rel-1', { price: 300 }), makeListing('f-rel-2', { price: 1 }), makeListing('f-rel-3', { price: 150 })];
    expect(ids(sortListingsForSearchOrder('relevance', shuffled))).toEqual(['f-rel-1', 'f-rel-2', 'f-rel-3']);
  });

  it('price orders known prices with nulls last in both directions and equal prices keep input order', () => {
    const p300 = makeListing('f-p-300', { price: 300 });
    const noPrice = makeListing('f-p-null', { price: null });
    const p10a = makeListing('f-p-10a', { price: 10 });
    const p10b = makeListing('f-p-10b', { price: 10 });
    const input = [p300, noPrice, p10a, p10b];
    expect(ids(sortListingsForSearchOrder('price_asc', input))).toEqual(['f-p-10a', 'f-p-10b', 'f-p-300', 'f-p-null']);
    expect(ids(sortListingsForSearchOrder('price_desc', input))).toEqual(['f-p-300', 'f-p-10a', 'f-p-10b', 'f-p-null']);
  });

  it('newest sorts posted_at descending with nulls last and equal timestamps stable', () => {
    const older = makeListing('f-n-old', { posted_at: daysBeforeNow(9) });
    const sameA = makeListing('f-n-same-a', { posted_at: daysBeforeNow(2) });
    const sameB = makeListing('f-n-same-b', { posted_at: daysBeforeNow(2) });
    const noDate = makeListing('f-n-null', { posted_at: null });
    expect(ids(sortListingsForSearchOrder('newest', [noDate, sameB, older, sameA]))).toEqual(['f-n-same-b', 'f-n-same-a', 'f-n-old', 'f-n-null']);
  });

  it('a price order over a window that mixes currency units preserves the incoming order exactly', () => {
    const eur = makeListing('f-mix-eur', { price: 5, currency: 'EUR' });
    const usdHigh = makeListing('f-mix-usd-high', { price: 300 });
    const noPriceJpy = makeListing('f-mix-jpy', { price: null, currency: 'JPY' });
    const usdLow = makeListing('f-mix-usd-low', { price: 10 });
    const input = [eur, usdHigh, noPriceJpy, usdLow];
    for (const order of ['price_asc', 'price_desc'] as const) {
      expect(ids(sortListingsForSearchOrder(order, input))).toEqual(['f-mix-eur', 'f-mix-usd-high', 'f-mix-jpy', 'f-mix-usd-low']);
    }
  });

  it('treats a currency code differing only in case as the same unit', () => {
    // #315 keeps served listings upper-case; these rows exercise the helper's case-insensitive grouping directly.
    const lower = { ...makeListing('f-case-lower'), price: 300, currency: 'usd' };
    const upper = { ...makeListing('f-case-upper'), price: 10, currency: 'USD' };
    expect(ids(sortListingsForSearchOrder('price_asc', [lower, upper]))).toEqual(['f-case-upper', 'f-case-lower']);
  });

  it('returns a new array and never mutates the input', () => {
    const input = [makeListing('f-mut-a', { price: 1 }), makeListing('f-mut-b', { price: 2 })];
    const original = ids(input);
    const sorted = sortListingsForSearchOrder('price_desc', input);
    expect(sorted).not.toBe(input);
    expect(ids(input)).toEqual(original);
    expect(ids(sorted)).toEqual(['f-mut-b', 'f-mut-a']);
  });
});

describe('applyMarketplaceSearchFilters', () => {
  const FULL_SUPPORT: readonly MarketplaceSearchFilterField[] = ['conditions', 'max_age_days', 'delivery', 'sort'];

  it('reports an unsupported dimension unapplied, drops nothing, and passes the window through untouched', () => {
    // None of these would survive a conditions:['new'] filter, yet an unsupported dimension never trims.
    const listings = [
      makeListing('f-unsup-a', { condition: 'used_fair', posted_at: daysBeforeNow(400) }),
      makeListing('f-unsup-b'),
      makeListing('f-unsup-c', { condition: 'unknown' })
    ];
    const outcome = applyMarketplaceSearchFilters(listings, { conditions: ['new'] }, [], NOW);
    expect(outcome.listings).toEqual(listings);
    expect(outcome.dropped).toBe(0);
    expect(outcome.applied).toEqual([]);
    expect(outcome.unapplied).toEqual(['conditions']);
  });

  it('counts every drop across supported hard dimensions and reports them applied', () => {
    const keep = makeListing('f-hard-keep', { condition: 'used_good', posted_at: daysBeforeNow(2) });
    const badCond = makeListing('f-hard-cond', { condition: 'used_fair', posted_at: daysBeforeNow(2) });
    const tooOld = makeListing('f-hard-age', { condition: 'used_good', posted_at: daysBeforeNow(40) });
    const outcome = applyMarketplaceSearchFilters(
      [keep, badCond, tooOld],
      { conditions: ['used_good'], max_age_days: 7 },
      ['conditions', 'max_age_days'],
      NOW
    );
    expect(ids(outcome.listings)).toEqual(['f-hard-keep']);
    expect(outcome.dropped).toBe(2);
    expect(outcome.applied).toEqual(['conditions', 'max_age_days']);
  });

  it('always reports delivery unapplied, even if a backend claims to support it', () => {
    // No Phase 1 backend observes a structured delivery fact, so the dimension is never enforced.
    const outcome = applyMarketplaceSearchFilters([makeListing('f-deliv')], { delivery: 'pickup' }, FULL_SUPPORT, NOW);
    expect(outcome.listings).toHaveLength(1);
    expect(outcome.dropped).toBe(0);
    expect(outcome.applied).toEqual([]);
    expect(outcome.unapplied).toEqual(['delivery']);
  });

  it('applies sort once at least one listing carries the ordering fact', () => {
    const older = makeListing('f-sort-old', { posted_at: daysBeforeNow(9) });
    const fresher = makeListing('f-sort-fresh', { posted_at: daysBeforeNow(1) });
    const noDate = makeListing('f-sort-null', { posted_at: null });
    const outcome = applyMarketplaceSearchFilters([older, noDate, fresher], { sort: 'newest' }, ['sort'], NOW);
    expect(outcome.applied).toEqual(['sort']);
    expect(ids(outcome.listings)).toEqual(['f-sort-fresh', 'f-sort-old', 'f-sort-null']);
  });

  it('reports sort unapplied with the order unchanged when no listing carries the ordering fact', () => {
    const a = makeListing('f-nofact-a', { price: null, posted_at: null });
    const b = makeListing('f-nofact-b', { price: null, posted_at: null });
    for (const sort of ['newest', 'price_asc'] as const) {
      const outcome = applyMarketplaceSearchFilters([a, b], { sort }, ['sort'], NOW);
      expect(outcome.applied).toEqual([]);
      expect(outcome.unapplied).toEqual(['sort']);
      expect(ids(outcome.listings)).toEqual(['f-nofact-a', 'f-nofact-b']);
    }
  });

  it('reports sort unapplied on an empty window: no row carried an ordering fact', () => {
    for (const sort of ['newest', 'price_asc', 'price_desc', 'relevance'] as const) {
      const outcome = applyMarketplaceSearchFilters([], { sort }, ['sort'], NOW);
      expect(outcome.listings).toEqual([]);
      expect(outcome.applied).toEqual([]);
      expect(outcome.unapplied).toEqual(['sort']);
    }
  });

  it('reports a price sort unapplied, order untouched, when the window mixes currencies (#337)', () => {
    const eur = makeListing('f-mix-a', { price: 5, currency: 'EUR' });
    const usdB = makeListing('f-mix-b', { price: 300 });
    const usdC = makeListing('f-mix-c', { price: 10 });
    for (const sort of ['price_asc', 'price_desc'] as const) {
      const outcome = applyMarketplaceSearchFilters([eur, usdB, usdC], { sort }, ['sort'], NOW);
      expect(outcome.applied).toEqual([]);
      expect(outcome.unapplied).toEqual(['sort']);
      expect(ids(outcome.listings)).toEqual(['f-mix-a', 'f-mix-b', 'f-mix-c']);
    }
  });

  it('applies a price sort when null-priced rows carry a different currency (no amount, no conflict)', () => {
    const noPriceEur = makeListing('f-mix-ok-a', { price: null, currency: 'EUR' });
    const usdB = makeListing('f-mix-ok-b', { price: 300 });
    const usdC = makeListing('f-mix-ok-c', { price: 10 });
    const outcome = applyMarketplaceSearchFilters([noPriceEur, usdB, usdC], { sort: 'price_asc' }, ['sort'], NOW);
    expect(outcome.applied).toEqual(['sort']);
    expect(ids(outcome.listings)).toEqual(['f-mix-ok-c', 'f-mix-ok-b', 'f-mix-ok-a']);
  });

  it('applies a price sort when priced rows share one unit written in mixed case (#337)', () => {
    // As above: mixed-case rows exist only to exercise the helper's grouping (#315 pin).
    const lower = { ...makeListing('f-mix-case-a'), price: 300, currency: 'usd' };
    const upper = { ...makeListing('f-mix-case-b'), price: 10, currency: 'USD' };
    const outcome = applyMarketplaceSearchFilters([lower, upper], { sort: 'price_asc' }, ['sort'], NOW);
    expect(outcome.applied).toEqual(['sort']);
    expect(ids(outcome.listings)).toEqual(['f-mix-case-b', 'f-mix-case-a']);
  });

  it('treats relevance as always observed: applied and order-preserving without any ordering fact', () => {
    const a = makeListing('f-rel-a', { price: null, posted_at: null });
    const b = makeListing('f-rel-b', { price: null, posted_at: null });
    const outcome = applyMarketplaceSearchFilters([a, b], { sort: 'relevance' }, ['sort'], NOW);
    expect(outcome.applied).toEqual(['sort']);
    expect(ids(outcome.listings)).toEqual(['f-rel-a', 'f-rel-b']);
  });

  it('orders applied and unapplied in canonical field order regardless of request shape', () => {
    const outcome = applyMarketplaceSearchFilters(
      [makeListing('f-order-a', { condition: 'new', posted_at: daysBeforeNow(1) })],
      { sort: 'newest', delivery: 'shipping', max_age_days: 30, conditions: ['new'] },
      ['conditions', 'sort'],
      NOW
    );
    expect(outcome.applied).toEqual(['conditions', 'sort']);
    expect(outcome.unapplied).toEqual(['max_age_days', 'delivery']);
  });
});

describe('price bounds over the observed window (#340)', () => {
  it('declines a bound over a window that mixes currencies and keeps every row in order', () => {
    const eur = makeListing('f-bound-mix-a', { price: 5, currency: 'EUR' });
    const usdHigh = makeListing('f-bound-mix-b', { price: 300 });
    const usdLow = makeListing('f-bound-mix-c', { price: 10 });
    const outcome = applyMarketplaceSearchFilters(
      [eur, usdHigh, usdLow],
      {},
      [],
      NOW,
      { min_price: 10, max_price: 100 }
    );
    expect(outcome.applied).toEqual([]);
    expect(outcome.unapplied).toEqual(['min_price', 'max_price']);
    expect(ids(outcome.listings)).toEqual(['f-bound-mix-a', 'f-bound-mix-b', 'f-bound-mix-c']);
    expect(outcome.dropped).toBe(0);
  });

  it('applies a bound over a single-currency window and drops the rows outside it', () => {
    const inside = makeListing('f-bound-usd-a', { price: 20 });
    const below = makeListing('f-bound-usd-b', { price: 5 });
    const above = makeListing('f-bound-usd-c', { price: 300 });
    const noPrice = makeListing('f-bound-usd-d', { price: null });
    const outcome = applyMarketplaceSearchFilters(
      [inside, below, above, noPrice],
      {},
      [],
      NOW,
      { min_price: 10, max_price: 100 }
    );
    expect(outcome.applied).toEqual(['min_price', 'max_price']);
    expect(outcome.unapplied).toEqual([]);
    expect(ids(outcome.listings)).toEqual(['f-bound-usd-a']);
    expect(outcome.dropped).toBe(3);
  });

  it('enforces a bound whatever the backend declares, and over an empty window', () => {
    const outcome = applyMarketplaceSearchFilters([], {}, [], NOW, { min_price: 10 });
    expect(outcome.applied).toEqual(['min_price']);
    expect(outcome.unapplied).toEqual([]);
    expect(outcome.listings).toEqual([]);
  });

  it('applies a bound before the sort so a price order sees only the surviving amounts', () => {
    const high = makeListing('f-bound-sort-a', { price: 300 });
    const low = makeListing('f-bound-sort-b', { price: 10 });
    const outside = makeListing('f-bound-sort-c', { price: 5 });
    const outcome = applyMarketplaceSearchFilters(
      [high, low, outside],
      { sort: 'price_asc' },
      ['sort'],
      NOW,
      { min_price: 10 }
    );
    expect(outcome.applied).toEqual(['sort', 'min_price']);
    expect(ids(outcome.listings)).toEqual(['f-bound-sort-b', 'f-bound-sort-a']);
  });

  it('orders the bound fields canonically beside the requested filter dimensions', () => {
    const outcome = applyMarketplaceSearchFilters(
      [makeListing('f-order-bounds', { condition: 'new', posted_at: daysBeforeNow(1) })],
      { sort: 'newest', delivery: 'shipping', max_age_days: 30, conditions: ['new'] },
      ['conditions', 'sort'],
      NOW,
      { min_price: 5 }
    );
    expect(outcome.applied).toEqual(['conditions', 'sort', 'min_price']);
    expect(outcome.unapplied).toEqual(['max_age_days', 'delivery']);
  });
});

describe('marketplaceSearchFiltersSchema', () => {
  it('rejects non-object filters and unknown keys inside filters', () => {
    for (const bad of [[], 'new', 5, null, { color: 'red' }]) {
      expect(marketplaceSearchFiltersSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects empty, oversized, and off-vocabulary condition lists, including unknown', () => {
    for (const bad of [
      { conditions: [] },
      { conditions: ['unknown'] },
      { conditions: ['mint'] },
      { conditions: ['new', 'used', 'refurbished', 'used_like_new', 'used_good', 'used_fair', 'new'] }
    ]) {
      expect(marketplaceSearchFiltersSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects out-of-range max_age_days and unknown delivery and sort values', () => {
    for (const bad of [
      { max_age_days: 0 },
      { max_age_days: -1 },
      { max_age_days: 1.5 },
      { max_age_days: 3651 },
      { delivery: 'local' },
      { sort: 'cheapest' }
    ]) {
      expect(marketplaceSearchFiltersSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts a minimal valid filter and the max_age_days upper boundary', () => {
    expect(marketplaceSearchFiltersSchema.safeParse({ conditions: ['new'] }).success).toBe(true);
    expect(marketplaceSearchFiltersSchema.safeParse({ max_age_days: 3650 }).success).toBe(true);
  });
});

describe('FixtureBackend.search with filters', () => {
  it('serves an old caller without a filters key an unchanged {listings, coverage} page', () => {
    const backend = new FixtureBackend();
    const baseline = backend.search(portlandSearch(), signal);
    expect(Object.keys(baseline)).toEqual(['listings', 'coverage']);
    expect(ids(baseline.listings)).toEqual(['fixture-bike-001', 'fixture-camera-003', 'fixture-lamp-004']);
    const emptyFilters = backend.search(portlandSearch({ filters: {} }), signal);
    expect(emptyFilters.listings).toEqual(baseline.listings);
    expect(emptyFilters.coverage).toEqual(baseline.coverage);
    expect(Object.keys(emptyFilters)).toEqual(['listings', 'coverage']);
  });

  it('enforces conditions on the observed window while coverage still counts the pre-filter matches', () => {
    const page = new FixtureBackend().search(portlandSearch({ filters: { conditions: ['used_good'] } }), signal);
    // camera-003 (no condition) and lamp-004 (refurbished) can never appear under used_good.
    expect(ids(page.listings)).toEqual(['fixture-bike-001']);
    // observed_cards counts the three Portland text matches as they were before the filter ran.
    expect(page.coverage).toMatchObject({ observed_cards: 3, truncated: true, completeness: 'unknown' });
  });

  it('keeps completeness unknown when a filter empties the window, never a provider-confirmed no-results', () => {
    const page = new FixtureBackend().search(portlandSearch({ filters: { conditions: ['new'] } }), signal);
    expect(page.listings).toEqual([]);
    expect(page.coverage).toMatchObject({ observed_cards: 3, truncated: true, completeness: 'unknown' });
  });

  it('enforces max_age_days against now-relative posting times', () => {
    const fresh = makeListing('f-win-fresh', { posted_at: nowMinus(1) });
    const edge = makeListing('f-win-edge', { posted_at: nowMinus(5) });
    const stale = makeListing('f-win-stale', { posted_at: nowMinus(30) });
    const undated = makeListing('f-win-undated', { posted_at: null });
    const page = new FixtureBackend([fresh, edge, stale, undated]).search(testItemSearch({ filters: { max_age_days: 7 } }), signal);
    expect(ids(page.listings)).toEqual(['f-win-fresh', 'f-win-edge']);
  });

  it('sorts before the limit slice so the cheapest of all matches survive a small limit', () => {
    const listings = [
      makeListing('f-lim-40', { price: 40 }),
      makeListing('f-lim-10', { price: 10 }),
      makeListing('f-lim-30', { price: 30 }),
      makeListing('f-lim-20', { price: 20 })
    ];
    const page = new FixtureBackend(listings).search(testItemSearch({ filters: { sort: 'price_asc' }, limit: 2 }), signal);
    expect(ids(page.listings)).toEqual(['f-lim-10', 'f-lim-20']);
    expect(page.coverage).toMatchObject({ observed_cards: 4, truncated: true });
  });

  it('keeps catalog order before the limit slice when a price sort faces mixed currencies (#337)', () => {
    const listings = [
      makeListing('f-mix-lim-a', { price: 500, currency: 'EUR' }),
      makeListing('f-mix-lim-b', { price: 10 }),
      makeListing('f-mix-lim-c', { price: 30, currency: 'GBP' })
    ];
    const page = new FixtureBackend(listings).search(testItemSearch({ filters: { sort: 'price_asc' }, limit: 2 }), signal);
    expect(ids(page.listings)).toEqual(['f-mix-lim-a', 'f-mix-lim-b']);
  });

  it('leaves listings unfiltered for delivery: the fixture observes no delivery fact and reports nothing', () => {
    const backend = new FixtureBackend([makeListing('f-deliv-a'), makeListing('f-deliv-b', { price: null })]);
    const baseline = backend.search(testItemSearch(), signal);
    const page = backend.search(testItemSearch({ filters: { delivery: 'shipping' } }), signal);
    expect(page.listings).toEqual(baseline.listings);
    expect(page.coverage).toEqual(baseline.coverage);
    expect(Object.keys(page)).toEqual(['listings', 'coverage']);
  });

  it('keeps every card of a mixed-currency fixture window: the bound is declined, not applied (#340)', () => {
    const listings = [
      makeListing('f-fix-mix-a', { price: 500, currency: 'EUR' }),
      makeListing('f-fix-mix-b', { price: 10 }),
      makeListing('f-fix-mix-c', { price: 30, currency: 'GBP' })
    ];
    const page = new FixtureBackend(listings).search(testItemSearch({ min_price: 5, max_price: 100, limit: 2 }), signal);
    // The declined bound drops no card, so the limit slice alone decides the window.
    expect(ids(page.listings)).toEqual(['f-fix-mix-a', 'f-fix-mix-b']);
    expect(page.coverage).toMatchObject({ observed_cards: 3, truncated: true });
    expect(page.priceBounds).toBe('unapplied');
  });

  it('still drops the out-of-range cards of a single-currency fixture window', () => {
    const listings = [
      makeListing('f-fix-usd-a', { price: 10 }),
      makeListing('f-fix-usd-b', { price: 30 }),
      makeListing('f-fix-usd-c', { price: 500 })
    ];
    const page = new FixtureBackend(listings).search(testItemSearch({ min_price: 5, max_price: 100 }), signal);
    expect(ids(page.listings)).toEqual(['f-fix-usd-a', 'f-fix-usd-b']);
    expect(page.coverage).toMatchObject({ observed_cards: 3, truncated: true });
    expect(page.priceBounds).toBe('applied');
  });
});
