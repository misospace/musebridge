import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { MARKETPLACE_ITEM_PATH } from '../src/facebook-marketplace-url.js';
import { extractMarketplaceItem, extractMarketplacePage, MARKETPLACE_EXTRACT_LIMITS, MARKETPLACE_ITEM_EXTRACT_LIMITS } from '../src/facebook-marketplace-extract.js';
import { classifyMarketplaceItem, classifyMarketplacePage, interpretMarketplaceItem, interpretMarketplacePage, normalizeListingCondition, parseMarketplacePage, parseMarketplacePrice } from '../src/facebook-marketplace-parse.js';
import { MAX_LISTING_DESCRIPTION_LENGTH } from '../src/domain.js';
import { browserAvailable } from './helpers/browser-availability.js';

const fixtureCases = [
  { file: 'results-normal.html', kind: 'results', outcome: 'listings', count: 3 },
  { file: 'results-multi-currency.html', kind: 'results', outcome: 'listings', count: 6 },
  { file: 'results-vehicle.html', kind: 'results', outcome: 'listings', count: 1 },
  { file: 'results-sponsored.html', kind: 'results', outcome: 'listings', count: 2 },
  { file: 'results-missing-price.html', kind: 'results', outcome: 'listings', count: 2 },
  { file: 'results-sold-pending.html', kind: 'results', outcome: 'listings', count: 4 },
  { file: 'results-duplicate.html', kind: 'results', outcome: 'listings', count: 2 },
  { file: 'results-malformed.html', kind: 'results', outcome: 'listings', count: 2 },
  { file: 'results-all-malformed.html', kind: 'results', outcome: 'UPSTREAM_ERROR' },
  { file: 'no-results.html', kind: 'no_results', outcome: 'empty' },
  { file: 'layout-changed.html', kind: 'unknown', outcome: 'UPSTREAM_ERROR' },
    { file: 'login.html', kind: 'login', outcome: 'LOGIN_REQUIRED' },
    { file: 'checkpoint.html', kind: 'checkpoint', outcome: 'SESSION_INVALID' },
    { file: 'captcha.html', kind: 'captcha', outcome: 'CAPTCHA_REQUIRED' },
    { file: 'captcha-phrase-visible.html', kind: 'captcha', outcome: 'CAPTCHA_REQUIRED' },
    { file: 'captcha-phrase-split.html', kind: 'captcha', outcome: 'CAPTCHA_REQUIRED' },
    { file: 'captcha-dormant.html', kind: 'unknown', outcome: 'UPSTREAM_ERROR' },
    { file: 'captcha-phrase-split-dormant.html', kind: 'unknown', outcome: 'UPSTREAM_ERROR' },
    { file: 'captcha-phrase-joined.html', kind: 'unknown', outcome: 'UPSTREAM_ERROR' },
    { file: 'captcha-feed-text.html', kind: 'unknown', outcome: 'UPSTREAM_ERROR' },
    { file: 'rate-limited.html', kind: 'rate_limited', outcome: 'RATE_LIMITED' }
] as const;

let browser: Browser;
let page: Page;
let requestsAllowedToReachNetwork: string[];
let blockedRequests: string[];

describe.skipIf(!browserAvailable)('Facebook Marketplace page extraction', () => {
  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
    requestsAllowedToReachNetwork = [];
    blockedRequests = [];
    await page.route('**/*', async (route) => {
      blockedRequests.push(route.request().url());
      // Every browser request is stopped before it can reach the network. Fixture image URLs are intentionally invalid.
      await route.abort();
    });
    page.on('requestfinished', (request) => requestsAllowedToReachNetwork.push(request.url()));
  });

  afterAll(async () => {
    await browser?.close();
  });
  it.each(fixtureCases)('extracts $file and classifies its outcome', async (testCase) => {
    const html = readFileSync(new URL(`./fixtures/facebook-marketplace/${testCase.file}`, import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplacePage, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_EXTRACT_LIMITS
    });

    expect(extracted.signals).toEqual({
      hasLoginForm: testCase.file === 'login.html',
      hasCheckpoint: testCase.file === 'checkpoint.html',
      // #168: dormant markup and feed text still match the raw captcha signal, but only visible
      // structural markup or a visible challenge phrase marks the evidence visible. A phrase
      // split across inline elements is visible when every part it covers is rendered.
      hasCaptcha: testCase.file.startsWith('captcha'),
      captchaVisible: testCase.file === 'captcha.html'
        || testCase.file === 'captcha-phrase-visible.html'
        || testCase.file === 'captcha-phrase-split.html',
      hasRateLimitNotice: testCase.file === 'rate-limited.html',
      hasNoResultsNotice: testCase.file === 'no-results.html'
    });
    expect(classifyMarketplacePage(extracted)).toBe(testCase.kind);

    const outcome = interpretMarketplacePage({
      page: extracted,
      baseUrl: 'https://www.facebook.com',
      market: { slug: 'nyc', label: 'New York, NY', currency: 'USD' },
      limit: 20
    });
    if (testCase.outcome === 'listings') {
      expect(outcome.kind).toBe('listings');
      if (outcome.kind !== 'listings') return;
      expect(outcome.listings).toHaveLength(testCase.count);
    } else if (testCase.outcome === 'empty') {
      expect(outcome).toMatchObject({ kind: 'empty' });
    } else {
      expect(outcome).toMatchObject({ kind: 'error', code: testCase.outcome });
    }

    if (testCase.file === 'results-all-malformed.html') {
      const parsed = parseMarketplacePage({
        page: extracted,
        baseUrl: 'https://www.facebook.com/',
        market: { slug: 'nyc', label: 'New York, NY', currency: 'USD' },
        limit: 20
      });
      expect(parsed.stats.skipReasons).toMatchObject({ malformed_price: 2, missing_title: 1 });
    }
    if (testCase.file === 'results-normal.html') {
      expect(extracted.cards.map((card) => card.itemHref)).toHaveLength(3);
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ id }) => id) : []).toEqual([
        '100000000000001', '100000000000002', '100000000000003'
      ]);
      if (outcome.kind === 'listings') {
        expect(outcome.listings.every(({ posted_at, updated_at }) => posted_at === null && updated_at === null)).toBe(true);
      }
    }
    if (testCase.file === 'results-multi-currency.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ currency }) => currency) : [])
        .toEqual(['USD', 'EUR', 'GBP', 'CAD', 'USD', 'USD']);
    }
    if (testCase.file === 'results-vehicle.html') {
      expect(outcome.kind === 'listings' ? outcome.listings[0] : undefined)
        .toMatchObject({ title: '2014 Honda Civic LX', price: 8500 });
      expect(parseMarketplacePrice(extracted.cards[0]?.text ?? '', 'USD'))
        .toEqual({ status: 'ok', price: 8500, currency: 'USD', marker: '$' });
      expect(parseMarketplacePrice('2018\n123K miles', 'USD'))
        .toEqual({ status: 'absent', price: null, currency: 'USD' });
    }
    if (testCase.file === 'results-sponsored.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ title }) => title) : [])
        .not.toContain('Sponsored');
    }
    if (testCase.file === 'results-missing-price.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ price }) => price) : []).toEqual([175, null]);
      expect(outcome.kind === 'listings' ? outcome.listings[1]?.price : undefined).toBeNull();
    }
    if (testCase.file === 'results-sold-pending.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ state }) => state) : [])
        .toEqual(['sold', 'pending', 'removed', 'unknown']);
      expect(outcome.kind === 'listings' ? outcome.listings.some(({ state }) => state === 'active') : false).toBe(false);
    }
    if (testCase.file === 'results-duplicate.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ id }) => id) : [])
        .toEqual(['100000000000020', '100000000000021']);
    }
    if (testCase.file === 'results-malformed.html') {
      expect(outcome.kind === 'listings' ? outcome.listings.map(({ id }) => id) : [])
        .toEqual(['100000000000022', '100000000000023']);
    }
  });

  it('ignores script, style and hidden copy when classifying an unknown page', async () => {
    await page.setContent(`<main>Loading</main><script type="application/json">{"copy":"No listings found; security check; captcha; try again later"}</script><style>/* no listings */</style><div hidden>No results</div><div style="display:none">No listings</div><div style="visibility:hidden">No items found</div>`);
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(classifyMarketplacePage(extracted)).toBe('unknown');
    expect(extracted.signals).toEqual({hasLoginForm: false, hasCheckpoint: false, hasCaptcha: false, captchaVisible: false, hasRateLimitNotice: false, hasNoResultsNotice: false});
  });

  it('keeps visible auth copy when a child overrides a hidden ancestor', async () => {
    await page.setContent('<main><div style="visibility:hidden"><p style="visibility:visible">Security check: confirm your identity</p></div><p>No listings found</p></main>');
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(extracted.signals).toMatchObject({hasCheckpoint: true, hasNoResultsNotice: true});
    expect(classifyMarketplacePage(extracted)).toBe('checkpoint');
  });

  it('preserves a visible empty notice after a large script payload', async () => {
    await page.setContent('<script type="application/json">' + 'x'.repeat(25_000) + '</script><main>No listings found within 500 kilometers.</main>');
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(classifyMarketplacePage(extracted)).toBe('no_results');
    expect(extracted.diagnostics).toMatchObject({pageTextTruncated: false, visibleMainHasNoResults: true});
  });

  it('recognizes the exact Calgary empty notice with structural diagnostics', async () => {
    await page.setContent(readFileSync(new URL('./fixtures/facebook-marketplace/no-listings-calgary.html', import.meta.url), 'utf8'));
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(classifyMarketplacePage(extracted)).toBe('no_results');
    expect(extracted.diagnostics).toMatchObject({ itemAnchorCount: 0, visibleMainHasNoResults: true, visibleBodyHasNoResults: true, radius500Matched: true, englishLocale: true, pageTextTruncated: false });
    expect(interpretMarketplacePage({ page: extracted, baseUrl: 'https://www.facebook.com', market: {slug: 'calgary', label: 'Calgary, AB', currency: 'CAD'}, limit: 5 }).kind).toBe('empty');
  });

  it('preserves nested heading-free cards, adjacent boundaries and duplicate links', async () => {
    await page.setContent(readFileSync(new URL('./fixtures/facebook-marketplace/browse-nested.html', import.meta.url), 'utf8'));
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(extracted.diagnostics?.itemAnchorCount).toBe(4);
    expect(extracted.cards).toHaveLength(2);
    expect(extracted.cards.every(card => card.headingText === null)).toBe(true);
    expect(extracted.cards[0]?.text).not.toContain('Synthetic monitor');
    expect(extracted.cards[1]?.text).not.toContain('Synthetic desktop');
    const outcome = interpretMarketplacePage({ page: extracted, baseUrl: 'https://www.facebook.com', market: {slug: 'calgary', label: 'Calgary, AB', currency: 'CAD'}, limit: 5 });
    expect(outcome.kind === 'listings' ? outcome.listings.map(({title, price}) => ({title, price})) : outcome).toEqual([
      {title: 'Synthetic desktop', price: 125}, {title: 'Synthetic monitor', price: 80}
    ]);
  });

  it.each([
    ['login', 'login'],
    ['captcha', 'unknown'],
    ['checkpoint', 'checkpoint'],
  ] as const)('never treats an empty notice beside %s as empty success', async (marker, expected) => {
    const markers = { login: '<input type="password">', captcha: '<div id="captcha"></div>', checkpoint: '<form action="/checkpoint/"></form>' };
    await page.setContent('<main><p>No listings found within 500 kilometers.</p>' + markers[marker] + '</main>');
    const extracted = await page.evaluate(extractMarketplacePage, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_EXTRACT_LIMITS });
    expect(classifyMarketplacePage(extracted)).toBe(expected);
  });

  it('keeps card trigger text out of page-level interstitial signals', async () => {
    await page.setContent(`<!doctype html><html><body><main><div class="grid"><div class="card"><a href="/marketplace/item/123456789012345/"><h3>Bypass captcha service</h3></a><div>$25</div><div>Try again later - no results</div><div>Verify you are a human; I'm not a robot</div><div>Security check, confirm your identity</div></div><div class="card"><a href="/marketplace/item/123456789012346/"><h3>Ordinary listing</h3></a><div>$30</div></div></div></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplacePage, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_EXTRACT_LIMITS
    });
    expect(extracted.cards).toHaveLength(2);
    expect(extracted.signals).toMatchObject({ hasCheckpoint: false, hasCaptcha: false, hasRateLimitNotice: false, hasNoResultsNotice: false });
    expect(classifyMarketplacePage(extracted)).toBe('results');
    const outcome = interpretMarketplacePage({
      page: extracted,
      baseUrl: 'https://www.facebook.com/',
      market: { slug: 'nyc', label: 'New York, NY', currency: 'USD' },
      limit: 5
    });
    expect(outcome.kind).toBe('listings');
  });

  it.each([
    ['captcha', 'Verify you are a human'],
    ['rate limit', 'Please try again later']
  ])('ignores %s text in cards beyond maxCards', async (_signal, phrase) => {
    const cards = Array.from({ length: 4 }, (_, index) => `<div class="card"><a href="/marketplace/item/12345678901234${index}/"><h3>Ordinary item ${index}</h3></a><div>$25</div></div>`);
    cards[3] = `<div class="card"><a href="/marketplace/item/123456789012343/"><h3>${phrase}</h3></a><div>$25</div></div>`;
    await page.setContent(`<!doctype html><html><body><main><div class="grid">${cards.join('')}</div></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplacePage, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: { ...MARKETPLACE_EXTRACT_LIMITS, maxCards: 3 }
    });
    expect(extracted.cards).toHaveLength(3);
    expect(extracted.signals.hasCaptcha).toBe(false);
    expect(extracted.signals.hasRateLimitNotice).toBe(false);
    expect(classifyMarketplacePage(extracted)).toBe('results');
    expect(interpretMarketplacePage({
      page: extracted,
      baseUrl: 'https://www.facebook.com/',
      market: { slug: 'nyc', label: 'New York, NY', currency: 'USD' },
      limit: 5
    }).kind).toBe('listings');
  });

  it('keeps a rate-limit banner visible beside cards inside the shared grid', async () => {
    await page.setContent(`<!doctype html><html><body><main><div class="grid"><p>You are temporarily blocked. Please try again later.</p><div class="card"><a href="/marketplace/item/123456789012345/">Listing</a><h3>Everyday chair</h3><div>$25</div></div><div class="card"><a href="/marketplace/item/123456789012346/">Listing</a><h3>Wooden table</h3><div>$40</div></div></div></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplacePage, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_EXTRACT_LIMITS
    });
    expect(extracted.cards).toHaveLength(2);
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplacePage(extracted)).toBe('rate_limited');
  });

  it('keeps a real rate-limit banner visible when the page has one item link', async () => {
    await page.setContent(`<!doctype html><html><body><main><p class="banner">You are temporarily blocked. Please try again later.</p><aside><a href="/marketplace/item/123456789012345/">Sidebar link</a></aside></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplacePage, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_EXTRACT_LIMITS
    });
    expect(extracted.cards).toHaveLength(1);
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplacePage(extracted)).toBe('rate_limited');
  });

  it.each([
    ['item-normal.html', { title: 'Vintage oak writing desk', priceText: 'US$180', locationText: 'Portland, OR', descriptionText: 'Solid wood desk with a smooth finish. Pickup near the park.', descriptionTruncated: false, descriptionToggle: null, conditionText: 'Used - Good', conditionObserved: true, sellerName: 'Sample Seller', timeDateTime: '2026-09-14T10:30:00-07:00' }],
    // #276: the condition row's value is extracted verbatim; unrecognized labels stay raw for the mapper.
    ['item-condition-new.html', { title: 'Sealed synthetic wireless earbuds', conditionText: 'New' }],
    ['item-condition-like-new.html', { title: 'Synthetic ceramic dinner set', conditionText: 'Used – like new' }],
    ['item-condition-refurbished.html', { title: 'Refurbished synthetic vacuum cleaner', conditionText: 'Refurbished' }],
    ['item-condition-for-parts.html', { title: 'Broken synthetic record player', conditionText: 'For parts' }],
    ['item-condition-missing.html', { title: 'Synthetic wool throw blanket', conditionText: null, conditionObserved: false, descriptionText: null }],
    ['item-condition-conflicting.html', { title: 'Synthetic pine side table', conditionText: 'New', conditionObserved: true, descriptionText: 'Heavily used, several scratches and a cracked leg.' }],
    // #276 review: a value-less Condition label yields no condition text (the mapper reports 'unknown'
    // from the observation); text outside the row never becomes the value, so the description keeps its own slot.
    ['item-condition-label-no-value.html', { title: 'Synthetic brass desk lamp', conditionText: null, conditionObserved: true, descriptionText: 'Brass desk lamp with a fabric shade. Pickup near the park.' }],
    // #276 review: a value hidden beside a visible label was never rendered, so the row has no readable value.
    ['item-condition-value-hidden.html', { title: 'Synthetic brass desk lamp', conditionText: null, conditionObserved: true, descriptionText: 'Brass desk lamp with a fabric shade. Pickup near the park.' }],
    ['item-sold.html', { title: 'Vintage oak writing desk' }],
    ['item-unavailable.html', { hasUnavailableNotice: true, title: null }],
    ['item-login.html', { signals: { hasLoginForm: true } }],
    ['item-unknown-layout.html', { title: 'Unrecognised listing structure', locationText: null }],
    ['item-flex.html', { title: 'Flexible layout side table', descriptionText: 'Handmade side table with a sealed walnut top.', descriptionTruncated: false, descriptionToggle: null, locationText: 'Austin, TX' }],
    ['item-missing-price.html', { title: 'Unpriced handmade stool' }],
    // #168: dormant captcha markup matches the raw signal but is not a visible challenge.
    ['item-captcha-dormant.html', { title: null, signals: { hasCaptcha: true, captchaVisible: false } }]
  ] as const)('extracts item fields from %s', async (file, expected) => {
    const html = readFileSync(new URL(`./fixtures/facebook-marketplace/${file}`, import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted).toMatchObject(expected);
    if (file === 'item-normal.html') {
      expect(extracted.imageUrls).toHaveLength(2);
      expect(extracted.sellerHref).toBe('/marketplace/profile/100000000000901/');
    }
    if (file === 'item-sold.html') expect(extracted.stateText).toContain('Sold');
    if (file === 'item-missing-price.html') expect(extracted.priceText).toBeNull();
    if (file === 'item-flex.html') expect(extracted.sellerName).toBe('Another Sample Seller');
  });

  it.each([
    { file: 'item-description-long.html', expected: { descriptionTruncated: true, descriptionToggle: null }, coverage: 'truncated', defect: 'The rear brake cable is frayed and needs replacement.' },
    { file: 'item-description-exact-cap.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    { file: 'item-description-collapsed.html', expected: { descriptionTruncated: false, descriptionToggle: 'see_more' }, coverage: 'truncated' },
    { file: 'item-description-see-less.html', expected: { descriptionTruncated: false, descriptionToggle: 'see_less' }, coverage: 'observed_full' },
    { file: 'item-description-prose-see-more.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    { file: 'item-description-multiline.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    { file: 'item-description-blocks.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    { file: 'item-description-hidden-toggle.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    // Dormant markup renders no text: only the visible sentence is returned, with no overflow.
    { file: 'item-description-hidden-text.html', expected: { descriptionTruncated: false, descriptionToggle: null, descriptionText: 'Solid oak chair with a brass drawer pull.' }, coverage: 'observed_full' },
    // An element with opacity:0 is not visibly rendered, so its text never enters the description.
    { file: 'item-description-opacity-hidden-text.html', expected: { descriptionTruncated: false, descriptionToggle: null, descriptionText: 'Solid oak chair with a brass drawer pull.' }, coverage: 'observed_full' },
    { file: 'item-description-toggle-discarded-candidate.html', expected: { descriptionTruncated: false, descriptionToggle: null, descriptionText: 'Solid oak chair with a tapered leg. Pickup only.' }, coverage: 'observed_full' },
    { file: 'item-description-nested-toggle.html', expected: { descriptionTruncated: false, descriptionToggle: 'see_more', descriptionText: 'Solid oak chair with a carved back rail.' }, coverage: 'truncated' },
    // The toggle label is split across two elements, so only the whole element text names it.
    { file: 'item-description-nested-toggle-split-label.html', expected: { descriptionTruncated: false, descriptionToggle: 'see_more', descriptionText: 'Seller prefix' }, coverage: 'truncated' },
    { file: 'item-description-nested-toggle-blocks.html', expected: { descriptionTruncated: false, descriptionToggle: 'see_more' }, coverage: 'truncated' },
    { file: 'item-description-nested-hidden-toggle.html', expected: { descriptionTruncated: false, descriptionToggle: null }, coverage: 'observed_full' },
    { file: 'item-description-absent.html', expected: { descriptionText: null, descriptionTruncated: false, descriptionToggle: null }, coverage: 'unknown' }
  ] as const)('extracts the bounded description from $file with honest coverage', async (testCase) => {
    const html = readFileSync(new URL(`./fixtures/facebook-marketplace/${testCase.file}`, import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted).toMatchObject(testCase.expected);
    const outcome = interpretMarketplaceItem({
      page: extracted,
      id: '100000000000001',
      url: 'https://www.facebook.com/marketplace/item/100000000000001/',
      fallbackCurrency: 'USD'
    });
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description_coverage).toBe(testCase.coverage);
    if (testCase.file === 'item-description-long.html') {
      expect(extracted.descriptionText).toHaveLength(2000);
      expect(outcome.listing.description).toHaveLength(2000);
      expect(outcome.listing.description).toContain(testCase.defect);
    }
    if (testCase.file === 'item-description-exact-cap.html') {
      expect(extracted.descriptionText).toHaveLength(2000);
    }
    if (testCase.file === 'item-description-collapsed.html') {
      expect(extracted.descriptionText).not.toContain('See more');
    }
    if (testCase.file === 'item-description-prose-see-more.html') {
      expect(outcome.listing.description).toContain('Ships fast \u2014 see more photos in person. Original receipt included.');
    }
    if (testCase.file === 'item-description-multiline.html') {
      expect(extracted.descriptionText).toContain('\n');
      expect(outcome.listing.description).toContain('\n');
    }
    if (testCase.file === 'item-description-blocks.html') {
      // Block children keep their line boundaries; inline spans inside one block keep flowing.
      expect(extracted.descriptionText).toBe('Cooler included.\nPickup only, no shipping.\nMeasurements: 120 × 60 cm');
    }
    if (testCase.file === 'item-description-hidden-toggle.html') {
      // An unrendered toggle is not a provider affordance, and dormant text is never rendered, so it stays out of the description.
      expect(extracted.descriptionText).not.toContain('See more');
    }
    if (testCase.file === 'item-description-nested-toggle.html') {
      // A rendered collapse affordance nested below the immediate children still hides text:
      // coverage must be truncated and only the toggle's own label is dropped from the text.
      expect(outcome.listing.description).not.toContain('See more');
    }
    if (testCase.file === 'item-description-nested-toggle-split-label.html') {
      // The label is split across two elements, so the affordance is still attributed to the
      // description it sits in and only its own label is dropped.
      expect(outcome.listing.description).not.toContain('See');
      expect(outcome.listing.description).toBe('Seller prefix');
    }
    if (testCase.file === 'item-description-nested-toggle-blocks.html') {
      // The subtree rebuilt around a nested toggle keeps its block line boundaries.
      expect(extracted.descriptionText).toBe('Cooler included.\nPickup only, no shipping.');
    }
    if (testCase.file === 'item-description-nested-hidden-toggle.html') {
      expect(extracted.descriptionText).not.toContain('See more');
    }
    if (testCase.file === 'item-description-absent.html') {
      expect(outcome.listing.description).toBe('');
    }
  });

  it('never reads recognized-label prose below a value-less Condition label as the condition value (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><ul><li><span>Condition</span></li><li>New</li></ul></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    // The "New" li sits outside the label's row, so it stays out of the condition slot even though
    // the wording is a recognized label; only the row's own text can normalize to a condition.
    expect(extracted.conditionText).toBeNull();
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.descriptionText).toBe('New');
  });

  it.each([
    ['a div row', '<li><div>Condition</div><div>Used - Good</div></li>'],
    ['a definition list', '<dt>Condition</dt><dd>Refurbished</dd>'],
    ['a span inside a wrapper div', '<li><div><span>Condition</span><span>Used - Good</span></div></li>']
  ])('detects a Condition label rendered as %s, not only as a bare span (#276)', async (_label, row) => {
    await page.setContent(`<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><ul>${row}</ul></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).not.toBeNull();
    expect(normalizeListingCondition(extracted.conditionText)).not.toBe('unknown');
  });

  it('keeps the description fallback near the condition row instead of reaching a distant block (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><section><h1>Synthetic listing</h1><div>US$5</div><div><div><div><ul><li><span>Condition</span></li></ul></div></div></div><p>Unrelated page block</p></section></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).toBeNull();
    expect(extracted.descriptionText).toBeNull();
  });

  it('ignores a Condition label outside the item main region so absence stays truthful (#276)', async () => {
    await page.setContent('<!doctype html><html><body><aside><span>Condition</span></aside><main><h1>Synthetic listing</h1><div>US$5</div><p>Synthetic description prose.</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(false);
    expect(extracted.conditionText).toBeNull();
  });

  it('ignores a hidden Condition label inside main so absence stays truthful (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><p>Synthetic description prose.</p><div style="display:none"><span>Condition</span><span>New</span></div></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(false);
    expect(extracted.conditionText).toBeNull();
  });

  it('takes the visible Condition row when a hidden matching option comes first in document order (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><div style="display:none"><span>Condition</span><span>New</span></div><ul><li><span>Condition</span><span>Used - Good</span></li></ul></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).toBe('Used - Good');
  });

  it('reports no condition value when only hidden markup sits beside a visible Condition label (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><ul><li><span>Condition</span><span style="display:none">New</span></li></ul></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    // textContent would still read the hidden "New", but it was never rendered, so the row has no value.
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).toBeNull();
  });

  it('takes the visible condition value when a hidden sibling comes first in the row (#276)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Synthetic listing</h1><div>US$5</div><ul><li><span>Condition</span><span style="display:none">New</span><span>Used - Good</span></li></ul></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).toBe('Used - Good');
  });

  it('still detects a Condition label when the page renders no main element (#276)', async () => {
    await page.setContent('<!doctype html><html><body><h1>Synthetic listing</h1><div>US$5</div><ul><li><span>Condition</span><span>Used - Good</span></li></ul></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.conditionObserved).toBe(true);
    expect(extracted.conditionText).toBe('Used - Good');
  });

  it('reads an oversized description through a bounded DOM budget instead of materializing it whole (#284)', async () => {
    const oversized = 'Solid oak construction with original hardware. '.repeat(4000);
    await page.setContent(`<!doctype html><html><body><main><section><h1>Vintage oak writing desk</h1><div>US$180</div><ul><li><span>Condition</span><span>Good</span></li><li><div>${oversized}</div></li></ul><div><span>Location is approximate</span> · Portland, OR</div></section></main></body></html>`, { waitUntil: 'domcontentloaded' });
    // Count every character the extractor reads out of the description region, through whatever
    // accessor it uses, so a whole-text read of the provider description fails this bound.
    await page.evaluate(() => {
      const counter = { characters: 0 };
      (globalThis as { descriptionRead?: { characters: number } }).descriptionRead = counter;
      const region = document.querySelector('ul > li:nth-of-type(2)');
      const inside = (node: unknown): boolean => region !== null && node instanceof Node && region.contains(node);
      const track = (prototype: object, property: string): void => {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
        if (!descriptor?.get) return;
        Object.defineProperty(prototype, property, {
          configurable: true,
          get(this: unknown) {
            const value = descriptor.get!.call(this) as unknown;
            if (typeof value === 'string' && inside(this)) counter.characters += value.length;
            return value;
          }
        });
      };
      track(Node.prototype, 'textContent');
      track(HTMLElement.prototype, 'innerText');
      const substringData = CharacterData.prototype.substringData;
      CharacterData.prototype.substringData = function (offset: number, count: number) {
        if (inside(this)) counter.characters += count;
        return substringData.call(this, offset, count);
      };
    });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    const read = await page.evaluate(() => (globalThis as { descriptionRead?: { characters: number } }).descriptionRead?.characters ?? 0);
    expect(extracted.descriptionText).toHaveLength(MAX_LISTING_DESCRIPTION_LENGTH);
    expect(extracted.descriptionTruncated).toBe(true);
    // The region is read within the page-text budget and a few description caps; reading the
    // provider description whole would blow this bound.
    expect(read).toBeLessThan(20000 + 4 * MAX_LISTING_DESCRIPTION_LENGTH);
  });

  it('reports a budget-exhausted tail as truncated, not observed_full, even when trimmed text fits the cap (#284)', async () => {
    // The prefix fills the description budget exactly (cap + a trailing space) with no overflow, so
    // the kept text later trims back to the cap. The span after it is real text the read could not
    // retain; dropping it silently must not let the record claim the whole description was returned.
    const prefix = 'a'.repeat(MAX_LISTING_DESCRIPTION_LENGTH);
    const tail = 'Needs the rear bolt re-tightened before pickup.';
    await page.setContent(`<!doctype html><html><body><main><section><h1>Vintage oak writing desk</h1><div>US$180</div><ul><li><span>Condition</span><span>Good</span></li><li>${prefix} <span>${tail}</span></li></ul><div><span>Location is approximate</span> · Portland, OR</div></section></main></body></html>`, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted.descriptionTruncated).toBe(true);
    expect(extracted.descriptionText).toHaveLength(MAX_LISTING_DESCRIPTION_LENGTH);
    expect(extracted.descriptionText).not.toContain('Needs');
    const outcome = interpretMarketplaceItem({
      page: extracted,
      id: '100000000000001',
      url: 'https://www.facebook.com/marketplace/item/100000000000001/',
      fallbackCurrency: 'USD'
    });
    expect(outcome.kind).toBe('listing');
    if (outcome.kind !== 'listing') return;
    expect(outcome.listing.description_coverage).toBe('truncated');
  });

  it('classifies a dormant captcha item page as unknown, never a challenge (#168)', async () => {
    const html = readFileSync(new URL('./fixtures/facebook-marketplace/item-captcha-dormant.html', import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(classifyMarketplaceItem(extracted)).toBe('unknown');
    expect(interpretMarketplaceItem({
      page: extracted,
      id: '100000000000001',
      url: 'https://www.facebook.com/marketplace/item/100000000000001/',
      fallbackCurrency: 'USD'
    })).toMatchObject({ kind: 'error', code: 'UPSTREAM_ERROR' });
  });

  it('classifies an item page whose challenge phrase is split across inline elements as a challenge (#168)', async () => {
    const html = readFileSync(new URL('./fixtures/facebook-marketplace/item-captcha-phrase-split.html', import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    // The phrase is matched over the rendered text, so a challenge split across inline elements is
    // visible evidence: the page is a challenge, not a downgraded unknown.
    expect(extracted.signals.hasCaptcha).toBe(true);
    expect(extracted.signals.captchaVisible).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('captcha');
    expect(interpretMarketplaceItem({
      page: extracted,
      id: '100000000000001',
      url: 'https://www.facebook.com/marketplace/item/100000000000001/',
      fallbackCurrency: 'USD'
    })).toMatchObject({ kind: 'error', code: 'CAPTCHA_REQUIRED' });
  });

  it('classifies an item rate-limit interstitial shell as a provider block (#285)', async () => {
    const html = readFileSync(new URL('./fixtures/facebook-marketplace/item-rate-limited.html', import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('rate_limited');
    expect(interpretMarketplaceItem({ page: extracted, id: '100000000000001', url: 'https://www.facebook.com/marketplace/item/100000000000001/', fallbackCurrency: 'USD' }))
      .toMatchObject({ kind: 'error', code: 'RATE_LIMITED' });
  });

  it('never turns a live listing whose description mentions a rate-limit phrase into a block (#285)', async () => {
    const html = readFileSync(new URL('./fixtures/facebook-marketplace/item-description-rate-phrase.html', import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // The phrase sits inside the seller's listing region, so it is prose, not a provider interstitial.
    expect(extracted.signals.hasRateLimitNotice).toBe(false);
    expect(classifyMarketplaceItem(extracted)).toBe('item');
    const outcome = interpretMarketplaceItem({ page: extracted, id: '100000000000001', url: 'https://www.facebook.com/marketplace/item/100000000000001/', fallbackCurrency: 'USD' });
    expect(outcome.kind).toBe('listing');
    expect(outcome.kind === 'listing' ? outcome.listing.description : '').toContain('try again later');
  });

  it('still excludes seller prose when no listing facet parses (#312 review)', async () => {
    const html = readFileSync(new URL('./fixtures/facebook-marketplace/item-rate-phrase-no-facets.html', import.meta.url), 'utf8');
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // Location, condition, and description all fail to parse, but the currency marker beside the
    // title marks listing evidence, so the title landmark still marks the seller region and the
    // rendered phrase is prose, not a provider interstitial.
    expect(extracted.locationText).toBeNull();
    expect(extracted.conditionObserved).toBe(false);
    expect(extracted.descriptionText).toBeNull();
    expect(extracted.signals.hasRateLimitNotice).toBe(false);
    expect(classifyMarketplaceItem(extracted)).toBe('item');
  });

  it('classifies a 200 interstitial whose heading renders the provider rate-limit wording as a block (#312 review)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>You\'re temporarily blocked</h1><p>Please try again later.</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // The h1 is provider interstitial wording, not a listing title, so the main landmark is never
    // carved out as seller content and the visible block text stays in scope.
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('rate_limited');
  });

  it('keeps a visible provider alert inside the listing landmark as block evidence (#312 review)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Vintage oak writing desk</h1><p>$120</p><div role="alert">You\'re temporarily blocked. Please try again later.</div></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('rate_limited');
  });

  it('fails closed when the only heading is hidden and the visible body renders rate-limit wording (#312 review)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1 style="display:none">Vintage oak writing desk</h1><p>You\'re temporarily blocked. Please try again later.</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // An invisible heading cannot mark a seller region, so the ambiguous layout keeps its visible
    // block evidence and never resolves to a doomed item parse.
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('rate_limited');
  });

  it('keeps a live listing whose title and copy both render rate-limit wording out of the block scan (#312 review)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Try Again Later Modern Console</h1><p>$120</p><div>Portland, OR</div><p>Too many requests this week — message me and I will reply.</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // The page renders listing evidence (price marker and location), so the rendered title marks
    // the seller region even though the title itself contains the provider wording.
    expect(extracted.title).toBe('Try Again Later Modern Console');
    expect(extracted.signals.hasRateLimitNotice).toBe(false);
    expect(classifyMarketplaceItem(extracted)).toBe('item');
  });

  it('classifies a no-evidence block page whose heading lacks the rate-limit wording as a block (#312 review)', async () => {
    await page.setContent('<!doctype html><html><body><main><h1>Hold on a moment</h1><p>You\'re temporarily blocked. Please try again later.</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    // No price marker, location, condition, or description parsed, so the heading marks no seller
    // region and the block wording in a plain paragraph stays provider evidence even without role.
    expect(extracted.signals.hasRateLimitNotice).toBe(true);
    expect(classifyMarketplaceItem(extracted)).toBe('rate_limited');
  });

  it('ignores a hidden rate-limit phrase in an item page shell (#285)', async () => {
    await page.setContent('<!doctype html><html><body><main><div role="alert" style="display:none">You are temporarily blocked. Please try again later.</div><p>Unrelated interstitial</p></main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, { itemPath: MARKETPLACE_ITEM_PATH, limits: MARKETPLACE_ITEM_EXTRACT_LIMITS });
    expect(extracted.signals.hasRateLimitNotice).toBe(false);
    expect(classifyMarketplaceItem(extracted)).toBe('unknown');
  });

  it('returns null fields without throwing when there is no item markup', async () => {
    await page.setContent('<!doctype html><html><body><p>Unrelated content only</p></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: MARKETPLACE_ITEM_EXTRACT_LIMITS
    });
    expect(extracted).toMatchObject({
      title: null,
      priceText: null,
      locationText: null,
      descriptionText: null,
      descriptionTruncated: false,
      descriptionToggle: null,
      conditionText: null,
      conditionObserved: false,
      stateText: null,
      sellerHref: null,
      sellerName: null,
      timeDateTime: null,
      imageUrls: []
    });
  });

  it('caps item extraction fields at configured limits', async () => {
    const longDescription = 'Solid oak construction with original hardware. '.repeat(10);
    await page.setContent('<!doctype html><html><body><main><h1>' + 'T'.repeat(700) + '</h1><div>$1</div><ul><li><span>Condition</span><span>Good</span></li><li>' + longDescription + '</li></ul>' + Array.from({ length: 8 }, (_, index) => `<img src="https://images.example.invalid/${index}.jpg">`).join('') + '</main></body></html>', { waitUntil: 'domcontentloaded' });
    const extracted = await page.evaluate(extractMarketplaceItem, {
      itemPath: MARKETPLACE_ITEM_PATH,
      limits: { maxImages: 3, maxTextLength: 32, maxBodyTextLength: 40, maxDescriptionLength: 48 }
    });
    expect(extracted.title).toHaveLength(32);
    expect(extracted.bodyText.length).toBeLessThanOrEqual(40);
    expect(extracted.imageUrls).toHaveLength(3);
    expect(extracted.descriptionText).toHaveLength(48);
    expect(extracted.descriptionTruncated).toBe(true);
  });

  it('blocks every request before network access, including fixture images', async () => {
    await page.setContent(readFileSync(new URL('./fixtures/facebook-marketplace/results-normal.html', import.meta.url), 'utf8'), { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(100);
    expect(blockedRequests.filter((url) => url.startsWith('https://scontent.example.invalid/')).length).toBeGreaterThan(0);
    expect(requestsAllowedToReachNetwork).toEqual([]);
  });
});
