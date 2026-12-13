import type { Listing, MarketplaceSearchFilterField, MarketplaceSearchFilters, MarketplaceSortOrder } from './domain.js';
import { MARKETPLACE_SEARCH_FILTER_FIELDS } from './domain.js';

const DAY_MS = 86_400_000;

export interface MarketplaceSearchFilterOutcome {
  listings: Listing[];
  dropped: number;
  applied: MarketplaceSearchFilterField[];
  unapplied: MarketplaceSearchFilterField[];
}

function postedAtMs(listing: Listing): number | null {
  if (listing.posted_at === null) return null;
  const parsed = Date.parse(listing.posted_at);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Hard-filter predicate: an unobserved fact never satisfies a requested filter. */
export function listingMatchesSearchFilters(listing: Listing, filters: MarketplaceSearchFilters, now: Date): boolean {
  if (filters.conditions !== undefined) {
    if (listing.condition === undefined || listing.condition === 'unknown') return false;
    if (!filters.conditions.includes(listing.condition)) return false;
  }
  if (filters.max_age_days !== undefined) {
    const posted = postedAtMs(listing);
    if (posted === null) return false;
    if (now.getTime() - posted > filters.max_age_days * DAY_MS) return false;
  }
  return true;
}

/** True when priced rows in the window carry more than one currency. Amounts in different units are
 * incomparable, so no ranking over them is an observed fact (#337). Null prices carry no amount. */
function hasMixedPriceCurrencies(listings: readonly Listing[]): boolean {
  let unit: string | undefined;
  for (const listing of listings) {
    if (listing.price === null) continue;
    // The Listing contract bounds the code's length, not its case, so compare the unit case-insensitively.
    const currency = listing.currency.toUpperCase();
    if (unit === undefined) unit = currency;
    else if (currency !== unit) return true;
  }
  return false;
}

/** Stable local sort over the observed window. Unknown ordering facts sink to the end rather than
 * borrow a rank the observation never established. A price order over a window that mixes currency
 * units is no rank at all, so the incoming order is preserved exactly (#337). */
export function sortListingsForSearchOrder(order: MarketplaceSortOrder, listings: readonly Listing[]): Listing[] {
  if (order === 'relevance') return [...listings];
  const ranked = [...listings];
  if (order === 'price_asc' || order === 'price_desc') {
    if (hasMixedPriceCurrencies(listings)) return ranked;
    const direction = order === 'price_asc' ? 1 : -1;
    ranked.sort((a, b) => {
      if (a.price === null && b.price === null) return 0;
      if (a.price === null) return 1;
      if (b.price === null) return -1;
      return direction * (a.price - b.price);
    });
    return ranked;
  }
  ranked.sort((a, b) => {
    const ta = postedAtMs(a);
    const tb = postedAtMs(b);
    if (ta === null && tb === null) return 0;
    if (ta === null) return 1;
    if (tb === null) return -1;
    return tb - ta;
  });
  return ranked;
}

function sortFactObserved(order: MarketplaceSortOrder, listings: readonly Listing[]): boolean {
  if (listings.length === 0) return false;
  if (order === 'relevance') return true;
  if (order === 'newest') return listings.some((listing) => postedAtMs(listing) !== null);
  // A price order is only an observed fact when priced rows share one currency: amounts in
  // different units are incomparable, so the window cannot rank them (#337).
  return listings.some((listing) => listing.price !== null) && !hasMixedPriceCurrencies(listings);
}

/** Enforces only the dimensions the backend can prove and reports the rest. A hard filter that a
 * backend cannot observe is reported unapplied instead of dropping the whole window for want of a
 * fact that backend never reads; sort claims `applied` only when at least one surviving row carried
 * the ordering fact, so an empty window never claims an order it did not observe. `relevance` is
 * the order-preserving baseline and carries no ordering fact of its own: it is `applied` whenever
 * the window is non-empty, and never claims the provider's own ranking. */
export function applyMarketplaceSearchFilters(
  listings: readonly Listing[],
  filters: MarketplaceSearchFilters,
  supported: readonly MarketplaceSearchFilterField[],
  now: Date
): MarketplaceSearchFilterOutcome {
  const applied: MarketplaceSearchFilterField[] = [];
  const unapplied: MarketplaceSearchFilterField[] = [];
  let kept = [...listings];
  let dropped = 0;

  const request = (field: MarketplaceSearchFilterField, enforce: () => void) => {
    if (supported.includes(field)) enforce();
    else unapplied.push(field);
  };

  if (filters.conditions !== undefined) {
    const conditions = filters.conditions;
    request('conditions', () => {
      const before = kept.length;
      kept = kept.filter((listing) => listingMatchesSearchFilters(listing, { conditions }, now));
      dropped += before - kept.length;
      applied.push('conditions');
    });
  }
  if (filters.max_age_days !== undefined) {
    const maxAgeDays = filters.max_age_days;
    request('max_age_days', () => {
      const before = kept.length;
      kept = kept.filter((listing) => listingMatchesSearchFilters(listing, { max_age_days: maxAgeDays }, now));
      dropped += before - kept.length;
      applied.push('max_age_days');
    });
  }
  if (filters.delivery !== undefined) {
    // Phase 1 has no structured delivery observation on any backend, so the dimension is always
    // reported unapplied. An enforcement path added later must observe the fact, not infer it.
    unapplied.push('delivery');
  }
  if (filters.sort !== undefined) {
    const order = filters.sort;
    request('sort', () => {
      if (sortFactObserved(order, kept)) {
        kept = sortListingsForSearchOrder(order, kept);
        applied.push('sort');
      } else {
        unapplied.push('sort');
      }
    });
  }

  const inOrder = (fields: MarketplaceSearchFilterField[]) =>
    MARKETPLACE_SEARCH_FILTER_FIELDS.filter((field) => fields.includes(field));
  return { listings: kept, dropped, applied: inOrder(applied), unapplied: inOrder(unapplied) };
}
