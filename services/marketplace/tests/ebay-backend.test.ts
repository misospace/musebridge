import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EbayShoppingBackend } from '../src/ebay-backend.js';
import { ProviderError } from '../src/backend.js';
import type { EbayDeliveryDestination } from '../src/ebay.js';
import { productOfferSchema, shoppingFetchInputSchema, shoppingSearchInputSchema } from '../src/domain.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/ebay/${name}`, import.meta.url), 'utf8'));
let server: Server;
let origin = '';
let mode = 'normal';
let lastPath = '';
let lastUrl = '';
let lastMarketplaceId = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    lastPath = pathname;
    lastUrl = req.url ?? '';
    const marketplaceHeader = req.headers['x-ebay-c-marketplace-id'];
    lastMarketplaceId = Array.isArray(marketplaceHeader) ? marketplaceHeader[0] ?? '' : marketplaceHeader ?? '';
    if (pathname.endsWith('/oauth2/token')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fixture('token.json'))); return; }
    if (mode === 'hang') return;
    // A malformed fractional retry-after must still yield a typed RATE_LIMITED result with a
    // truncated integer hint, so the error is constructed rather than a schema TypeError.
    if (mode === 'rate-limited') { res.writeHead(429, { 'retry-after': '7' }); res.end(); return; }
    if (mode === 'rate-limited-fractional') { res.writeHead(429, { 'retry-after': '1.5' }); res.end(); return; }
    // Beyond the safe integer range: the hint is meaningless in seconds and the shared
    // metadata schema rejects it, so the client must drop it rather than break the error.
    if (mode === 'rate-limited-out-of-range') { res.writeHead(429, { 'retry-after': '1e21' }); res.end(); return; }
    if (mode === 'rate-limited-no-hint') { res.writeHead(429); res.end(); return; }
    if (mode === 'rate-limited-negative') { res.writeHead(429, { 'retry-after': '-5' }); res.end(); return; }
    if (pathname.endsWith('/search')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mode === 'unmappable'
        ? { itemSummaries: [{ itemId: 'invalid', title: 'No URL' }, { itemId: 'v1|123|1', itemWebUrl: 'https://www.ebay.com/itm/123', title: 'Synthetic Good Row' }] }
        : mode === 'coercion' ? coercionTrapPayload()
        : mode === 'variations' ? variationsPayload()
        : mode === 'conditions' ? conditionsPayload()
        : mode === 'conditions-prototype' ? prototypeConditionsPayload()
        : mode === 'malformed' ? { total: 3, warnings: [] }
        : fixture('search-success.json')));
      return;
    }
    if (mode === 'missing-url') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ itemId: '123', title: 'Synthetic Missing URL' })); return; }
    if (mode === 'variations') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...fixture('item-success.json'), itemId: 'v1|555000|2', title: 'Synthetic Widget Variation Two' })); return; }
    if (mode === 'not-found') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify(fixture('item-404.json'))); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fixture('item-success.json')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local TCP server');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
function backend() { return new EbayShoppingBackend({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: origin }); }
const signal = () => new AbortController().signal;
const searchInput = shoppingSearchInputSchema.parse({ query: 'synthetic', limit: 10 });

function variationsPayload() {
  return { itemSummaries: [
    { itemId: 'v1|555000|1', itemWebUrl: 'https://www.ebay.com/itm/555000', title: 'Synthetic Widget Variation One', price: { value: '10.00', currency: 'USD' }, condition: 'New' },
    { itemId: 'v1|555000|2', itemWebUrl: 'https://www.ebay.com/itm/555000', title: 'Synthetic Widget Variation Two', price: { value: '12.00', currency: 'USD' }, condition: 'New' }
  ] };
}

function conditionsPayload() {
  const row = (itemId: string, condition: string) => ({ itemId, itemWebUrl: `https://www.ebay.com/itm/${itemId.split('|')[1]}`, title: `Synthetic ${condition}`, price: { value: '5.00', currency: 'USD' }, condition });
  return { itemSummaries: [
    row('v1|6001|0', 'Brand New'),
    row('v1|6002|0', 'Like New'),
    row('v1|6003|0', 'Used - Like New'),
    row('v1|6004|0', 'New other (see details)'),
    row('v1|6005|0', 'Excellent - Refurbished'),
    row('v1|6006|0', 'For parts or not working'),
    row('v1|6007|0', 'Mystery Condition')
  ] };
}

function prototypeConditionsPayload() {
  // `constructor` and `__proto__` are inherited by every plain object and must map to
  // 'unknown' while keeping the row; known labels keep their exact mapping (#248). The
  // condition is a data VALUE here, so a plain literal is enough for `__proto__`.
  const row = (itemId: string, condition: string) => ({ itemId, itemWebUrl: `https://www.ebay.com/itm/${itemId.split('|')[1]}`, title: `Synthetic ${condition}`, price: { value: '5.00', currency: 'USD' }, condition });
  return { itemSummaries: [
    row('v1|6101|0', 'constructor'),
    row('v1|6102|0', '__proto__'),
    row('v1|6103|0', 'Brand New'),
    row('v1|6104|0', 'Used - Like New')
  ] };
}

function coercionTrapPayload() {
  return { itemSummaries: [
    // Null price value must stay null (Number(null) is 0); renewed is refurbished; the
    // FREE shipping marker is shippingCostType on the option, not a field on the cost.
    { itemId: 'v1|2001|0', itemWebUrl: 'https://www.ebay.com/itm/2001', title: 'Synthetic Null Price', price: { value: null, currency: 'USD' }, condition: 'Renewed', shippingOptions: [{ shippingCostType: 'FREE', shippingCost: { value: '0.00', currency: 'USD' } }] },
    // An unspecified shipping value is not free (Number('') is 0).
    { itemId: 'v1|2003|0', itemWebUrl: 'https://www.ebay.com/itm/2003', title: 'Synthetic Empty Shipping', price: { value: '5.00', currency: 'USD' }, shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '', currency: 'USD' } }] }
  ] };
}

describe('EbayShoppingBackend', () => {
  it('maps search offers into valid ProductOffer records', async () => {
    mode = 'normal';
    const offers = await backend().search(searchInput, signal());
    expect(offers).toHaveLength(2);
    expect(productOfferSchema.parse(offers[0])).toMatchObject({ id: 'v1|123456789012|0', availability: 'unknown', condition: 'new', shipping_cost: 3.25, shipping_currency: 'USD', location: 'Sampleton, US', state: 'active' });
  });
  it('fetches item details by legacy id', async () => {
    mode = 'normal';
    const offer = await backend().fetch(shoppingFetchInputSchema.parse({ id: '123456789012' }), signal());
    expect(offer).toMatchObject({ id: 'v1|123456789012|0', availability: 'in_stock' });
    productOfferSchema.parse(offer);
  });
  it('preserves variation identity: two variants of one listing stay distinct, and a RESTful id fetches the exact variant', async () => {
    mode = 'variations';
    const offers = await backend().search(searchInput, signal());
    expect(offers.map((offer) => offer.id)).toEqual(['v1|555000|1', 'v1|555000|2']);
    const offer = await backend().fetch(shoppingFetchInputSchema.parse({ id: 'v1|555000|2' }), signal());
    expect(offer).toMatchObject({ id: 'v1|555000|2', title: 'Synthetic Widget Variation Two' });
    expect(lastPath).toBe(`/buy/browse/v1/item/${encodeURIComponent('v1|555000|2')}`);
  });
  it('sends the marketplace header in eBay\'s underscore form', async () => {
    mode = 'normal';
    await backend().search(searchInput, signal());
    expect(lastMarketplaceId).toBe('EBAY_US');
  });
  it('maps an oversized Browse response to UPSTREAM_ERROR', async () => {
    const stub = new EbayShoppingBackend({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: 'http://localhost', fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? Response.json({ access_token: 'synthetic', expires_in: 3600 })
      : new Response('x'.repeat(2 * 1024 * 1024 + 1), { status: 200 }) });
    await expect(stub.search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The eBay response exceeded the maximum allowed size.'
    });
  });

  it('rejects a mixed valid/invalid search page and fails closed on a fetch without URL', async () => {
    mode = 'unmappable';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The eBay search response contained an unmappable item row.'
    });
    mode = 'missing-url';
    await expect(backend().fetch(shoppingFetchInputSchema.parse({ id: '123' }), signal())).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
  it('refuses coercion traps and keeps attribution only where eBay states it', async () => {    mode = 'coercion';
    const offers = await backend().search(searchInput, signal());
    expect(offers).toHaveLength(2);
    expect(productOfferSchema.parse(offers[0])).toMatchObject({
      id: 'v1|2001|0', price: null, currency: 'USD', condition: 'refurbished', shipping_cost: 0, shipping_currency: 'USD'
    });
    expect(offers[1]).toMatchObject({ id: 'v1|2003|0', shipping_cost: null, shipping_currency: null });
  });
  it('maps eBay condition labels precisely: Like New is used, ambiguous is unknown', async () => {
    mode = 'conditions';
    const offers = await backend().search(searchInput, signal());
    expect(Object.fromEntries(offers.map((offer) => [offer.title, offer.condition]))).toEqual({
      'Synthetic Brand New': 'new',
      'Synthetic Like New': 'used',
      'Synthetic Used - Like New': 'used',
      'Synthetic New other (see details)': 'new',
      'Synthetic Excellent - Refurbished': 'refurbished',
      'Synthetic For parts or not working': 'unknown',
      'Synthetic Mystery Condition': 'unknown'
    });
  });
  it('keeps prototype-inherited condition keys unknown without dropping the row (#248)', async () => {
    mode = 'conditions-prototype';
    const offers = await backend().search(searchInput, signal());
    expect(offers).toHaveLength(4);
    expect(Object.fromEntries(offers.map((offer) => [offer.title, offer.condition]))).toEqual({
      'Synthetic constructor': 'unknown',
      'Synthetic __proto__': 'unknown',
      'Synthetic Brand New': 'new',
      'Synthetic Used - Like New': 'used'
    });
    for (const offer of offers) productOfferSchema.parse(offer);
  });
  it('rejects a search response with no itemSummaries and no zero total as schema drift', async () => {
    mode = 'malformed';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The eBay search response was not recognized.'
    });
  });
  it('maps a 404 to the house no-result case so the tool layer reports NOT_FOUND', async () => {
    mode = 'not-found';
    await expect(backend().fetch(shoppingFetchInputSchema.parse({ id: '123' }), signal())).resolves.toBeNull();
    expect(ProviderError).toBeDefined();
  });
  it('honors an already-aborted signal as TIMEOUT', async () => {
    mode = 'hang';
    const controller = new AbortController(); controller.abort(new Error('caller aborted'));
    await expect(backend().search(searchInput, controller.signal)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
  it('maps a 429 with an integer retry-after to RATE_LIMITED carrying the preserved hint', async () => {
    mode = 'rate-limited';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'RATE_LIMITED', metadata: { retry_after: 7 }
    });
  });
  it('maps a 429 with a fractional retry-after to RATE_LIMITED carrying a truncated hint', async () => {
    mode = 'rate-limited-fractional';
    const rejection = backend().search(searchInput, signal());
    await expect(rejection).rejects.toBeInstanceOf(ProviderError);
    await expect(rejection).rejects.toMatchObject({
      code: 'RATE_LIMITED', metadata: { retry_after: 1 }
    });
  });
  it('maps a 429 with a beyond-safe-range retry-after to RATE_LIMITED with no retry hint', async () => {
    mode = 'rate-limited-out-of-range';
    const rejection = backend().search(searchInput, signal());
    await expect(rejection).rejects.toBeInstanceOf(ProviderError);
    const error = await rejection.then(
      () => { throw new Error('expected the eBay search to reject'); },
      (thrown: unknown) => thrown as ProviderError
    );
    expect(error.code).toBe('RATE_LIMITED');
    // No hint at all beats a fabricated one: the out-of-range value is dropped, not clamped.
    expect(error.metadata.retry_after).toBeUndefined();
    expect('retry_after' in error.metadata).toBe(false);
  });
  it('maps a 429 with no retry-after to RATE_LIMITED without a retry hint', async () => {
    mode = 'rate-limited-no-hint';
    const rejection = backend().search(searchInput, signal());
    await expect(rejection).rejects.toBeInstanceOf(ProviderError);
    const error = await rejection.then(
      () => { throw new Error('expected the eBay search to reject'); },
      (thrown: unknown) => thrown as ProviderError
    );
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.metadata.retry_after).toBeUndefined();
    expect('retry_after' in error.metadata).toBe(false);
  });
  it('maps a 429 with a negative retry-after to RATE_LIMITED without a retry hint', async () => {
    mode = 'rate-limited-negative';
    const rejection = backend().search(searchInput, signal());
    await expect(rejection).rejects.toBeInstanceOf(ProviderError);
    const error = await rejection.then(
      () => { throw new Error('expected the eBay search to reject'); },
      (thrown: unknown) => thrown as ProviderError
    );
    expect(error.code).toBe('RATE_LIMITED');
    expect(error.metadata.retry_after).toBeUndefined();
    expect('retry_after' in error.metadata).toBe(false);
  });
});

describe('EbayShoppingBackend marketplace context (#286)', () => {
  const caBackend = () => new EbayShoppingBackend({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: origin, marketplaceId: 'EBAY_CA' });
  const pricedInput = shoppingSearchInputSchema.parse({ query: 'synthetic', limit: 10, min_price: 5, max_price: 40 });
  const lastFilter = () => new URL(lastUrl, origin).searchParams.get('filter');

  it('exposes the configured marketplace on the backend', () => {
    expect(caBackend().marketplace).toEqual({ id: 'EBAY_CA', currency: 'CAD', country: 'CA' });
    expect(backend().marketplace).toEqual({ id: 'EBAY_US', currency: 'USD', country: 'US' });
  });
  it('sends EBAY_CA on search and on both fetch routes', async () => {
    mode = 'normal';
    await caBackend().search(searchInput, signal());
    expect(lastMarketplaceId).toBe('EBAY_CA');
    await caBackend().fetch(shoppingFetchInputSchema.parse({ id: 'v1|123456789012|0' }), signal());
    expect(lastPath).toBe(`/buy/browse/v1/item/${encodeURIComponent('v1|123456789012|0')}`);
    expect(lastMarketplaceId).toBe('EBAY_CA');
    await caBackend().fetch(shoppingFetchInputSchema.parse({ id: '123456789012' }), signal());
    expect(lastPath).toBe('/buy/browse/v1/item/get_item_by_legacy_id');
    expect(lastMarketplaceId).toBe('EBAY_CA');
  });
  it('interprets price bounds in the configured marketplace currency', async () => {
    mode = 'normal';
    await caBackend().search(pricedInput, signal());
    expect(lastFilter()).toBe('price:[5..40],priceCurrency:CAD');
    await backend().search(pricedInput, signal());
    expect(lastFilter()).toBe('price:[5..40],priceCurrency:USD');
  });
  it('keeps provider-returned offer currencies verbatim and labels priceless rows with the configured marketplace currency', async () => {
    const rows = [
      { itemId: 'v1|8001|0', itemWebUrl: 'https://www.ebay.com/itm/8001', title: 'Synthetic EUR Row', price: { value: '9.00', currency: 'EUR' } },
      { itemId: 'v1|8002|0', itemWebUrl: 'https://www.ebay.com/itm/8002', title: 'Synthetic GBP Row', price: { value: '7.00', currency: 'GBP' } },
      { itemId: 'v1|8003|0', itemWebUrl: 'https://www.ebay.com/itm/8003', title: 'Synthetic Priceless Row' }
    ];
    const stub = (marketplaceId?: 'EBAY_US' | 'EBAY_CA') => new EbayShoppingBackend({
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      baseUrl: 'http://127.0.0.1:1',
      ...(marketplaceId ? { marketplaceId } : {}),
      fetchImpl: async (input) => Response.json(
        String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : { itemSummaries: rows, total: rows.length }
      )
    });
    const expectations: Array<[stub: EbayShoppingBackend, pricelessCurrency: string]> = [
      [stub(), 'USD'],
      [stub('EBAY_CA'), 'CAD']
    ];
    for (const [configured, pricelessCurrency] of expectations) {
      const offers = await configured.search(searchInput, signal());
      expect(offers.map((offer) => offer.currency)).toEqual(['EUR', 'GBP', pricelessCurrency]);
    }
  });
  it('accepts ebay.com and ebay.ca item URLs on the legacy fetch route', async () => {
    mode = 'normal';
    const caOffer = await caBackend().fetch(shoppingFetchInputSchema.parse({ url: 'https://www.ebay.ca/itm/123456789012' }), signal());
    expect(lastPath).toBe('/buy/browse/v1/item/get_item_by_legacy_id');
    expect(lastMarketplaceId).toBe('EBAY_CA');
    expect(caOffer).toMatchObject({ id: 'v1|123456789012|0' });
    const usOffer = await backend().fetch(shoppingFetchInputSchema.parse({ url: 'https://ebay.com/itm/123456789012' }), signal());
    expect(lastMarketplaceId).toBe('EBAY_US');
    expect(usOffer).toMatchObject({ id: 'v1|123456789012|0' });
  });
  it('round-trips a Canadian item URL from search into a legacy-id fetch under EBAY_CA', async () => {
    const requests: string[] = [];
    const stub = new EbayShoppingBackend({
      clientId: 'synthetic',
      clientSecret: 'synthetic',
      baseUrl: origin,
      marketplaceId: 'EBAY_CA',
      fetchImpl: async (input) => {
        const url = String(input);
        requests.push(url);
        return Response.json(
          url.includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 }
          : url.includes('get_item_by_legacy_id') ? fixture('item-success.json')
          : { itemSummaries: [{ itemId: 'v1|911223344556|0', itemWebUrl: 'https://www.ebay.ca/itm/911223344556', title: 'Synthetic Canadian Widget', price: { value: '19.99', currency: 'CAD' } }], total: 1 }
        );
      }
    });
    const [row] = await stub.search(searchInput, signal());
    expect(row?.url).toBe('https://www.ebay.ca/itm/911223344556');
    const offer = await stub.fetch(shoppingFetchInputSchema.parse({ url: row!.url }), signal());
    const fetchRequest = requests[requests.length - 1]!;
    expect(fetchRequest).toContain('/buy/browse/v1/item/get_item_by_legacy_id');
    expect(new URL(fetchRequest).searchParams.get('legacy_item_id')).toBe('911223344556');
    expect(productOfferSchema.parse(offer)).toMatchObject({ id: 'v1|123456789012|0' });
  });
  it('rejects item URLs outside the ebay.com and ebay.ca hosts', async () => {
    mode = 'normal';
    const rejected = [
      'https://ebay.ca.evil.example/itm/123456789012',
      'https://ebay.com.evil.example/itm/123456789012',
      'https://notebay.ca/itm/123456789012',
      'https://evil.example/itm/123456789012'
    ];
    for (const url of rejected) {
      await expect(caBackend().fetch(shoppingFetchInputSchema.parse({ url }), signal())).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR', message: 'The eBay item URL does not contain a legacy item id.'
      });
    }
  });
});

describe('EbayShoppingBackend unmappable search rows (#236)', () => {
  const VALID_ROW = { itemId: 'v1|7001|0', itemWebUrl: 'https://www.ebay.com/itm/7001', title: 'Synthetic Valid', price: { value: '5.00', currency: 'USD' } };
  const NO_CURRENCY_ROW = { itemId: 'v1|2002|0', itemWebUrl: 'https://www.ebay.com/itm/2002', title: 'Synthetic No Currency', price: { value: '12.50' } };
  const drift = { code: 'UPSTREAM_ERROR', message: 'The eBay search response contained an unmappable item row.' };
  const searchPayload = (itemSummaries: unknown[]) => ({ itemSummaries, total: itemSummaries.length });
  const stubBackend = (payload: unknown) => new EbayShoppingBackend({
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async (input) => Response.json(
      String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : payload
    )
  });

  it.each([
    ['a null row', [null]],
    ['a row missing required fields', [{ itemId: 'broken', title: 'Missing URL' }]],
    ['a row rejected by the public offer schema (a non-URL itemWebUrl string)', [{ itemId: 'broken', itemWebUrl: 'not-a-url', title: 'Bad URL' }]],
    ['a numeric price with no currency marker (unattributable, never a fabricated currency)', [NO_CURRENCY_ROW]],
    ['an all-invalid nonempty page', [null, { itemId: 'broken', title: 'Missing URL' }]],
    ['a mixed valid/invalid page', [VALID_ROW, { itemId: 'broken', title: 'Missing URL' }]]
  ])('rejects %s as a typed upstream error instead of a successful omission', async (_label, itemSummaries) => {
    await expect(stubBackend(searchPayload(itemSummaries)).search(searchInput, signal())).rejects.toMatchObject(drift);
  });

  it.each([
    ['a non-zero total', { itemSummaries: [], total: 3 }],
    ['no total at all', { itemSummaries: [] }]
  ])('rejects an empty itemSummaries array carrying %s as schema drift', async (_label, payload) => {
    await expect(stubBackend(payload).search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The eBay search response was not recognized.'
    });
  });

  it('still returns legitimate empty and valid search pages', async () => {
    // eBay omits itemSummaries on zero-result responses, and may serve it empty with total: 0.
    await expect(stubBackend({ total: 0 }).search(searchInput, signal())).resolves.toEqual([]);
    await expect(stubBackend({ itemSummaries: [], total: 0 }).search(searchInput, signal())).resolves.toEqual([]);
    const offers = await stubBackend(searchPayload([VALID_ROW, { ...VALID_ROW, itemId: 'v1|7002|0', itemWebUrl: 'https://www.ebay.com/itm/7002' }])).search(searchInput, signal());
    expect(offers.map((offer) => offer.id)).toEqual(['v1|7001|0', 'v1|7002|0']);
  });

  it('stops at the limit and never inspects rows past it', async () => {
    const limited = shoppingSearchInputSchema.parse({ query: 'synthetic', limit: 1 });
    // The limit break precedes the second row, so only the examined prefix must map.
    await expect(stubBackend(searchPayload([VALID_ROW, null])).search(limited, signal())).resolves.toEqual([expect.objectContaining({ id: 'v1|7001|0' })]);
  });
});

describe('EbayShoppingBackend requestTimeoutMs validation', () => {
  const options = () => ({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: origin });
  // setTimeout coerces delays above 2^31-1 ms to 1, so an out-of-range value must fail at
  // construction rather than abort every request instantly (#119).
  it.each([2_147_483_648, 4_294_967_296, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY])(
    'rejects %s at construction', (requestTimeoutMs) => {
      expect(() => new EbayShoppingBackend(options(), { requestTimeoutMs })).toThrow(RangeError);
    }
  );
  it('accepts the 2^31-1 upper bound', () => {
    expect(() => new EbayShoppingBackend(options(), { requestTimeoutMs: 2_147_483_647 })).not.toThrow();
  });
  it.each([0, -1, 1.5, Number.NaN])('keeps rejecting invalid %s', (requestTimeoutMs) => {
    expect(() => new EbayShoppingBackend(options(), { requestTimeoutMs })).toThrow(RangeError);
  });
});

describe('EbayShoppingBackend shipping evidence (#287)', () => {
  const DESTINATION: EbayDeliveryDestination = { country: 'CA', postalCode: 'T2P1G9' };
  const ECHO = { shipToLocationUsedForEstimate: { country: 'CA', postalCode: 'T2P1G9' } };
  const row = (itemId: string, extra: Record<string, unknown> = {}) => ({
    itemId, itemWebUrl: `https://www.ebay.com/itm/${itemId.split('|')[1]}`, title: `Synthetic ${itemId}`,
    price: { value: '10.00', currency: 'USD' }, ...extra
  });
  const page = (...rows: unknown[]) => ({ itemSummaries: rows, total: rows.length });
  const stub = (payload: unknown, destination?: EbayDeliveryDestination) => new EbayShoppingBackend({
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    baseUrl: 'http://127.0.0.1:1',
    destination,
    fetchImpl: async (input) => Response.json(
      String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : payload
    )
  });

  it('classifies an origin-side figure as destination none without a configured destination', async () => {
    const offers = await stub(page(row('v1|8101|0', {
      shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '3.25', currency: 'USD' } }]
    }))).search(searchInput, signal());
    const parsed = productOfferSchema.parse(offers[0]);
    expect(parsed.shipping_evidence).toEqual({ destination: 'none', service: 'single' });
  });

  it('confirms a CALCULATED rate only when its own destination echo matches the configured one', async () => {
    const offers = await stub(page(row('v1|8102|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' }, ...ECHO }]
    })), DESTINATION).search(searchInput, signal());
    const parsed = productOfferSchema.parse(offers[0]);
    expect(parsed.shipping_evidence).toEqual({ destination: 'provider_confirmed', service: 'single' });
    expect(parsed.shipping_cost).toBe(7.5);
  });

  it('keeps a CALCULATED rate unverified when the echo names a different destination', async () => {
    const offers = await stub(page(row('v1|8110|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' },
        shipToLocationUsedForEstimate: { country: 'US', postalCode: '19406' } }]
    })), DESTINATION).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence?.destination).toBe('requested_unverified');
  });

  it('keeps a CALCULATED rate unverified when the postal code differs', async () => {
    const offers = await stub(page(row('v1|8111|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' },
        shipToLocationUsedForEstimate: { country: 'CA', postalCode: 'V6B 1A1' } }]
    })), DESTINATION).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence?.destination).toBe('requested_unverified');
  });

  it('keeps a CALCULATED rate unverified when the response carries no destination echo', async () => {
    const offers = await stub(page(row('v1|8112|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' } }]
    })), DESTINATION).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence?.destination).toBe('requested_unverified');
  });

  it('keeps a CALCULATED marker unverified without a usable estimate', async () => {
    const offers = await stub(page(row('v1|8113|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { currency: 'USD' }, ...ECHO }]
    })), DESTINATION).search(searchInput, signal());
    const parsed = productOfferSchema.parse(offers[0]);
    expect(parsed.shipping_cost).toBeNull();
    expect(parsed.shipping_evidence?.destination).toBe('requested_unverified');
  });

  it('never confirms under a country-only destination even with CALCULATED and a country echo', async () => {
    const offers = await stub(page(row('v1|8114|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' },
        shipToLocationUsedForEstimate: { country: 'CA' } }]
    })), { country: 'CA' }).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence?.destination).toBe('requested_unverified');
  });

  it('keeps a flat rate requested_unverified even with a destination configured', async () => {
    const offers = await stub(page(row('v1|8103|0', {
      shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '3.25', currency: 'USD' } }]
    })), DESTINATION).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence).toEqual({ destination: 'requested_unverified', service: 'single' });
  });

  it('reports ambiguous service when several options ride one estimate', async () => {
    const offers = await stub(page(row('v1|8104|0', {
      shippingOptions: [
        { shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' }, ...ECHO },
        { shippingCostType: 'FIXED', shippingCost: { value: '12.00', currency: 'USD' } }
      ]
    })), DESTINATION).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).shipping_evidence).toEqual({ destination: 'provider_confirmed', service: 'ambiguous' });
  });

  it('reports none service with a null cost for an empty or absent shippingOptions list', async () => {
    const offers = await stub(page(row('v1|8105|0', { shippingOptions: [] }), row('v1|8106|0'))).search(searchInput, signal());
    expect(offers).toHaveLength(2);
    for (const offer of offers) {
      const parsed = productOfferSchema.parse(offer);
      expect(parsed.shipping_evidence).toEqual({ destination: 'none', service: 'none' });
      expect(parsed.shipping_cost).toBeNull();
    }
  });

  it('never asserts provider confirmation when the response carries no CALCULATED marker', async () => {
    // The provider may ignore the destination header and filters entirely; an unknown layout
    // with a destination configured still yields a schema-valid, non-confirmed estimate.
    const offers = await stub(page(
      row('v1|8107|0', { shippingOptions: [{ shippingCostType: 'FLAT_RATE', shippingCost: { value: '9.99', currency: 'USD' } }] }),
      row('v1|8108|0', { shippingOptions: [] })
    ), DESTINATION).search(searchInput, signal());
    for (const offer of offers) {
      const parsed = productOfferSchema.parse(offer);
      expect(parsed.shipping_evidence?.destination).not.toBe('provider_confirmed');
      expect(parsed.shipping_evidence?.destination).toBe('requested_unverified');
    }
  });

  it('maps free, unspecified, and calculated shipping costs, preserving the option own currency', async () => {
    const offers = await stub(page(
      row('v1|8201|0', { shippingOptions: [{ shippingCostType: 'FREE', shippingCost: { value: '0.00', currency: 'USD' } }] }),
      row('v1|8202|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { currency: 'USD' } }] }),
      row('v1|8203|0', { shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '4.25', currency: 'USD' } }] }),
      row('v1|8204|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '4.00', currency: 'CAD' } }] })
    )).search(searchInput, signal());
    const parsed = offers.map((offer) => productOfferSchema.parse(offer));
    expect(Object.fromEntries(parsed.map((offer) => [offer.id, offer.shipping_cost]))).toEqual({
      'v1|8201|0': 0, 'v1|8202|0': null, 'v1|8203|0': 4.25, 'v1|8204|0': 4
    });
    // A shipping currency differing from the price currency is the provider's own statement,
    // never defaulted to USD.
    expect(parsed[3]!.shipping_currency).toBe('CAD');
    expect(parsed[1]!.shipping_currency).toBeNull();
  });

  it('confirms the destination echo on the fetch path too', async () => {
    const offer = await stub(row('v1|8115|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' }, ...ECHO }]
    }), DESTINATION).fetch(shoppingFetchInputSchema.parse({ id: 'v1|8115|0' }), signal());
    expect(productOfferSchema.parse(offer!).shipping_evidence).toEqual({ destination: 'provider_confirmed', service: 'single' });
  });

  it('never echoes the configured postal code in mapped output', async () => {
    const offers = await stub(page(row('v1|8109|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' }, ...ECHO }]
    })), DESTINATION).search(searchInput, signal());
    const parsed = productOfferSchema.parse(offers[0]);
    expect(parsed.shipping_evidence?.destination).toBe('provider_confirmed');
    expect(JSON.stringify(parsed)).not.toContain('T2P1G9');
    expect(Object.keys(parsed.shipping_evidence!).sort()).toEqual(['destination', 'service']);
  });

  it('never echoes a returned postal code the destination did not match', async () => {
    const offers = await stub(page(row('v1|8116|0', {
      shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' },
        shipToLocationUsedForEstimate: { country: 'CA', postalCode: 'V6B 1A1' } }]
    })), DESTINATION).search(searchInput, signal());
    const parsed = productOfferSchema.parse(offers[0]);
    expect(parsed.shipping_evidence?.destination).toBe('requested_unverified');
    expect(JSON.stringify(parsed)).not.toContain('V6B');
  });
});

describe('EbayShoppingBackend shipping cost grammar (#363)', () => {
  const DESTINATION: EbayDeliveryDestination = { country: 'CA', postalCode: 'T2P1G9' };
  const ECHO = { shipToLocationUsedForEstimate: { country: 'CA', postalCode: 'T2P1G9' } };
  const row = (itemId: string, extra: Record<string, unknown> = {}) => ({
    itemId, itemWebUrl: `https://www.ebay.com/itm/${itemId.split('|')[1]}`, title: `Synthetic ${itemId}`,
    price: { value: '10.00', currency: 'USD' }, ...extra
  });
  const page = (...rows: unknown[]) => ({ itemSummaries: rows, total: rows.length });
  const stub = (payload: unknown, destination?: EbayDeliveryDestination) => new EbayShoppingBackend({
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    baseUrl: 'http://127.0.0.1:1',
    destination,
    fetchImpl: async (input) => Response.json(
      String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : payload
    )
  });
  const costRow = (itemId: string, value: unknown) => row(itemId, {
    shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value, currency: 'USD' } }]
  });
  // A refused shipping cost is a typed upstream error, never a dropped row and never a cost.
  const upstreamError = async (request: Promise<unknown>): Promise<ProviderError> => {
    const error = await request.then(
      () => { throw new Error('expected the eBay request to reject'); },
      (thrown: unknown) => thrown as ProviderError
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.code).toBe('UPSTREAM_ERROR');
    expect(error.message).toMatch(/malformed shipping cost/i);
    return error;
  };

  it('maps a valid decimal shipping cost to its amount', async () => {
    const offers = await stub(page(
      costRow('v1|8301|0', '3.25'),
      costRow('v1|8302|0', '7.50'),
      costRow('v1|8303|0', '12.00')
    )).search(searchInput, signal());
    expect(offers.map((offer) => productOfferSchema.parse(offer).shipping_cost)).toEqual([3.25, 7.5, 12]);
  });

  it('keeps an all-zero decimal a literal zero', async () => {
    const offers = await stub(page(
      costRow('v1|8310|0', '0'),
      costRow('v1|8311|0', '0.00'),
      costRow('v1|8312|0', '00.00')
    )).search(searchInput, signal());
    expect(offers.map((offer) => productOfferSchema.parse(offer).shipping_cost)).toEqual([0, 0, 0]);
  });

  it.each([
    ['a hexadecimal literal', '0x10'],
    ['an exponent form', '1e3'],
    ['a non-numeric string', 'abc'],
    ['a whitespace-padded decimal', ' 3.25 '],
    ['a whitespace-only string', ' '],
    ['a negative amount', '-5'],
    ['a signed amount', '+5'],
    ['a leading-dot amount', '.5'],
    ['a numeric value', 12.5],
    ['a boolean value', true],
    ['an object value', { amount: '3.25' }]
  ])('refuses %s as a typed upstream error instead of publishing a cost', async (_label, value) => {
    await upstreamError(stub(page(costRow('v1|8320|0', value))).search(searchInput, signal()));
  });

  it('refuses a malformed shipping cost on the fetch path too', async () => {
    await upstreamError(stub(costRow('v1|8330|0', '0x10'))
      .fetch(shoppingFetchInputSchema.parse({ id: 'v1|8330|0' }), signal()));
  });

  it('refuses a decimal that states a positive amount but underflows to zero', async () => {
    const underflow = `0.${'0'.repeat(323)}1`;
    await upstreamError(stub(page(costRow('v1|8340|0', underflow))).search(searchInput, signal()));
  });

  it('keeps an unspecified shipping cost null and never a free cost', async () => {
    const offers = await stub(page(
      row('v1|8350|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { currency: 'USD' } }] }),
      row('v1|8351|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: null, currency: 'USD' } }] }),
      row('v1|8352|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '', currency: 'USD' } }] })
    )).search(searchInput, signal());
    expect(offers).toHaveLength(3);
    for (const offer of offers) {
      const parsed = productOfferSchema.parse(offer);
      expect(parsed.shipping_cost).toBeNull();
      expect(parsed.shipping_currency).toBeNull();
    }
  });

  it('takes the amount from the FREE marker and never reads the value behind it', async () => {
    const offers = await stub(page(
      row('v1|8360|0', { shippingOptions: [{ shippingCostType: 'FREE', shippingCost: { value: '0.00', currency: 'USD' } }] }),
      row('v1|8361|0', { shippingOptions: [{ shippingCostType: 'FREE', shippingCost: { value: 'not-a-decimal', currency: 'USD' } }] })
    )).search(searchInput, signal());
    expect(offers.map((offer) => productOfferSchema.parse(offer).shipping_cost)).toEqual([0, 0]);
  });

  it('keeps a FREE marker without any shipping cost object at null', async () => {
    const offers = await stub(page(
      row('v1|8370|0', { shippingOptions: [{ shippingCostType: 'FREE' }] }),
      row('v1|8371|0')
    )).search(searchInput, signal());
    expect(offers.map((offer) => productOfferSchema.parse(offer).shipping_cost)).toEqual([null, null]);
  });

  it('keeps the destination evidence classification unchanged for a valid cost', async () => {
    const offers = await stub(page(
      row('v1|8380|0', { shippingOptions: [{ shippingCostType: 'CALCULATED', shippingCost: { value: '7.50', currency: 'USD' }, ...ECHO }] }),
      row('v1|8381|0', { shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '3.25', currency: 'USD' } }] })
    ), DESTINATION).search(searchInput, signal());
    const parsed = offers.map((offer) => productOfferSchema.parse(offer));
    expect(parsed[0]!.shipping_evidence).toEqual({ destination: 'provider_confirmed', service: 'single' });
    expect(parsed[1]!.shipping_evidence).toEqual({ destination: 'requested_unverified', service: 'single' });
  });
});

describe('EbayShoppingBackend stock availability from item detail (#351)', () => {
  const baseItem = () => fixture('item-success.json');
  const stub = (payload: unknown) => new EbayShoppingBackend({
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async (input) => Response.json(
      String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : payload
    )
  });
  const fetchInput = shoppingFetchInputSchema.parse({ id: 'v1|123456789012|0' });

  it.each([
    ['IN_STOCK', 'in_stock'],
    ['LIMITED_STOCK', 'in_stock'],
    ['OUT_OF_STOCK', 'out_of_stock']
  ])('maps the detail estimatedAvailabilityStatus %s to %s', async (status, expected) => {
    const offer = await stub({ ...baseItem(), estimatedAvailabilities: [{ estimatedAvailabilityStatus: status }] })
      .fetch(fetchInput, signal());
    expect(productOfferSchema.parse(offer).availability).toBe(expected);
  });

  it('keeps availability unknown when the detail carries no stock evidence', async () => {
    const withoutEvidence = baseItem();
    delete withoutEvidence.estimatedAvailabilities;
    for (const payload of [withoutEvidence, { ...baseItem(), estimatedAvailabilities: [] }]) {
      const offer = await stub(payload).fetch(fetchInput, signal());
      expect(productOfferSchema.parse(offer).availability).toBe('unknown');
    }
  });

  it('keeps availability unknown for unrecognized, malformed, or non-object stock evidence', async () => {
    const payloads = [
      { ...baseItem(), estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'OUT_OF_STOCKISH' }] },
      { ...baseItem(), estimatedAvailabilities: [{ estimatedAvailableQuantity: 5 }] },
      { ...baseItem(), estimatedAvailabilities: [null, 'IN_STOCK', { estimatedAvailabilityStatus: 42 }] },
      { ...baseItem(), estimatedAvailabilities: { estimatedAvailabilityStatus: 'IN_STOCK' } }
    ];
    for (const payload of payloads) {
      const offer = await stub(payload).fetch(fetchInput, signal());
      expect(productOfferSchema.parse(offer).availability).toBe('unknown');
    }
  });

  it('keeps availability unknown for prototype-inherited status keys', async () => {
    // `__proto__` and `constructor` are inherited by every plain object; the Map lookup
    // must answer undefined for them so they never settle a stock state.
    const payloads = [
      { ...baseItem(), estimatedAvailabilities: [{ estimatedAvailabilityStatus: '__proto__' }] },
      { ...baseItem(), estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'constructor' }] }
    ];
    for (const payload of payloads) {
      const offer = await stub(payload).fetch(fetchInput, signal());
      expect(productOfferSchema.parse(offer).availability).toBe('unknown');
    }
  });

  it('keeps availability unknown when the detail entries contradict each other', async () => {
    const offer = await stub({ ...baseItem(), estimatedAvailabilities: [
      { estimatedAvailabilityStatus: 'IN_STOCK' },
      { estimatedAvailabilityStatus: 'OUT_OF_STOCK' }
    ] }).fetch(fetchInput, signal());
    expect(productOfferSchema.parse(offer).availability).toBe('unknown');
  });

  it('never reports an expired listing in stock even when its snapshot says IN_STOCK', async () => {
    const offer = await stub({ ...baseItem(), itemEndDate: '2001-01-01T00:00:00Z', estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK' }] })
      .fetch(fetchInput, signal());
    const parsed = productOfferSchema.parse(offer);
    expect(parsed.availability).toBe('unknown');
    expect(parsed.state).toBe('unknown');
  });

  it('keeps search availability unknown because summaries carry no stock evidence', async () => {
    const offers = await stub({ itemSummaries: [{ ...baseItem(), estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK' }] }], total: 1 })
      .search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).availability).toBe('unknown');
  });
});

describe('EbayShoppingBackend malformed prices (#362)', () => {
  // eBay states an offer price as the decimal string `Amount.value`. A supplied value that states
  // no decimal amount is provider drift, not a price: Number() coerces " " and [] to 0 and true
  // to 1, so an unchecked conversion would publish a free or wrong-price offer instead of
  // exposing the drift (#362).
  const MALFORMED = { code: 'UPSTREAM_ERROR', message: 'The eBay item carried a malformed price value.' };
  const MALFORMED_VALUES: Array<[string, unknown]> = [
    ['a whitespace-only value', ' '],
    ['a tab-only value', '\t'],
    ['a true boolean', true],
    ['a false boolean', false],
    ['an empty array', []],
    ['a one-element array', [1]],
    ['a hexadecimal string', '0x10'],
    ['a non-numeric string', 'abc'],
    ['an exponent string', '1e3'],
    ['a thousands-separated string', '1,000.00'],
    ['a signed string', '-5.00'],
    ['a trailing-point string', '12.'],
    ['a padded string', ' 12.50 '],
    ['a numeric value', 12.5],
    // A decimal string that underflows to zero (positive digits beyond floating-point precision)
    // is provider drift: eBay stated a positive amount but JavaScript converted it to 0.
    ['an underflow decimal with 323 zeros', '0.' + '0'.repeat(323) + '1'],
    ['an underflow decimal with 324 zeros', '0.' + '0'.repeat(324) + '1'],
    ['an underflow decimal with 330 zeros', '0.' + '0'.repeat(330) + '9']
  ];
  const searchRow = (itemId: string, price: unknown) => ({
    itemId, itemWebUrl: `https://www.ebay.com/itm/${itemId.split('|')[1]}`, title: `Synthetic ${itemId}`, price
  });
  const page = (rows: unknown[]) => ({ itemSummaries: rows, total: rows.length });
  const stub = (payload: unknown) => new EbayShoppingBackend({
    clientId: 'synthetic',
    clientSecret: 'synthetic',
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async (input) => Response.json(
      String(input).includes('/oauth2/token') ? { access_token: 'synthetic', expires_in: 3600 } : payload
    )
  });
  const fetchInput = shoppingFetchInputSchema.parse({ id: 'v1|123456789012|0' });
  const item = (price: unknown) => ({ ...fixture('item-success.json'), price });

  it.each<[string, number]>([
    ['12.50', 12.5],
    ['0.00', 0],
    ['7', 7],
    // Literal zeros must stay as zero prices, not be rejected as underflow, including padded integer parts.
    ['0', 0],
    ['0.0', 0],
    ['0.000', 0],
    ['00.00', 0],
    ['00', 0],
    ['000.000', 0]
  ])('maps the provider decimal %s to the amount %s', async (value, amount) => {
    const offers = await stub(page([searchRow('v1|9301|0', { value, currency: 'USD' })])).search(searchInput, signal());
    expect(productOfferSchema.parse(offers[0]).price).toBe(amount);
    const fetched = await stub(item({ value, currency: 'USD' })).fetch(fetchInput, signal());
    expect(productOfferSchema.parse(fetched!).price).toBe(amount);
  });

  it.each<[string, unknown]>([
    ['an absent price object', undefined],
    ['a null price value', { value: null, currency: 'USD' }],
    ['an empty price value', { value: '', currency: 'USD' }]
  ])('keeps %s as an unknown price instead of refusing the row', async (_label, price) => {
    const offers = await stub(page([searchRow('v1|9302|0', price)])).search(searchInput, signal());
    expect(offers).toHaveLength(1);
    expect(productOfferSchema.parse(offers[0]).price).toBeNull();
    const fetched = await stub(item(price)).fetch(fetchInput, signal());
    expect(productOfferSchema.parse(fetched!).price).toBeNull();
  });

  it.each(MALFORMED_VALUES)('refuses %s on the search path as a typed upstream error', async (_label, value) => {
    await expect(stub(page([searchRow('v1|9303|0', { value, currency: 'USD' })])).search(searchInput, signal()))
      .rejects.toMatchObject(MALFORMED);
  });

  it.each(MALFORMED_VALUES)('refuses %s on the fetch path as a typed upstream error', async (_label, value) => {
    await expect(stub(item({ value, currency: 'USD' })).fetch(fetchInput, signal())).rejects.toMatchObject(MALFORMED);
  });
});
