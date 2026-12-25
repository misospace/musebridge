import { describe, expect, it } from 'vitest';
import {
  classifyMarketplaceItem,
  classifyMarketplacePage,
  interpretMarketplaceItem,
  interpretMarketplacePage,
  normalizeListingCondition,
  parseMarketplaceCardPrice,
  parseMarketplacePage,
  parseMarketplacePrice,
  type MarketplacePageKind,
  type MarketplaceSearchOutcome,
  type ParseMarketplaceInput
} from '../src/facebook-marketplace-parse.js';
import type { ExtractedListingCard, ExtractedMarketplaceItem, ExtractedMarketplacePage } from '../src/facebook-marketplace-extract.js';
import { listingSchema } from '../src/domain.js';
import { DEFAULT_FACEBOOK_MARKETS } from '../src/facebook-marketplace-url.js';

const market = DEFAULT_FACEBOOK_MARKETS[0]!;
const cleanSignals = {
  hasLoginForm: false,
  hasCheckpoint: false,
  hasCaptcha: false,
  hasRateLimitNotice: false,
  hasNoResultsNotice: false
};

function card(overrides: Partial<ExtractedListingCard> = {}): ExtractedListingCard {
  return {
    itemHref: '/marketplace/item/1234567890/',
    hrefs: [],
    text: 'Vintage bicycle\n$450\nBrooklyn, NY · 2 mi\nGreat condition',
    ariaLabels: [],
    imageUrls: [],
    headingText: 'Vintage bicycle',
    timeDateTime: null,
    timeText: null,
    profileHref: null,
    ...overrides
  };
}

function page(cards: ExtractedListingCard[] = [card()], overrides: Partial<ExtractedMarketplacePage['signals']> = {}): ExtractedMarketplacePage {
  return { url: 'https://www.facebook.com/marketplace/nyc/search/', signals: { ...cleanSignals, ...overrides }, cards };
}

function input(cards: ExtractedListingCard[] = [card()], overrides: Partial<ParseMarketplaceInput> = {}): ParseMarketplaceInput {
  return { page: page(cards), baseUrl: 'https://www.facebook.com/', market, limit: 20, ...overrides };
}

describe('Marketplace price parsing', () => {
  it.each([
    ['$450', 'USD', 450, 'USD'],
    ['$1,200', 'USD', 1200, 'USD'],
    ['Free', 'CAD', 0, 'CAD'],
    ['free!', 'USD', 0, 'USD'],
    ['free !', 'USD', 0, 'USD'],
    ['CAD$500', 'USD', 500, 'CAD'],
    ['$12 345', 'USD', 12345, 'USD'],
    ['$12\u00a0345', 'USD', 12345, 'USD'],
    ['NOK 1 234,56', 'USD', 1234.56, 'NOK'],
    ['1 234,56 €', 'USD', 1234.56, 'EUR'],
    ['Vintage bicycle\n$450\nBrooklyn, NY\nFree local pickup available', 'USD', 450, 'USD'],
    ['This bike is free of rust.\n$300', 'USD', 300, 'USD'],
    ['Gluten-free cereal\n$5', 'USD', 5, 'USD'],
    ['FREE delivery, was $50, now $30', 'USD', 50, 'USD'],
    ['Free', 'USD', 0, 'USD'],
    ['free.', 'USD', 0, 'USD'],
    ['Free shipping today\n$200', 'USD', 200, 'USD'],
    ['$500 $400', 'USD', 500, 'USD'],
    ['€50', 'USD', 50, 'EUR'],
    ['£1,234.56', 'USD', 1234.56, 'GBP'],
    ['CA$100', 'USD', 100, 'CAD'],
    ['US$75', 'CAD', 75, 'USD'],
    ['100 USD', 'USD', 100, 'USD'],
    ['1.234,56 €', 'USD', 1234.56, 'EUR'],
    ['FREE', 'USD', 0, 'USD']
  ])('parses %s', (text, currency, price, expectedCurrency) => {
    expect(parseMarketplacePrice(text, currency)).toMatchObject({ status: 'ok', price, currency: expectedCurrency });
  });

  it.each(['$1,2,3', '-$100', '$1k', '$1e3', '$1.5k', '$1x', '$12.345', '$1.500', '1,500 €'])('marks malformed token %s', (text) => {
    expect(parseMarketplacePrice(text, 'USD').status).toBe('malformed');
  });

  it.each([
    ['$1,500', 'USD', 1500, 'USD'],
    ['1.500 €', 'USD', 1500, 'EUR'],
    ['$1,234.56', 'USD', 1234.56, 'USD']
  ])('parses locale-aware grouped amount %s', (text, marketCurrency, price, currency) => {
    expect(parseMarketplacePrice(text, marketCurrency)).toMatchObject({ status: 'ok', price, currency });
  });

  it.each(['$abc', '$', 'USD', '3 krabs', 'tikkr'])('treats non-adjacent currency prose %s as absent', (text) => {
    expect(parseMarketplacePrice(text, 'USD')).toEqual({ status: 'absent', price: null, currency: 'USD' });
  });

  it('continues past malformed price markers to find a later valid price', () => {
    expect(parseMarketplacePrice('$1,2,3\n$200', 'USD')).toEqual({ status: 'ok', price: 200, currency: 'USD', marker: '$' });
  });

  it.each(['2018', '123K miles', '3 mi', 'Free local pickup available', ''])('does not infer a price from %s', (text) => {
    expect(parseMarketplacePrice(text, 'USD')).toEqual({ status: 'absent', price: null, currency: 'USD' });
  });

  it('uses only the first marked price and resolves bare dollars from the market currency', () => {
    expect(parseMarketplacePrice('$12 was $20', 'USD').price).toBe(12);
    expect(parseMarketplacePrice('FREE delivery, was $50, now $30', 'USD').price).toBe(50);
    expect(parseMarketplacePrice('$99', 'CAD').currency).toBe('CAD');
    expect(parseMarketplacePrice('$99', 'EUR').currency).toBe('USD');
  });

  it('reports the matched price marker without changing parsed currency', () => {
    expect(parseMarketplacePrice('$99', 'CAD')).toMatchObject({ status: 'ok', price: 99, currency: 'CAD', marker: '$' });
    expect(parseMarketplacePrice('$1,2,3', 'CAD')).toMatchObject({ status: 'malformed', marker: '$' });
    expect(parseMarketplacePrice('Free', 'CAD')).not.toHaveProperty('marker');
    expect(parseMarketplacePrice('500', '')).not.toHaveProperty('marker');
  });

  it('leaves the currency empty for a markerless number without market context', () => {
    expect(parseMarketplacePrice('500', '')).toEqual({ status: 'absent', price: null, currency: '' });
  });
});

describe('Marketplace page classification', () => {
  it.each([
    [{ hasCaptcha: true, hasCheckpoint: true, hasLoginForm: true, hasRateLimitNotice: true }, 'captcha'],
    [{ hasCheckpoint: true, hasLoginForm: true }, 'checkpoint'],
    [{ hasLoginForm: true, hasRateLimitNotice: true }, 'login'],
    [{ hasRateLimitNotice: true }, 'rate_limited'],
    [{}, 'results']
  ] as const)('classifies precedence flags', (signals, expected: MarketplacePageKind) => {
    expect(classifyMarketplacePage(page([card()], signals))).toBe(expected);
  });

  it('classifies no-results and unknown pages', () => {
    expect(classifyMarketplacePage(page([], { hasNoResultsNotice: true }))).toBe('no_results');
    expect(classifyMarketplacePage(page([]))).toBe('unknown');
  });

  it('downgrades matched-but-dormant captcha evidence to unknown (#168)', () => {
    // A dormant widget beside real cards never becomes `captcha` and never a success kind either.
    expect(classifyMarketplacePage(page([card()], { hasCaptcha: true, captchaVisible: false }))).toBe('unknown');
    expect(classifyMarketplacePage(page([], { hasCaptcha: true, captchaVisible: false }))).toBe('unknown');
    expect(interpretMarketplacePage(input([card()], { page: page([card()], { hasCaptcha: true, captchaVisible: false }) })))
      .toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
    // Visible evidence, and unobserved visibility (conservative legacy), stay `captcha`.
    expect(classifyMarketplacePage(page([card()], { hasCaptcha: true, captchaVisible: true }))).toBe('captcha');
    expect(classifyMarketplacePage(page([card()], { hasCaptcha: true }))).toBe('captcha');
  });
});

describe('Marketplace result parsing', () => {
  it('keeps a kr word-internal marker from dropping an otherwise valid listing', () => {
    const result = parseMarketplacePage(input([card({
      text: 'Hand-carved tikkr ornament\nBeautifully made',
      headingText: 'Hand-carved tikkr ornament'
    })]));
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0]?.price).toBeNull();
  });

  it('falls through a noisy Sold heading to a real title line', () => {
    const listing = parseMarketplacePage(input([card({
      text: 'Handmade cabinet\n$40\nSold',
      headingText: 'Sold'
    })])).listings[0];
    expect(listing?.title).toBe('Handmade cabinet');
  });

  it('keeps year and mileage text from becoming a price', () => {
    const result = parseMarketplacePage(input([card({ text: 'Classic car 2018\n123K miles\nBrooklyn, NY' })]));
    expect(result.listings[0]?.price).toBeNull();
  });

  it('skips malformed prices and sponsored cards', () => {
    const result = parseMarketplacePage(input([
      card({ text: 'Bike\n$1,2,3', headingText: 'Bike' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Bike\n$20\nSponsored', headingText: 'Bike' })
    ]));
    expect(result.listings).toEqual([]);
    expect(result.stats.skipReasons).toMatchObject({ malformed_price: 1, sponsored: 1 });
  });

  it('skips missing item ids and missing titles', () => {
    const result = parseMarketplacePage(input([
      card({ itemHref: '/marketplace/search/' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: '$20\nNew listing', headingText: null })
    ]));
    expect(result.stats.skipReasons).toMatchObject({ missing_item_id: 1, missing_title: 1 });
  });

  it.each([
    ['SOLD', 'sold'],
    ['Pending', 'pending'],
    ['Removed', 'removed'],
    ['No longer available', 'removed']
  ] as const)('extracts badge-style state %s', (text, state) => {
    const listing = parseMarketplacePage(input([card({ text: `Coffee table\n$50\n${text}`, headingText: 'Coffee table' })])).listings[0];
    expect(listing?.state).toBe(state);
  });

  it.each([
    ['Brand new iPhone 14\n$800\nManhattan, NY\nSold separately from charger'],
    ['Drill\n$40\nQueens, NY\nRemoved from packaging, never used'],
    ['Desk\n$100\nBronx, NY\nPending pickup by another buyer']
  ])('does not infer state from prose: %s', (text) => {
    const listing = parseMarketplacePage(input([card({ text, headingText: text.split('\n')[0] ?? null })])).listings[0];
    expect(listing?.state).toBe('unknown');
  });

  it('extracts location with distance and falls back to the market label', () => {
    const withLocation = parseMarketplacePage(input([card()])).listings[0];
    const fallback = parseMarketplacePage(input([card({ text: 'Bicycle\n$450\nExcellent condition' })])).listings[0];
    expect(withLocation?.location).toBe('Brooklyn, NY');
    expect(fallback?.location).toBe(market.label);
  });

  it('accepts only an offset timestamp and leaves updated_at null', () => {
    const valid = parseMarketplacePage(input([card({ timeDateTime: '2026-01-02T03:04:05.000Z' })])).listings[0];
    const relative = parseMarketplacePage(input([card({ timeDateTime: '3 days ago', timeText: '3 days ago' })])).listings[0];
    expect(valid?.posted_at).toBe('2026-01-02T03:04:05.000Z');
    expect(valid?.updated_at).toBeNull();
    expect(relative?.posted_at).toBeNull();
  });

  it('removes title, price, location, badge, and mileage noise from the description', () => {
    const result = parseMarketplacePage(input([card({ text: 'Vintage bicycle\n$450\nBrooklyn, NY\nSOLD\n123K miles\nGreat condition', headingText: 'Vintage bicycle' })]));
    expect(result.listings[0]?.description).toBe('Great condition');
    const same = parseMarketplacePage(input([card({ text: 'Same title\n$20', headingText: 'same TITLE' })]));
    expect(same.listings[0]?.description).toBe('');
  });

  it('bounds and de-duplicates HTTP images while filtering non-HTTP values', () => {
    const imageUrls = ['https://img.example/1.jpg', 'https://img.example/1.jpg', 'data:image/png;base64,x', 'javascript:alert(1)', ...Array.from({ length: 7 }, (_, index) => `https://img.example/${index + 2}.jpg`)];
    const listing = parseMarketplacePage(input([card({ imageUrls })])).listings[0];
    expect(listing?.images).toHaveLength(6);
    expect(listing?.images).not.toContain('javascript:alert(1)');
    expect(new Set(listing?.images).size).toBe(listing?.images.length);
  });

  it('canonicalizes a profile URL without query or fragment', () => {
    const listing = parseMarketplacePage(input([card({ profileHref: '/marketplace/profile/123/?ref=search#top' })])).listings[0];
    expect(listing?.seller).toEqual({ url: 'https://www.facebook.com/marketplace/profile/123/' });
  });

  it('deduplicates by id, keeps the first listing, and preserves order', () => {
    const result = parseMarketplacePage(input([
      card({ text: 'First bike\n$20', headingText: 'First bike' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Second bike\n$30', headingText: 'Second bike' }),
      card({ text: 'Duplicate bike\n$40', headingText: 'Duplicate bike' })
    ]));
    expect(result.listings.map((listing) => listing.title)).toEqual(['First bike', 'Second bike']);
    expect(result.stats.duplicates).toBe(1);
    expect(result.stats.skipReasons.duplicate).toBe(1);
  });

  it('applies result limits and excludes null prices when a bound is set', () => {
    const cards = [
      card({ text: 'No price\n2018', headingText: 'No price' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Bike one\n$10', headingText: 'Bike one' }),
      card({ itemHref: '/marketplace/item/1234567892/', text: 'Bike two\n$20', headingText: 'Bike two' })
    ];
    expect(parseMarketplacePage(input(cards, { minPrice: 1 })).listings.map((listing) => listing.price)).toEqual([10, 20]);
    expect(parseMarketplacePage(input(cards, { limit: 1 })).listings).toHaveLength(1);
  });

  it('declines a bound over a window that mixes currencies and keeps every card (#340)', () => {
    const cards = [
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Bike one\n€50', headingText: 'Bike one' }),
      card({ itemHref: '/marketplace/item/1234567892/', text: 'Bike two\n$30', headingText: 'Bike two' })
    ];
    const result = parseMarketplacePage(input(cards, { minPrice: 40 }));
    expect(result.listings.map((listing) => listing.price)).toEqual([50, 30]);
    expect(result.priceBounds).toBe('unapplied');
    expect(result.stats.skipReasons.price_filter).toBeUndefined();
    expect(result.stats.structurallyValid).toBe(2);
    const limited = parseMarketplacePage(input(cards, { minPrice: 40, limit: 1 }));
    expect(limited.listings.map((listing) => listing.price)).toEqual([50]);
    expect(limited.priceBounds).toBe('unapplied');
  });

  it('counts every card a bound drops over a single-currency window', () => {
    const cards = [
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Bike one\n$10', headingText: 'Bike one' }),
      card({ itemHref: '/marketplace/item/1234567892/', text: 'Bike two\n$20', headingText: 'Bike two' })
    ];
    const result = parseMarketplacePage(input(cards, { minPrice: 15 }));
    expect(result.listings.map((listing) => listing.price)).toEqual([20]);
    expect(result.priceBounds).toBe('applied');
    expect(result.stats.skipReasons.price_filter).toBe(1);
  });

  it('truncates title to the schema maximum', () => {
    const result = parseMarketplacePage(input([card({ headingText: 'x'.repeat(257), text: 'Bike\n$450' })]));
    expect(result.listings[0]?.title).toHaveLength(256);
  });

  it('rejects invalid limit and price bounds', () => {
    expect(() => parseMarketplacePage(input([], { limit: 0 }))).toThrow(RangeError);
    expect(() => parseMarketplacePage(input([], { minPrice: -1 }))).toThrow(RangeError);
    expect(() => parseMarketplacePage(input([], { maxPrice: Infinity }))).toThrow(RangeError);
  });

  it('never carries condition on a search card even when the card text reads like a condition row (#276)', () => {
    const listing = parseMarketplacePage(input([card({ text: 'Vintage bicycle\n$450\nBrooklyn, NY\nCondition: Used - Good' })])).listings[0];
    expect(listing).toBeDefined();
    expect(Object.hasOwn(listing!, 'condition')).toBe(false);
  });
});

describe('Marketplace card price disambiguation (#182)', () => {
  it('counts valid price tokens without recording content', () => {
    expect(parseMarketplaceCardPrice('Desk\n$450\nBrooklyn, NY', 'USD')).toEqual({
      status: 'ok', price: 450, currency: 'USD', marker: '$', tokens: 1
    });
    expect(parseMarketplaceCardPrice('Standing desk\n$180\n$180\nQueens, NY', 'USD')).toEqual({
      status: 'ok', price: 180, currency: 'USD', marker: '$', tokens: 2
    });
    expect(parseMarketplaceCardPrice('Desk\n2018\nBrooklyn, NY', 'USD')).toEqual({
      status: 'absent', price: null, currency: 'USD', tokens: 0
    });
    expect(parseMarketplaceCardPrice('Desk\n$1,2,3', 'USD')).toEqual({
      status: 'malformed', price: null, currency: 'USD', marker: '$', tokens: 0
    });
  });

  it('reports no price when card text carries conflicting values', () => {
    expect(parseMarketplaceCardPrice('Solid oak desk\n$450\nBrooklyn, NY\nGreat condition, $25 chair included', 'USD')).toEqual({
      status: 'ambiguous', price: null, currency: 'USD', tokens: 2
    });
  });

  it('treats a free marker beside a priced marker as ambiguous', () => {
    expect(parseMarketplaceCardPrice('Desk\n$50\nFree\nBrooklyn, NY', 'USD')).toEqual({
      status: 'ambiguous', price: null, currency: 'USD', tokens: 2
    });
  });

  it('treats the same value in different currencies as ambiguous', () => {
    expect(parseMarketplaceCardPrice('Desk\nUS$200\nCA$200', 'USD')).toEqual({
      status: 'ambiguous', price: null, currency: 'USD', tokens: 2
    });
  });

  it('keeps a valid price when a malformed marker precedes it', () => {
    expect(parseMarketplaceCardPrice('Desk\n$1,2,3\n$200', 'USD')).toEqual({
      status: 'ok', price: 200, currency: 'USD', marker: '$', tokens: 1
    });
  });
});

describe('Marketplace result price ambiguity (#182)', () => {
  it('returns conflicting-price cards with a null price and counts them', () => {
    const result = parseMarketplacePage(input([card({
      text: 'Solid oak desk\n$450\nBrooklyn, NY\nGreat condition, $25 chair included',
      headingText: 'Solid oak desk'
    })]));
    expect(result.listings).toHaveLength(1);
    expect(result.listings[0]?.price).toBeNull();
    expect(result.listings[0]?.currency).toBe('USD');
    expect(result.stats.ambiguousPrices).toBe(1);
    expect(result.stats.cardPriceTokens).toEqual([2]);
  });

  it('keeps agreeing duplicate prices and leaves ambiguity counters at zero', () => {
    const result = parseMarketplacePage(input([card({
      text: 'Standing desk\n$180\n$180\nQueens, NY',
      headingText: 'Standing desk'
    })]));
    expect(result.listings[0]?.price).toBe(180);
    expect(result.stats.ambiguousPrices).toBe(0);
    expect(result.stats.cardPriceTokens).toEqual([2]);
  });

  it('records one token for an ordinary single-price card', () => {
    const result = parseMarketplacePage(input([card()]));
    expect(result.listings[0]?.price).toBe(450);
    expect(result.stats.ambiguousPrices).toBe(0);
    expect(result.stats.cardPriceTokens).toEqual([1]);
  });

  it('carries the ambiguity counters through a no-results outcome', () => {
    const noResults = interpretMarketplacePage(input([], { page: page([], { hasNoResultsNotice: true }) }));
    expect(noResults).toMatchObject({ kind: 'empty', stats: { cardsSeen: 0, ambiguousPrices: 0, cardPriceTokens: [] } });
  });

  it('leaves the fetched item price on the first-token rule', () => {
    const outcome = interpretMarketplaceItem(itemInput({ ...itemPage(), priceText: '$500 $400' }));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { price: 500 } });
  });
});

function itemPage(overrides: Partial<ExtractedMarketplaceItem> = {}): ExtractedMarketplaceItem {
  return {
    url: 'https://www.facebook.com/marketplace/item/1234567890/',
    signals: cleanSignals,
    hasUnavailableNotice: false,
    title: 'Vintage bicycle',
    priceText: '$450',
    locationText: 'Brooklyn, NY',
    descriptionText: 'Great condition',
    descriptionTruncated: false,
    descriptionToggle: null,
    conditionText: null,
    conditionObserved: false,
    stateText: '',
    bodyText: '',
    imageUrls: [],
    sellerHref: null,
    sellerName: null,
    timeDateTime: null,
    ...overrides
  };
}

function itemInput(pageValue: ExtractedMarketplaceItem = itemPage(), fallbackCurrency: string | null = 'USD') {
  return {
    page: pageValue,
    id: '1234567890',
    url: 'https://www.facebook.com/marketplace/item/1234567890/',
    ...(fallbackCurrency !== null ? { fallbackCurrency } : {})
  };
}

describe('Marketplace item parsing', () => {
  it.each([
    [{ hasLoginForm: true }, 'login', 'LOGIN_REQUIRED'],
    [{ hasCaptcha: true }, 'captcha', 'CAPTCHA_REQUIRED'],
    [{ hasCheckpoint: true }, 'checkpoint', 'SESSION_INVALID'],
    [{ hasRateLimitNotice: true }, 'rate_limited', 'RATE_LIMITED']
  ] as const)('classifies and interprets interstitial flags', (signals, kind, code) => {
    const pageValue = itemPage({ signals: { ...cleanSignals, ...signals } });
    expect(classifyMarketplaceItem(pageValue)).toBe(kind);
    expect(interpretMarketplaceItem(itemInput(pageValue))).toMatchObject({ kind: 'error', code });
  });

  it('classifies checkpoint before login when both signals are present', () => {
    const pageValue = itemPage({ signals: { ...cleanSignals, hasLoginForm: true, hasCheckpoint: true } });
    expect(classifyMarketplaceItem(pageValue)).toBe('checkpoint');
    expect(interpretMarketplaceItem(itemInput(pageValue))).toMatchObject({ kind: 'error', code: 'SESSION_INVALID' });
  });

  it('downgrades matched-but-dormant captcha evidence to unknown (#168)', () => {
    // A dormant captcha widget on a listing page is neither a challenge nor a trusted listing.
    const dormant = itemPage({ signals: { ...cleanSignals, hasCaptcha: true, captchaVisible: false } });
    expect(classifyMarketplaceItem(dormant)).toBe('unknown');
    expect(interpretMarketplaceItem(itemInput(dormant))).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
    // Visible evidence, and unobserved visibility (conservative legacy), stay `captcha`.
    expect(classifyMarketplaceItem(itemPage({ signals: { ...cleanSignals, hasCaptcha: true, captchaVisible: true } }))).toBe('captcha');
    expect(classifyMarketplaceItem(itemPage({ signals: { ...cleanSignals, hasCaptcha: true } }))).toBe('captcha');
  });

  it('classifies a title-less page with an unavailable notice as unavailable', () => {
    const pageValue = itemPage({ title: null, hasUnavailableNotice: true });
    expect(classifyMarketplaceItem(pageValue)).toBe('unavailable');
    expect(interpretMarketplaceItem(itemInput(pageValue))).toEqual({ kind: 'unavailable' });
  });

  it('returns a complete removed listing with its removed state', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ stateText: 'Vintage bicycle\n$450\nRemoved' })));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { title: 'Vintage bicycle', price: 450, location: 'Brooklyn, NY', state: 'removed' } });
  });

  it('keeps a rendered listing even when its description mentions unavailability', () => {
    // The notice regex runs over the whole page, and a description is part of the page, so the
    // title must win: a seller writing "delivery is not available" must not hide a live listing.
    const pageValue = itemPage({
      title: 'Vintage bicycle',
      hasUnavailableNotice: true,
      descriptionText: 'Pickup only, delivery is not available.'
    });
    expect(classifyMarketplaceItem(pageValue)).toBe('item');
    expect(interpretMarketplaceItem(itemInput(pageValue))).toMatchObject({
      kind: 'listing',
      listing: { state: 'active' }
    });
  });

  it('drops an off-origin seller link instead of carrying it into the listing', () => {
    const pageValue = itemPage({ sellerHref: '//attacker.example/marketplace/profile/123/', sellerName: 'Seller' });
    const outcome = interpretMarketplaceItem(itemInput(pageValue));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { seller: { name: 'Seller' } } });
    expect(JSON.stringify(outcome)).not.toContain('attacker.example');
  });

  it('fails closed on currency when the price has no marker and the location resolves to no market', () => {
    // The location is present and parseable, so this can only fail on the currency rule; asserting
    // the message keeps it from silently passing via the location check instead.
    const pageValue = itemPage({ priceText: '500', locationText: 'Unmapped Town, ZZ' });
    const outcome = interpretMarketplaceItem({ ...itemInput(pageValue), fallbackCurrency: undefined });
    expect(outcome).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
    expect(JSON.stringify(outcome)).toContain('currency');
  });

  it('requires a resolved dollar market for a bare dollar marker', () => {
    const pageValue = itemPage({ priceText: '$500' });
    // A resolved dollar market identifies the bare marker.
    expect(interpretMarketplaceItem({ ...itemInput(pageValue), fallbackCurrency: 'CAD' })).toMatchObject({
      kind: 'listing',
      listing: { price: 500, currency: 'CAD' }
    });
    // A non-dollar market, or no market at all, is not evidence for any dollar currency.
    expect(interpretMarketplaceItem({ ...itemInput(pageValue), fallbackCurrency: 'EUR' })).toMatchObject({
      kind: 'error',
      code: 'UPSTREAM_ERROR'
    });
    expect(interpretMarketplaceItem({ ...itemInput(pageValue), fallbackCurrency: undefined })).toMatchObject({
      kind: 'error',
      code: 'UPSTREAM_ERROR'
    });
  });

  it('accepts explicit currency markers with no resolved market', () => {
    const cases = [['US$500', 'USD'], ['CA$500', 'CAD'], ['C$500', 'CAD'], ['€500', 'EUR'], ['£500', 'GBP'], ['500 GBP', 'GBP']] as const;
    for (const [priceText, currency] of cases) {
      const outcome = interpretMarketplaceItem({
        ...itemInput(itemPage({ priceText })),
        fallbackCurrency: undefined
      });
      expect(outcome).toMatchObject({ kind: 'listing', listing: { price: 500, currency } });
    }
  });

  it('fails closed for an unknown layout', () => {
    const pageValue = itemPage({ title: null });
    expect(classifyMarketplaceItem(pageValue)).toBe('unknown');
    expect(interpretMarketplaceItem(itemInput(pageValue))).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it('does not emit a partial listing when location is missing', () => {
    expect(interpretMarketplaceItem(itemInput(itemPage({ locationText: null }))))
      .toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it('parses a listing, applies domain validation, and uses location currency for an absent price', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ priceText: null, imageUrls: [
      'https://images.example.invalid/one.jpg', 'https://images.example.invalid/two.jpg'
    ], sellerHref: '/marketplace/profile/123/', sellerName: 'Sample Seller' }), 'CAD'));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing).toMatchObject({
      price: null,
      currency: 'CAD',
      seller: { name: 'Sample Seller', url: 'https://www.facebook.com/marketplace/profile/123/' }
    });
    expect(listingSchema.parse(outcome.listing)).toEqual(outcome.listing);
  });

  it('fails closed when currency cannot be determined', () => {
    expect(interpretMarketplaceItem(itemInput(itemPage({ priceText: null }), null)))
      .toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR', message: 'The Facebook Marketplace item currency could not be determined.' });
  });

  it('fails closed when the fallback currency is not an upper-case 3-letter code', () => {
    expect(interpretMarketplaceItem(itemInput(itemPage({ priceText: null }), 'us')))
      .toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR', message: 'The Facebook Marketplace item currency could not be determined.' });
  });

  it('uses active only for a rendered fetch item and sold when the item region says Sold', () => {
    const active = interpretMarketplaceItem(itemInput());
    const sold = interpretMarketplaceItem(itemInput(itemPage({ stateText: 'Vintage bicycle\n$450\nSold' })));
    expect(active.kind === 'listing' ? active.listing.state : null).toBe('active');
    expect(sold.kind === 'listing' ? sold.listing.state : null).toBe('sold');
  });

  it('clips oversized descriptions to the fetch cap and keeps mid-text detail', () => {
    const imageUrls = Array.from({ length: 9 }, (_, index) => `https://images.example.invalid/${index}.jpg`);
    const defect = 'The rear brake cable is frayed and needs replacement.';
    // The defect sits at ~offset 336, inside the region the old 280-character cap always dropped.
    const descriptionText = `${'Sturdy frame. '.repeat(24)}${defect}${' Local pickup only.'.repeat(200)}`;
    expect(descriptionText.length).toBeGreaterThan(2000);
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ descriptionText, imageUrls })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toHaveLength(2000);
    expect(outcome.listing.description_coverage).toBe('truncated');
    expect(outcome.listing.description).toContain(defect);
    expect(outcome.listing.images).toHaveLength(6);
    expect(listingSchema.parse(outcome.listing)).toEqual(outcome.listing);
  });

  it('passes seller prose containing the toggle phrase through verbatim and accepts an offset time without inventing one', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'Ships fast — see more photos in person.',
      timeDateTime: '2026-09-14T10:30:00-07:00'
    })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toBe('Ships fast — see more photos in person.');
    expect(outcome.listing.description_coverage).toBe('observed_full');
    expect(outcome.listing.posted_at).toBe('2026-09-14T10:30:00-07:00');
    expect(outcome.listing.updated_at).toBeNull();
  });

  it('reports truncated coverage when a see_more toggle discloses hidden text', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'A useful item',
      descriptionToggle: 'see_more'
    })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toBe('A useful item');
    expect(outcome.listing.description_coverage).toBe('truncated');
  });

  it('reports observed_full when a see_less toggle shows the region is expanded', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'A useful item',
      descriptionToggle: 'see_less'
    })));
    expect(outcome.kind === 'listing' ? outcome.listing.description_coverage : null).toBe('observed_full');
  });

  it('reports unknown coverage when the description region was never observed', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: null
    })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toBe('');
    expect(outcome.listing.description_coverage).toBe('unknown');
  });

  it('reports observed_full for a description exactly at the cap', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'x'.repeat(2000)
    })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toHaveLength(2000);
    expect(outcome.listing.description_coverage).toBe('observed_full');
  });

  it('preserves newlines in the fetched description', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'Cooler included.\nPickup only.\nMinor scratch on the left edge.'
    })));
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description).toBe('Cooler included.\nPickup only.\nMinor scratch on the left edge.');
    expect(outcome.listing.description_coverage).toBe('observed_full');
  });

  it('reports truncated when the extractor marked a short observation as truncated', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      descriptionText: 'A useful item',
      descriptionTruncated: true
    })));
    expect(outcome.kind === 'listing' ? outcome.listing.description_coverage : null).toBe('truncated');
  });

  it('rejects invalid listing fields as a typed upstream error', () => {
    expect(interpretMarketplaceItem(itemInput(itemPage({ imageUrls: ['javascript:alert(1)'] }))))
      .toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });
});

describe('listing condition (#276)', () => {
  it.each([
    ['New', 'new'],
    ['new', 'new'],
    ['Used', 'used'],
    ['Used - Good', 'used_good'],
    ['used-good', 'used_good'],
    ['USED – FAIR', 'used_fair'],
    ['Used — Like New', 'used_like_new'],
    ['like new', 'used_like_new'],
    ['Refurbished', 'refurbished'],
    ['Certified Refurbished', 'refurbished'],
    ['Seller refurbished', 'refurbished']
  ] as const)('normalizes the recognized row label %s', (value, expected) => {
    expect(normalizeListingCondition(value)).toBe(expected);
  });

  it.each(['For parts', 'good', 'fair', 'excellent', 'as is'])('maps the unfamiliar row label %s to unknown', (value) => {
    expect(normalizeListingCondition(value)).toBe('unknown');
  });

  it.each([null, '', '   '])('treats %j as no structural observation', (value) => {
    expect(normalizeListingCondition(value)).toBeUndefined();
  });

  it('maps a recognized condition row onto the listing and keeps the full shape valid', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ conditionText: 'Used - Good' })));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { condition: 'used_good' } });
    if (outcome.kind !== 'listing') return;
    expect(listingSchema.parse(outcome.listing)).toEqual(outcome.listing);
  });

  it('omits the condition key when no condition row was observed', () => {
    const outcome = interpretMarketplaceItem(itemInput());
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(Object.hasOwn(outcome.listing, 'condition')).toBe(false);
  });

  it('maps an unfamiliar condition row value to unknown', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ conditionText: 'For parts' })));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { condition: 'unknown' } });
  });

  it('maps an observed condition row with no readable value to unknown, never absence', () => {
    const outcome = interpretMarketplaceItem(itemInput(itemPage({ conditionText: null, conditionObserved: true })));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { condition: 'unknown' } });
  });


  it('never reads a prose-shaped row value as a guessed condition', () => {
    // An unrecognized row stays 'unknown' even when its wording resembles seller usage prose.
    const outcome = interpretMarketplaceItem(itemInput(itemPage({
      conditionText: 'Heavily used, several scratches',
      descriptionText: 'Heavily used, several scratches and a cracked leg.'
    })));
    expect(outcome).toMatchObject({ kind: 'listing', listing: { condition: 'unknown' } });
  });

  it('never sets a condition on search result listings', () => {
    const listing = parseMarketplacePage(input([card()])).listings[0];
    expect(listing).toBeDefined();
    expect(listing && Object.hasOwn(listing, 'condition')).toBe(false);
  });
});

describe('Marketplace outcomes', () => {
  it('returns upstream error when result cards cannot be parsed', () => {
    const result = interpretMarketplacePage(input([card({ itemHref: '/invalid' })]));
    expect(result).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR', message: 'The Facebook Marketplace results were present but could not be parsed.' });
  });

  it('returns empty for an all-sponsored page', () => {
    const sponsored = [
      card({ text: 'Bike\n$20\nSponsored', headingText: 'Bike' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Chair\n$30\nSponsored', headingText: 'Chair' })
    ];
    expect(interpretMarketplacePage(input(sponsored))).toMatchObject({ kind: 'empty' });
  });

  it('returns upstream error when valid cards all have malformed prices', () => {
    const malformed = [
      card({ text: 'Bike\n$1,2,3', headingText: 'Bike' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Chair\n$2,3,4', headingText: 'Chair' })
    ];
    expect(interpretMarketplacePage(input(malformed))).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it('keeps a heading that reads like prose as a deliberate title ambiguity', () => {
    const result = parseMarketplacePage(input([card({ headingText: 'Sold as-is', text: 'Sold as-is\n$20' })]));
    expect(result.listings[0]?.title).toBe('Sold as-is');
  });

  it('returns empty when all listings are excluded by price filters', () => {
    const result = interpretMarketplacePage(input([
      card({ text: 'Bike\n$20', headingText: 'Bike' }),
      card({ itemHref: '/marketplace/item/1234567891/', text: 'Chair\n$30', headingText: 'Chair' })
    ], { minPrice: 40 }));
    expect(result).toMatchObject({ kind: 'empty' });
  });

  it('returns empty for no results and does not treat unknown as empty success', () => {
    expect(interpretMarketplacePage(input([], { page: page([], { hasNoResultsNotice: true }) }))).toMatchObject({ kind: 'empty' });
    expect(interpretMarketplacePage(input([], { page: page([]) }))).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it.each([
    [{ hasLoginForm: true }, 'LOGIN_REQUIRED'],
    [{ hasCheckpoint: true }, 'SESSION_INVALID'],
    [{ hasCaptcha: true }, 'CAPTCHA_REQUIRED'],
    [{ hasRateLimitNotice: true }, 'RATE_LIMITED']
  ] as const)('maps interstitial signals', (signals, code) => {
    expect(interpretMarketplacePage(input([card()], { page: page([card()], signals) })).kind).toBe('error');
    expect(interpretMarketplacePage(input([card()], { page: page([card()], signals) })).kind === 'error'
      ? (interpretMarketplacePage(input([card()], { page: page([card()], signals) })) as { code: string }).code
      : null).toBe(code);
  });
});

// Search-window coverage (#277). These drive the pure interpreter, so the exact coverage semantics —
// truncation sources, provider-confirmation, and the no-fabricated-cursor rule — are proven headless,
// independent of whether a real browser is available.
describe('Marketplace search-window coverage (#277)', () => {
  const validCard = (id: string, priceLine = '$450'): ExtractedListingCard => card({
    itemHref: `/marketplace/item/${id}/`,
    headingText: `Item ${id}`,
    text: `Item ${id}\n${priceLine}\nBrooklyn, NY · 2 mi\nGreat condition`
  });
  const coverageOf = (result: MarketplaceSearchOutcome) => {
    if (result.kind === 'error') throw new Error('expected a coverage-carrying outcome');
    return result.coverage;
  };

  it('confirms provider exhaustion only for a recognized no-results page', () => {
    const empty = interpretMarketplacePage(input([], { page: page([], { hasNoResultsNotice: true }) }));
    expect(empty.kind).toBe('empty');
    expect(coverageOf(empty)).toEqual({ scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' });
  });

  it('keeps an unrecognized page a typed failure with no coverage', () => {
    expect(interpretMarketplacePage(input([], { page: page([]) }))).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it('does not claim completeness merely because fewer than the limit were returned', () => {
    const cards = [validCard('1234567891'), validCard('1234567892'), validCard('1234567893')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 20 }));
    expect(result.kind).toBe('listings');
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: false, completeness: 'unknown' });
  });

  it('reports truncation when a scan cap dropped observed listing cards', () => {
    const cards = [validCard('1234567891'), validCard('1234567892'), validCard('1234567893')];
    const result = interpretMarketplacePage(input(cards, { page: { ...page(cards), observedCardRoots: 5 }, limit: 20 }));
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 5, truncated: true, completeness: 'unknown' });
  });

  it('reports truncation when the output limit dropped valid rows', () => {
    const cards = [validCard('1234567891'), validCard('1234567892'), validCard('1234567893')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 1 }));
    expect(result.kind).toBe('listings');
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: true, completeness: 'unknown' });
  });

  it('reports truncation when deduplication dropped a valid duplicate', () => {
    const cards = [validCard('1234567891'), validCard('1234567891'), validCard('1234567892')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 20 }));
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: true, completeness: 'unknown' });
  });

  it('reports truncation when a price filter dropped a structurally valid row', () => {
    const cards = [validCard('1234567891', '$20'), validCard('1234567892', '$500')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 20, minPrice: 100 }));
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 2, truncated: true, completeness: 'unknown' });
  });

  it('reports a truncated empty window when every valid card is filtered out', () => {
    const cards = [validCard('1234567891', '$20'), validCard('1234567892', '$30')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 20, minPrice: 100 }));
    expect(result.kind).toBe('empty');
    expect(coverageOf(result)).toEqual({ scope: 'observed_window', observed_cards: 2, truncated: true, completeness: 'unknown' });
  });

  it('never fabricates a continuation cursor in the coverage object', () => {
    const cards = [validCard('1234567891')];
    const result = interpretMarketplacePage(input(cards, { page: page(cards), limit: 20 }));
    expect(coverageOf(result)).not.toHaveProperty('next_cursor');
    expect(Object.keys(coverageOf(result)).sort()).toEqual(['completeness', 'observed_cards', 'scope', 'truncated']);
  });
});
