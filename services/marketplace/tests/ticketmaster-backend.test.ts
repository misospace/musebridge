import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TicketmasterEventsBackend } from '../src/ticketmaster-backend.js';
import { ProviderError } from '../src/backend.js';
import { eventAvailabilitySchema, eventsFetchInputSchema, eventsSearchInputSchema } from '../src/domain.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/events/${name}`, import.meta.url), 'utf8'));
let server: Server;
let origin = '';
let mode = 'normal';

beforeAll(async () => {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (mode === 'hang') return;
    if (mode === 'rate-limited') { res.writeHead(429, { 'retry-after': '7' }); res.end(); return; }
    if (mode === 'rate-limited-fractional') { res.writeHead(429, { 'retry-after': '1.5' }); res.end(); return; }
    if (mode === 'rate-limited-out-of-range') { res.writeHead(429, { 'retry-after': '1e21' }); res.end(); return; }
    if (pathname.endsWith('/events.json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(
        mode === 'empty' ? fixture('search-empty.json')
          : mode === 'malformed' ? fixture('search-malformed.json')
            : mode === 'statuses' ? statusPayload()
              : mode === 'prototype-statuses' ? prototypeStatusPayload()
                : mode === 'coercion' ? coercionPayload()
                : fixture('search-success.json')
      ));
      return;
    }
    if (mode === 'not-found') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify(fixture('event-404.json'))); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(fixture('event-success.json')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local TCP server');
  origin = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });

function backend() { return new TicketmasterEventsBackend({ apiKey: 'synthetic', baseUrl: origin }); }
const signal = () => new AbortController().signal;
const searchInput = eventsSearchInputSchema.parse({ query: 'synthetic', limit: 10 });

function statusPayload() {
  const row = (id: string, code: string) => ({ id, name: `Synthetic ${code}`, url: `https://www.ticketmaster.com/event/${id}`, dates: { status: { code } } });
  return { _embedded: { events: [
    row('s1', 'onsale'),
    row('s2', 'offsale'),
    row('s3', 'cancelled'),
    row('s4', 'postponed'),
    row('s5', 'rescheduled'),
    row('s6', 'MysteryCode')
  ] } };
}

function prototypeStatusPayload() {
  // `constructor` and `__proto__` are inherited by every plain object; `weird_code` is
  // undocumented. Each must map to `unknown` and keep its row (#248). The code is a data
  // VALUE here, so a plain literal is enough for `__proto__`.
  const row = (id: string, code: string) => ({ id, name: `Synthetic ${code}`, url: `https://www.ticketmaster.com/event/${id}`, dates: { status: { code } } });
  return { _embedded: { events: [
    row('p1', 'constructor'),
    row('p2', '__proto__'),
    row('p3', 'weird_code'),
    row('p4', 'onsale')
  ] } };
}

function coercionPayload() {
  return { _embedded: { events: [
    // An absent bound must stay null (Number(null) is 0); the other bound is preserved.
    { id: 'c1', name: 'Synthetic Partial Range', url: 'https://www.ticketmaster.com/event/c1', priceRanges: [{ currency: 'USD', min: null, max: 50 }] },
    // An empty string bound must stay null (Number('') is 0).
    { id: 'c2', name: 'Synthetic Empty Range', url: 'https://www.ticketmaster.com/event/c2', priceRanges: [{ currency: 'USD', min: '', max: '' }] },
    // A numeric range without a currency marker is unattributable and must be dropped.
    { id: 'c3', name: 'Synthetic No Currency', url: 'https://www.ticketmaster.com/event/c3', priceRanges: [{ min: 10, max: 20 }] }
  ] } };
}

const searchPayload = (events: unknown[]) => ({ _embedded: { events }, page: { totalElements: events.length } });
const stubBackend = (payload: unknown) => new TicketmasterEventsBackend({
  apiKey: 'synthetic',
  fetchImpl: async () => Response.json(payload)
});
const VALID_ROW = { id: 'ok1', name: 'Synthetic Valid', url: 'https://www.ticketmaster.com/event/ok1' };

describe('TicketmasterEventsBackend', () => {
  it('maps a full search event into a valid EventAvailability record', async () => {
    mode = 'normal';
    const page = await backend().search(searchInput, signal());
    expect(page.events).toHaveLength(1);
    expect(eventAvailabilitySchema.parse(page.events[0])).toMatchObject({
      provider: 'ticketmaster', id: 'G5v0Z9Yqk1', status: 'on_sale',
      starts_at: '2025-06-01T19:30:00-07:00', timezone: 'America/Los_Angeles',
      price_min: 25.5, price_max: 95, currency: 'USD',
      venue: 'Synthetic Concert Hall', location: 'Portland, US',
      on_sale_start: '2025-03-01T17:00:00Z', on_sale_end: '2025-06-01T18:00:00Z',
      classifications: ['Music', 'Classical', 'Symphony']
    });
    expect(page.events[0]?.images).toEqual(['https://s1.ticketm.net/dam/a/synthetic-1.jpg', 'https://s1.ticketm.net/dam/a/synthetic-2.jpg']);
    expect(page.coverage).toEqual({ page: 0, page_size: 1, total_results: 1, total_pages: 1, has_more: false });
  });

  it('maps Discovery status codes case-insensitively and keeps unrecognized codes unknown', async () => {
    mode = 'statuses';
    const page = await backend().search(searchInput, signal());
    expect(page.events.map((event) => event.status)).toEqual(['on_sale', 'off_sale', 'cancelled', 'postponed', 'rescheduled', 'unknown']);
  });

  it('keeps prototype-inherited and undocumented status codes unknown without dropping the row (#248)', async () => {
    mode = 'prototype-statuses';
    const page = await backend().search(searchInput, signal());
    expect(page.events.map((event) => [event.id, event.status])).toEqual([
      ['p1', 'unknown'],
      ['p2', 'unknown'],
      ['p3', 'unknown'],
      ['p4', 'on_sale']
    ]);
    for (const event of page.events) eventAvailabilitySchema.parse(event);
  });

  it('refuses the null/empty price coercion trap and drops an unattributable range', async () => {
    mode = 'coercion';
    const page = await backend().search(searchInput, signal());
    expect(page.events.map((event) => [event.id, event.price_min, event.price_max, event.currency])).toEqual([
      ['c1', null, 50, 'USD'],
      ['c2', null, null, null],
      ['c3', null, null, null]
    ]);
  });

  it('returns an empty list when events are absent with a zero total', async () => {
    mode = 'empty';
    await expect(backend().search(searchInput, signal())).resolves.toEqual({
      events: [], coverage: { page: 0, page_size: 20, total_results: 0, total_pages: 0, has_more: false }
    });
  });

  it('rejects a search response with no events and a non-zero total as schema drift', async () => {
    mode = 'malformed';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster search response was not recognized.'
    });
  });

  it('fetches an event by id and by canonical URL', async () => {
    mode = 'normal';
    const byId = await backend().fetch(eventsFetchInputSchema.parse({ id: 'G5v0Z9Yqk1' }), signal());
    expect(byId).toMatchObject({ id: 'G5v0Z9Yqk1', status: 'on_sale' });
    eventAvailabilitySchema.parse(byId);
    const byUrl = await backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.com/event/G5v0Z9Yqk1?utm=1' }), signal());
    expect(byUrl).toMatchObject({ id: 'G5v0Z9Yqk1' });
  });

  it('round-trips a search result that points at a regional Ticketmaster host', async () => {
    mode = 'normal';
    // The Discovery API emits canonical URLs that may use regional Ticketmaster host roots
    // (e.g. ticketmaster.ca for Canadian markets). Accepting the regional host and extracting
    // the same id is what makes the search→fetch round trip close without surfacing an
    // `UPSTREAM_ERROR` for legitimate results.
    const byUrl = await backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.ca/event/G5v0Z9Yqk1' }), signal());
    expect(byUrl).toMatchObject({ id: 'G5v0Z9Yqk1' });
    const byUk = await backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.co.uk/event/G5v0Z9Yqk1?lang=en' }), signal());
    expect(byUk).toMatchObject({ id: 'G5v0Z9Yqk1' });
    const byAu = await backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.com.au/event/G5v0Z9Yqk1' }), signal());
    expect(byAu).toMatchObject({ id: 'G5v0Z9Yqk1' });
  });

  it('rejects lookalike and off-allowlist hosts while still trusting the regional suffix', async () => {
    mode = 'normal';
    // A lookalike that ends in `ticketmaster.com.evil.example` is not on the allowlist and
    // must not be accepted; the strict suffix check rejects it.
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'https://ticketmaster.com.evil.example/event/G5v0Z9Yqk1' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
    // A typosquatted host that isn't a real Ticketmaster regional root is also rejected.
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'https://ticketmastercom/event/G5v0Z9Yqk1' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
    // A subdomain on a regional root is still trusted.
    const byLocale = await backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www1.ticketmaster.ca/event/G5v0Z9Yqk1' }), signal());
    expect(byLocale).toMatchObject({ id: 'G5v0Z9Yqk1' });
    // A host that is a real regional root but is on plain http is rejected (the parser is
    // https-only), so id extraction is never more permissive than the credential
    // destination policy.
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'http://www.ticketmaster.ca/event/G5v0Z9Yqk1' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
  });

  it('extracts the id by path segment so a longer id or a non-event path is handled correctly', async () => {
    mode = 'normal';
    // The id boundary is the path segment, not a regex prefix. A URL that points at a
    // artist page (no `event` segment) is rejected, not silently misread.
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.com/artist/12345' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
    // An `event-prefix` segment is not the `event` segment — exact equality is required, so
    // this is rejected rather than returning a wrong id.
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.com/event-prefix/12345' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
  });

  it('rejects a URL that carries no event id', async () => {
    await expect(backend().fetch(eventsFetchInputSchema.parse({ url: 'https://www.ticketmaster.com/artist/12345' }), signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event URL does not contain an event id.'
    });
    expect(ProviderError).toBeDefined();
  });

  it('maps a 404 to the house no-result case so the tool layer reports NOT_FOUND', async () => {
    mode = 'not-found';
    await expect(backend().fetch(eventsFetchInputSchema.parse({ id: 'missing' }), signal())).resolves.toBeNull();
  });

  it('maps a 429 with an integer retry-after to RATE_LIMITED carrying the preserved hint', async () => {
    mode = 'rate-limited';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'RATE_LIMITED', metadata: { retry_after: 7 }
    });
  });

  it('maps a 429 with a fractional retry-after to RATE_LIMITED carrying a truncated hint', async () => {
    mode = 'rate-limited-fractional';
    await expect(backend().search(searchInput, signal())).rejects.toMatchObject({
      code: 'RATE_LIMITED', metadata: { retry_after: 1 }
    });
  });

  it('maps a 429 with a beyond-safe-range retry-after to RATE_LIMITED with no retry hint', async () => {
    mode = 'rate-limited-out-of-range';
    const rejection = backend().search(searchInput, signal());
    await expect(rejection).rejects.toBeInstanceOf(ProviderError);
    const error = await rejection.then(
      () => { throw new Error('expected the Ticketmaster search to reject'); },
      (thrown: unknown) => thrown as ProviderError
    );
    expect(error.code).toBe('RATE_LIMITED');
    // No hint at all beats a fabricated one: the out-of-range value is dropped, not clamped.
    expect(error.metadata.retry_after).toBeUndefined();
    expect('retry_after' in error.metadata).toBe(false);
  });

  it('honors an already-aborted signal as TIMEOUT', async () => {
    mode = 'hang';
    const controller = new AbortController(); controller.abort(new Error('caller aborted'));
    await expect(backend().search(searchInput, controller.signal)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('TicketmasterEventsBackend requestTimeoutMs validation', () => {
  const options = () => ({ apiKey: 'synthetic', baseUrl: origin });
  // setTimeout coerces delays above 2^31-1 ms to 1, so an out-of-range value must fail at
  // construction rather than abort every request instantly (#119).
  it.each([2_147_483_648, 4_294_967_296, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY])(
    'rejects %s at construction', (requestTimeoutMs) => {
      expect(() => new TicketmasterEventsBackend(options(), { requestTimeoutMs })).toThrow(RangeError);
    }
  );
  it('accepts the 2^31-1 upper bound', () => {
    expect(() => new TicketmasterEventsBackend(options(), { requestTimeoutMs: 2_147_483_647 })).not.toThrow();
  });
  it.each([0, -1, 1.5, Number.NaN])('keeps rejecting invalid %s', (requestTimeoutMs) => {
    expect(() => new TicketmasterEventsBackend(options(), { requestTimeoutMs })).toThrow(RangeError);
  });
});

describe('TicketmasterEventsBackend unmappable search rows (#235)', () => {
  const drift = { code: 'UPSTREAM_ERROR', message: 'The Ticketmaster search response contained an unmappable event row.' };
  it.each([
    ['a null row', [null]],
    ['a row missing required fields', [{ id: 'broken', name: 'Missing URL' }]],
    ['a row rejected by the availability schema (a non-URL url string)', [{ id: 'broken', name: 'Bad URL', url: 'not-a-url' }]],
    ['an all-invalid nonempty page', [null, { id: 'broken', name: 'Missing URL' }]],
    ['a mixed valid/invalid page', [VALID_ROW, { id: 'broken', name: 'Missing URL' }]]
  ])('rejects %s as a typed upstream error instead of a successful omission', async (_label, events) => {
    await expect(stubBackend(searchPayload(events)).search(searchInput, signal())).rejects.toMatchObject(drift);
  });

  it.each([
    ['a non-zero total', { _embedded: { events: [] }, page: { totalElements: 3 } }],
    ['no page container at all', { _embedded: { events: [] } }]
  ])('rejects an empty events array carrying %s as schema drift', async (_label, payload) => {
    await expect(stubBackend(payload).search(searchInput, signal())).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR', message: 'The Ticketmaster search response was not recognized.'
    });
  });

  it('still returns legitimate empty and valid search pages', async () => {
    await expect(stubBackend(searchPayload([])).search(searchInput, signal())).resolves.toEqual({ events: [] });
    const page = await stubBackend(searchPayload([VALID_ROW, { ...VALID_ROW, id: 'ok2', url: 'https://www.ticketmaster.com/event/ok2' }])).search(searchInput, signal());
    expect(page.coverage).toBeUndefined();
    expect(page.events.map((event) => event.id)).toEqual(['ok1', 'ok2']);
  });

  it('stops at the limit and never inspects rows past it', async () => {
    const limited = eventsSearchInputSchema.parse({ query: 'synthetic', limit: 1 });
    // The limit break precedes the second row, so only the examined prefix must map.
    await expect(stubBackend(searchPayload([VALID_ROW, null])).search(limited, signal())).resolves.toEqual({ events: [expect.objectContaining({ id: 'ok1' })] });
  });
});

const capturingStub = (payload: unknown) => {
  const urls: string[] = [];
  const backend = new TicketmasterEventsBackend({
    apiKey: 'synthetic',
    fetchImpl: async (input) => { urls.push(String(input)); return Response.json(payload); }
  });
  return { urls, backend };
};

describe('TicketmasterEventsBackend wire forwarding of the new filters (#281)', () => {
  it('maps every new input field to its documented Discovery parameter', async () => {
    const input = eventsSearchInputSchema.parse({
      query: 'calgary', city: 'Calgary', country_code: 'CA', state_code: 'AB',
      classification: 'Sports', sort: 'date_asc', page: 3, limit: 10
    });
    const { urls, backend } = capturingStub(searchPayload([VALID_ROW]));
    await backend.search(input, signal());
    expect(urls).toHaveLength(1);
    const params = new URL(urls[0]!).searchParams;
    expect(params.get('keyword')).toBe('calgary');
    expect(params.get('city')).toBe('Calgary');
    expect(params.get('size')).toBe('10');
    expect(params.get('countryCode')).toBe('CA');
    expect(params.get('stateCode')).toBe('AB');
    expect(params.get('classificationName')).toBe('Sports');
    expect(params.get('sort')).toBe('date,asc');
    expect(params.get('page')).toBe('3');
  });

  it.each([
    ['date_desc', 'date,desc'],
    ['relevance_desc', 'relevance,desc']
  ])('maps sort %s to the wire value %s', async (sort, wire) => {
    const input = eventsSearchInputSchema.parse({ query: 'synthetic', sort });
    const { urls, backend } = capturingStub(searchPayload([VALID_ROW]));
    await backend.search(input, signal());
    expect(new URL(urls[0]!).searchParams.get('sort')).toBe(wire);
  });

  it('omits the page parameter when no page was requested and accepts an echoed page 0', async () => {
    const { urls, backend } = capturingStub({ _embedded: { events: [VALID_ROW] }, page: { size: 10, totalElements: 1, totalPages: 1, number: 0 } });
    const page = await backend.search(searchInput, signal());
    expect(new URL(urls[0]!).searchParams.has('page')).toBe(false);
    expect(page.events.map((event) => event.id)).toEqual(['ok1']);
    expect(page.coverage).toEqual({ page: 0, page_size: 10, total_results: 1, total_pages: 1, has_more: false });
  });
});

describe('eventsSearchInputSchema validation of the new fields (#281)', () => {
  it.each([
    ['a 3-letter country code', { country_code: 'usa' }],
    ['a country name', { country_code: 'United States' }],
    ['a 1-letter country code', { country_code: 'U' }],
    ['a state province name', { state_code: 'Ontario' }],
    ['a 1-letter state code', { state_code: 'A' }],
    ['a 4-letter state code', { state_code: 'ABCD' }],
    ['an empty classification', { classification: '' }],
    ['a blank classification', { classification: '   ' }],
    ['an undocumented sort', { sort: 'price_asc' }],
    ['a relevance_asc sort (the contract exposes relevance_desc)', { sort: 'relevance_asc' }],
    ['a negative page', { page: -1 }],
    ['a fractional page', { page: 1.5 }]
  ])('rejects %s before any provider call', (_label, extra) => {
    expect(() => eventsSearchInputSchema.parse({ query: 'synthetic', ...extra })).toThrow();
  });

  it.each([
    [50, 20],
    [100, 10]
  ])('rejects page %i with limit %i at the 0-based deep-paging bound', (page, limit) => {
    expect(() => eventsSearchInputSchema.parse({ query: 'synthetic', page, limit })).toThrow();
  });

  it.each([
    [0, 10],
    [49, 20],
    [99, 10]
  ])('accepts page %i with limit %i just inside the deep-paging bound', (page, limit) => {
    expect(() => eventsSearchInputSchema.parse({ query: 'synthetic', page, limit })).not.toThrow();
  });
});

describe('TicketmasterEventsBackend page metadata (#281)', () => {
  const metadataDrift = {
    code: 'UPSTREAM_ERROR',
    message: 'The Ticketmaster search response carried unrecognized page metadata.'
  };
  const paged = (events: readonly unknown[], page: unknown) => ({ _embedded: { events }, page });

  const conflicting = [
    ['a zero total beside non-empty events', {}, [VALID_ROW], { size: 10, totalElements: 0, totalPages: 0, number: 0 }],
    ['an echoed page 0 for a page-2 request', { page: 2 }, [VALID_ROW], { size: 10, totalElements: 20, totalPages: 2, number: 0 }],
    ['more embedded rows than the total', {}, [VALID_ROW, { ...VALID_ROW, id: 'ok2', url: 'https://www.ticketmaster.com/event/ok2' }], { size: 10, totalElements: 1, totalPages: 1, number: 0 }]
  ] as const;

  it.each(conflicting)('rejects conflicting metadata: %s', async (_label, extra, events, page) => {
    const input = eventsSearchInputSchema.parse({ query: 'synthetic', limit: 10, ...extra });
    await expect(stubBackend(paged(events, page)).search(input, signal())).rejects.toMatchObject(metadataDrift);
  });

  it.each([
    ['a string page container', 'nope'],
    ['an array page container', []],
    ['a zero size', { size: 0, totalElements: 1, totalPages: 1, number: 0 }],
    ['a fractional page number', { size: 10, totalElements: 1, totalPages: 1, number: 2.5 }],
    ['a negative page count', { size: 10, totalElements: 1, totalPages: -1, number: 0 }],
    ['a non-numeric size', { size: 'ten', totalElements: 1, totalPages: 1, number: 0 }]
  ])('rejects malformed metadata: %s', async (_label, page) => {
    await expect(stubBackend(paged([VALID_ROW], page)).search(searchInput, signal())).rejects.toMatchObject(metadataDrift);
  });

  it('resolves a verified empty page from a zero total alone', async () => {
    await expect(stubBackend({ page: { size: 10, totalElements: 0, totalPages: 0, number: 0 } }).search(searchInput, signal()))
      .resolves.toEqual({ events: [], coverage: { page: 0, page_size: 10, total_results: 0, total_pages: 0, has_more: false } });
  });

  it('reports the final page with has_more false', async () => {
    const input = eventsSearchInputSchema.parse({ query: 'synthetic', limit: 10, page: 1 });
    const payload = { _embedded: { events: [VALID_ROW] }, page: { size: 10, totalElements: 15, totalPages: 2, number: 1 } };
    const page = await stubBackend(payload).search(input, signal());
    expect(page.events).toHaveLength(1);
    expect(page.coverage).toEqual({ page: 1, page_size: 10, total_results: 15, total_pages: 2, has_more: false });
  });

  it('reports has_more true for a middle page', async () => {
    const page = await stubBackend(paged([VALID_ROW], { size: 10, totalElements: 25, totalPages: 3, number: 0 })).search(searchInput, signal());
    expect(page.coverage).toMatchObject({ page: 0, has_more: true });
  });

  it('caps the returned rows at the limit while reporting the full total', async () => {
    const limited = eventsSearchInputSchema.parse({ query: 'synthetic', limit: 1 });
    const events = [VALID_ROW, { ...VALID_ROW, id: 'ok2', url: 'https://www.ticketmaster.com/event/ok2' }];
    const page = await stubBackend(paged(events, { size: 1, totalElements: 2, totalPages: 2, number: 0 })).search(limited, signal());
    expect(page.events).toHaveLength(1);
    expect(page.coverage).toMatchObject({ total_results: 2, has_more: true });
  });

  it('omits coverage when the response carries no page container at all', async () => {
    const page = await stubBackend({ _embedded: { events: [VALID_ROW] } }).search(searchInput, signal());
    expect(page.events.map((event) => event.id)).toEqual(['ok1']);
    expect(page.coverage).toBeUndefined();
  });
});

describe('TicketmasterEventsBackend event timing mapping (#282)', () => {
  const row = (id: string, dates?: unknown) => ({ id, name: `Synthetic ${id}`, url: `https://www.ticketmaster.com/event/${id}`, ...(dates === undefined ? {} : { dates }) });
  const timingOf = async (dates?: unknown) => {
    const page = await stubBackend(searchPayload([row('tm1', dates)])).search(searchInput, signal());
    const event = page.events[0]!;
    eventAvailabilitySchema.parse(event);
    expect('local_date' in event && 'time_precision' in event).toBe(true);
    return { starts_at: event.starts_at, local_date: event.local_date ?? null, time_precision: event.time_precision, timezone: event.timezone };
  };

  it('maps a date-only time-TBA row to a confirmed local date with the provider timezone', async () => {
    expect(await timingOf({ start: { localDate: '2025-09-12', timeTBA: true, dateTBD: false, dateTBA: false }, timezone: 'Europe/Berlin', status: { code: 'onsale' } }))
      .toEqual({ starts_at: null, local_date: '2025-09-12', time_precision: 'date', timezone: 'Europe/Berlin' });
  });

  it('keeps a date-only row confirmed when the timezone is absent', async () => {
    expect(await timingOf({ start: { localDate: '2025-09-12', timeTBA: true } }))
      .toEqual({ starts_at: null, local_date: '2025-09-12', time_precision: 'date', timezone: null });
  });

  it.each([
    ['a localDate without any flag', { start: { localDate: '2025-09-12' } }, { starts_at: null, local_date: '2025-09-12', time_precision: 'date', timezone: null }],
    ['time TBA beside an authoritative instant', { start: { dateTime: '2025-12-31T22:00:00-05:00', localDate: '2025-12-31', timeTBA: true } }, { starts_at: '2025-12-31T22:00:00-05:00', local_date: '2025-12-31', time_precision: 'instant', timezone: null }],
    ['the date-TBD flag invalidates a present localDate', { start: { localDate: '2025-10-03', dateTBD: true } }, { starts_at: null, local_date: null, time_precision: 'unknown', timezone: null }],
    ['the date-TBA flag invalidates a present localDate', { start: { localDate: '2025-10-03', dateTBA: true } }, { starts_at: null, local_date: null, time_precision: 'unknown', timezone: null }],
    ['a TBA status code invalidates a present localDate', { start: { localDate: '2025-10-03' }, status: { code: 'TBA' } }, { starts_at: null, local_date: null, time_precision: 'unknown', timezone: null }],
    ['a TBD status code invalidates a present localDate', { start: { localDate: '2025-10-03' }, status: { code: ' tbd ' } }, { starts_at: null, local_date: null, time_precision: 'unknown', timezone: null }],
    ['an invalid leap localDate beside a valid instant', { start: { localDate: '2025-02-29', dateTime: '2025-02-28T20:00:00-05:00' } }, { starts_at: '2025-02-28T20:00:00-05:00', local_date: null, time_precision: 'instant', timezone: null }],
    ['a valid leap localDate alone', { start: { localDate: '2024-02-29' } }, { starts_at: null, local_date: '2024-02-29', time_precision: 'date', timezone: null }],
    ['a numeric localDate', { start: { localDate: 12345, dateTime: '2025-06-01T19:30:00-04:00' } }, { starts_at: '2025-06-01T19:30:00-04:00', local_date: null, time_precision: 'instant', timezone: null }],
    ['an empty localDate', { start: { localDate: '', dateTime: '2025-06-01T19:30:00-04:00' } }, { starts_at: '2025-06-01T19:30:00-04:00', local_date: null, time_precision: 'instant', timezone: null }],
    ['conflicting instant and local date, both kept verbatim', { start: { localDate: '2025-07-14', dateTime: '2025-07-15T22:00:00-04:00' } }, { starts_at: '2025-07-15T22:00:00-04:00', local_date: '2025-07-14', time_precision: 'instant', timezone: null }]
  ] as const)('maps %s', async (_label, dates, expected) => {
    expect(await timingOf(dates)).toEqual(expected);
  });

  it('maps a row with no dates container to unknown timing', async () => {
    expect(await timingOf()).toEqual({ starts_at: null, local_date: null, time_precision: 'unknown', timezone: null });
  });

  it('reports the same timing fields through fetch as through search', async () => {
    const dates = { start: { localDate: '2025-09-12', timeTBA: true, dateTBD: false, dateTBA: false }, timezone: 'Europe/Berlin', status: { code: 'onsale' } };
    const searched = (await stubBackend(searchPayload([row('d1', dates)])).search(searchInput, signal())).events[0]!;
    const fetched = await stubBackend(row('d1', dates)).fetch(eventsFetchInputSchema.parse({ id: 'd1' }), signal());
    expect(fetched).not.toBeNull();
    eventAvailabilitySchema.parse(fetched);
    expect(fetched).toMatchObject({ id: 'd1', starts_at: searched.starts_at, local_date: searched.local_date, time_precision: searched.time_precision, timezone: searched.timezone });
  });
});

describe('eventAvailabilitySchema timing consistency (#282)', () => {
  const base = {
    provider: 'ticketmaster', id: 'd1', url: 'https://example.com/events/d1', name: 'Synthetic Timing',
    starts_at: null, timezone: null, status: 'on_sale',
    price_min: null, price_max: null, currency: null, venue: null, location: null,
    on_sale_start: null, on_sale_end: null, classifications: [], images: []
  };
  it.each([
    ['instant precision without an instant', { time_precision: 'instant' }],
    ['date precision with an instant present', { starts_at: '2025-06-01T19:30:00Z', local_date: '2025-06-01', time_precision: 'date' }],
    ['date precision with a null local_date', { local_date: null, time_precision: 'date' }],
    ['unknown precision with an instant present', { starts_at: '2025-06-01T19:30:00Z', time_precision: 'unknown' }],
    ['unknown precision with a confirmed local_date', { local_date: '2025-06-01', time_precision: 'unknown' }],
    ['an invalid leap local_date', { local_date: '2025-02-29', time_precision: 'date' }]
  ])('refuses %s', (_label, extra) => {
    expect(eventAvailabilitySchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });
  it('accepts a legacy record omitting both timing fields', () => {
    expect(eventAvailabilitySchema.safeParse(base).success).toBe(true);
  });
  it('accepts consistent timing records, including a local date that disagrees with the instant day', () => {
    expect(eventAvailabilitySchema.safeParse({ ...base, starts_at: '2025-06-01T19:30:00Z', local_date: '2025-06-01', time_precision: 'instant' }).success).toBe(true);
    expect(eventAvailabilitySchema.safeParse({ ...base, local_date: '2025-09-12', time_precision: 'date' }).success).toBe(true);
    expect(eventAvailabilitySchema.safeParse({ ...base, starts_at: '2025-07-15T02:00:00Z', local_date: '2025-07-14', time_precision: 'instant' }).success).toBe(true);
  });
});

describe('TicketmasterEventsBackend price range bound validation (#367)', () => {
  const malformed = { code: 'UPSTREAM_ERROR', message: 'The Ticketmaster event carried a malformed price range bound.' };
  const row = (priceRanges: unknown) => ({ id: 'b1', name: 'Synthetic Bound', url: 'https://www.ticketmaster.com/event/b1', priceRanges });
  const searched = (priceRanges: unknown) => stubBackend(searchPayload([row(priceRanges)])).search(searchInput, signal());
  const fetched = (priceRanges: unknown) => stubBackend(row(priceRanges)).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal());

  it.each([
    [25.5, 25.5],
    [95, 95],
    [0, 0],
    ['25.5', 25.5],
    ['95', 95],
    ['0', 0],
    ['0.0', 0],
    ['0.00', 0],
    ['00.00', 0]
  ])('maps the bound %o to %o', async (bound, expected) => {
    const ranges = [{ currency: 'USD', min: bound, max: bound }];
    expect((await searched(ranges)).events[0]).toMatchObject({ price_min: expected, price_max: expected, currency: 'USD' });
    expect(await fetched(ranges)).toMatchObject({ price_min: expected, price_max: expected, currency: 'USD' });
  });

  it.each([
    ['a hex-looking string', '0x10'],
    ['a non-numeric string', 'abc'],
    ['a signed string', '-5'],
    ['an exponent string', '1e3'],
    ['a trailing-dot string', '12.'],
    ['a padded string', ' 12.50 '],
    ['a grouped string', '1,000.00'],
    ['a negative number', -5],
    ['a boolean', true],
    ['an array', []],
    ['an object', {}],
    ['an underflowing decimal', `0.${'0'.repeat(323)}1`]
  ])('refuses the event when a bound carries %s', async (_label, bound) => {
    await expect(searched([{ currency: 'USD', min: bound }])).rejects.toMatchObject(malformed);
    await expect(fetched([{ currency: 'USD', min: bound }])).rejects.toMatchObject(malformed);
  });

  it('refuses the event when the max bound carries a malformed amount', async () => {
    await expect(searched([{ currency: 'USD', min: 10, max: '0x10' }])).rejects.toMatchObject(malformed);
    await expect(fetched([{ currency: 'USD', min: 10, max: '0x10' }])).rejects.toMatchObject(malformed);
  });

  it.each([
    ['an absent bound', undefined],
    ['a null bound', null],
    ['an empty string bound', ''],
    ['a whitespace-only bound', '   ']
  ])('keeps %s stating no bound', async (_label, bound) => {
    const ranges = [{ currency: 'USD', min: bound, max: 50 }];
    expect((await searched(ranges)).events[0]).toMatchObject({ price_min: null, price_max: 50, currency: 'USD' });
    expect(await fetched(ranges)).toMatchObject({ price_min: null, price_max: 50, currency: 'USD' });
  });

  it('refuses the event when a later currency-carrying range carries a malformed bound', async () => {
    const ranges = [{ currency: 'USD', min: 10, max: 20 }, { currency: 'EUR', min: '0x10' }];
    await expect(searched(ranges)).rejects.toMatchObject(malformed);
    await expect(fetched(ranges)).rejects.toMatchObject(malformed);
  });

  it('takes the first range that states a bound and keeps a later usable range out', async () => {
    const ranges = [{ currency: 'USD', min: 10, max: 20 }, { currency: 'EUR', min: 30, max: 40 }];
    expect((await searched(ranges)).events[0]).toMatchObject({ price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('skips a range that states no bound and takes the next range that does', async () => {
    const ranges = [{ currency: 'USD' }, { currency: 'EUR', min: 5, max: 7 }];
    expect((await searched(ranges)).events[0]).toMatchObject({ price_min: 5, price_max: 7, currency: 'EUR' });
  });

  it('ignores a malformed bound in a range that carries no currency', async () => {
    const ranges = [{ min: '0x10', max: 20 }, { currency: 'USD', min: 10, max: 20 }];
    expect((await searched(ranges)).events[0]).toMatchObject({ price_min: 10, price_max: 20, currency: 'USD' });
  });

  const rawUnderflow = { code: 'UPSTREAM_ERROR', message: 'The Ticketmaster response carried a number that underflowed to zero.' };
  // A raw body keeps the provider's own numeric token: `1e-400` decodes to +0 and `-1e-400` to -0.
  const rawBackend = (body: string) => new TicketmasterEventsBackend({
    apiKey: 'synthetic',
    fetchImpl: async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
  });

  it.each([
    ['a positive underflow', '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"max":50}]}]}}'],
    ['a negative underflow', '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":50,"max":-1e-400}]}]}}']
  ])('refuses a raw search body carrying %s', async (_label, body) => {
    await expect(rawBackend(body).search(searchInput, signal())).rejects.toMatchObject(rawUnderflow);
  });

  it.each([
    ['a positive underflow', '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400}]}'],
    ['a negative underflow', '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":-1e-400}]}']
  ])('refuses a raw fetch body carrying %s', async (_label, body) => {
    await expect(rawBackend(body).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).rejects.toMatchObject(rawUnderflow);
  });

  it('keeps a raw genuine zero bound through the audit', async () => {
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":0,"max":0.000}]}]}}';
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 0, price_max: 0, currency: 'USD' });
  });

  it('does not audit digits that sit inside a string', async () => {
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic 1e-400 night","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}';
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('maps an exponent-form zero bound to a genuine zero instead of refusing it', async () => {
    // `0e-400` states exactly zero: only the significand states an amount, so the
    // exponent's digits must not mark it as underflow.
    const searchBody = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":0e-400,"max":50}]}]}}';
    expect((await rawBackend(searchBody).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 0, price_max: 50, currency: 'USD' });
    const fetchBody = '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":-0e-400}]}';
    expect(await rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ price_min: 0, currency: 'USD' });
  });

  it('does not fail the search for an underflowed bound in a row past the caller limit', async () => {
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]},{"id":"b2","name":"Synthetic Under","url":"https://www.ticketmaster.com/event/b2","priceRanges":[{"currency":"USD","min":1e-400}]}]}}';
    const page = await rawBackend(body).search(eventsSearchInputSchema.parse({ query: 'synthetic', limit: 1 }), signal());
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
    // Examined at the limit, the same row is refused, so the limit is what scopes the refusal.
    await expect(rawBackend(body).search(eventsSearchInputSchema.parse({ query: 'synthetic', limit: 2 }), signal())).rejects.toMatchObject(rawUnderflow);
  });

  it('ignores an underflowed bound in a range that carries no currency', async () => {
    const body = '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"min":1e-400,"max":20}]}';
    expect(await rawBackend(body).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ id: 'b1', price_min: null, price_max: null, currency: null });
  });

  it('refuses a raw body whose ignored field carries an invalid number token', async () => {
    // `01e-400` is not valid JSON. The decoder must reject the body, never rewrite the token
    // into a shape that parses where the original decoder refused.
    const invalid = { code: 'UPSTREAM_ERROR', message: 'The Ticketmaster request failed.' };
    const searchBody = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","scores":[01e-400],"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}';
    await expect(rawBackend(searchBody).search(searchInput, signal())).rejects.toMatchObject(invalid);
    const fetchBody = '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","scores":[01e-400]}';
    await expect(rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).rejects.toMatchObject(invalid);
  });

  it('refuses a raw response over the byte cap with a typed error on search and fetch', async () => {
    // A large-but-constructible body must be refused whole before decode or audit, never
    // partially served and never an unbounded audit pass (#367).
    const oversized = `{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":"${'x'.repeat(2 * 1024 * 1024)}"}`;
    const tooLarge = { code: 'UPSTREAM_ERROR', message: 'The Ticketmaster response exceeded the maximum allowed size.' };
    await expect(rawBackend(oversized).search(searchInput, signal())).rejects.toMatchObject(tooLarge);
    await expect(rawBackend(oversized).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).rejects.toMatchObject(tooLarge);
  });

  it('serves a valid large response under the byte cap', async () => {
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"notes":"${'x'.repeat(512 * 1024)}"}]}}`;
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('audits a response whose ignored field is packed with empty containers', async () => {
    // 690,000 empty arrays fit under the byte cap and carry no audited token: the audit skips
    // them without retaining bookkeeping, so a container-packed body cannot turn into hundreds of
    // megabytes of transient allocation, and the event still maps (#367).
    const filler = '[' + '[],'.repeat(689_999) + '[]]';
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":${filler}}]}}`;
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('still refuses an underflowed bound in a response packed with empty containers', async () => {
    // Skipping irrelevant containers must not skip the tokens that matter: the same packed body
    // with an underflowed examined bound still marks and refuses (#367).
    const filler = '[' + '[],'.repeat(689_999) + '[]]';
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"max":20}],"filler":${filler}}]}}`;
    await expect(rawBackend(body).search(searchInput, signal())).rejects.toMatchObject(rawUnderflow);
  });

  it('serves a deeply nested ignored field even at depths no examined path can reach', async () => {
    // 100,000 nesting levels fit under the byte cap at 2 bytes per level. The mapper cannot read
    // this deep, so the audit consumes the subtree without per-level frames and the event still
    // maps — an irrelevant depth can neither grow the audit nor fail the result (#367).
    const filler = '['.repeat(99_990) + '{"min":1e-400}' + ']'.repeat(99_990);
    const searchBody = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":${filler}}]}}`;
    expect((await rawBackend(searchBody).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
    const fetchBody = `{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":${filler}}`;
    expect(await rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('does not fail when a discarded deep priceRanges subtree alone crosses the structural budget', async () => {
    // The first priceRanges nests 100,000 levels — far past any per-level budget — and a later
    // duplicate key overwrites it, so JSON.parse keeps only the valid array and the mapper never
    // reads the deep content: discarded content alone can never exhaust an audit budget or fail
    // the result on either path (#367).
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const searchBody = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${deep}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}`;
    expect(searchBody.length).toBeLessThan(2 * 1024 * 1024);
    expect((await rawBackend(searchBody).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20, currency: 'USD' });
    const fetchBody = `{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${deep}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}`;
    expect(fetchBody.length).toBeLessThan(2 * 1024 * 1024);
    expect(await rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ id: 'b1', price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('serves a response whose ignored fields pack deep sibling branches with underflow tokens', async () => {
    // Bookkeeping is scoped to the mapper's examined paths, so tokens under a never-read field
    // allocate nothing at all: two branches that would each hold a 40,000-frame descent chain are
    // skipped framelessly and the event maps (#367).
    const branch = '['.repeat(40_000) + '{"min":1e-400}' + ']'.repeat(40_000);
    const filler = `[${branch},${branch}]`;
    const searchBody = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":${filler}}]}}`;
    expect((await rawBackend(searchBody).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
    const fetchBody = `{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}],"filler":${filler}}`;
    expect(await rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('does not fail on underflowed currency-less ranges past the retained-frame budget', async () => {
    // The mapper skips ranges that carry no currency, so their bounds cannot enter the audit's
    // bookkeeping: an examined event packed with more currency-less underflowed ranges than the
    // retained-frame budget maps exactly like the same body with genuine zeroes (#367).
    const junk = Array.from({ length: 66_000 }, () => '{"min":1e-400}').join(',');
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20},${junk}]}]}}`;
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('does not fail on underflowed bounds in rows past the caller limit past the retained-frame budget', async () => {
    // The mapper maps events until it holds the caller's limit, so rows beyond it cannot enter the
    // audit's bookkeeping either: one examined row followed by three times as many rows as the
    // retained-frame budget would need, each carrying an underflowed currency-bearing range,
    // still maps the examined row (#367). The rows are unmappable on purpose: nothing may map,
    // mark, or refuse them.
    const junk = Array.from({ length: 22_000 }, () => '{"priceRanges":[{"currency":"USD","min":1e-400}]}').join(',');
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]},${junk}]}}`;
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    const page = await rawBackend(body).search(eventsSearchInputSchema.parse({ query: 'synthetic', limit: 1 }), signal());
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'b1', price_min: 10 });
  });

  it('refuses a search whose page container underflows instead of succeeding without coverage', async () => {
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]}]},"page":1e-400}';
    await expect(rawBackend(body).search(searchInput, signal()))
      .rejects.toMatchObject({ code: 'UPSTREAM_ERROR', message: 'The Ticketmaster search response carried unrecognized page metadata.' });
  });

  it('refuses a search whose page metadata count underflows', async () => {
    // An underflowed count is never a verified zero: with events it is drift, and an empty page
    // never resolves to a verified empty success on an underflowed total.
    const withEvents = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]}]},"page":{"size":10,"totalElements":1e-400,"totalPages":1,"number":0}}';
    await expect(rawBackend(withEvents).search(searchInput, signal())).rejects.toMatchObject(rawUnderflow);
    const empty = '{"page":{"size":10,"totalElements":1e-400,"totalPages":0,"number":0}}';
    await expect(rawBackend(empty).search(searchInput, signal())).rejects.toMatchObject(rawUnderflow);
  });

  it('keeps the surviving occurrence of a duplicated bound instead of refusing it', async () => {
    // JSON.parse keeps the last duplicate key, so the range states min 25. The earlier underflowing
    // token states no surviving amount and must not mark the bound the mapper actually reads.
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"min":25,"max":50}]}]}}';
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 25, price_max: 50, currency: 'USD' });
  });

  it('refuses a duplicated bound whose surviving occurrence is the underflow', async () => {
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":25,"min":1e-400,"max":50}]}]}}';
    await expect(rawBackend(body).search(searchInput, signal())).rejects.toMatchObject(rawUnderflow);
  });

  it('does not refuse a bound whose underflow is overwritten by a genuine zero', async () => {
    // The surviving occurrence states a plain zero, so there is no underflow to refuse.
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"min":0,"max":50}]}]}}';
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 0, price_max: 50, currency: 'USD' });
  });

  it('keeps the surviving priceRanges container when a duplicated key overwrites an enclosing object', async () => {
    // The first priceRanges array is discarded by JSON.parse; its underflowed bound states no
    // surviving amount and must not mark the bounds of the array that is actually read.
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"max":99}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}';
    expect((await rawBackend(body).search(searchInput, signal())).events[0]).toMatchObject({ price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('does not fail when a discarded duplicate array exhausts the retained-frame budget', async () => {
    // The discarded first array carries more currency-bearing underflowed ranges than the
    // retained-frame budget allows; the surviving array is valid, so the same guarantee that
    // ignores a bound the mapper never reads must serve this body on both paths (#367).
    const junk = Array.from({ length: 65_600 }, () => '{"currency":"U","min":1e-400}').join(',');
    const searchBody = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${junk}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}`;
    expect(searchBody.length).toBeLessThan(2 * 1024 * 1024);
    expect((await rawBackend(searchBody).search(searchInput, signal())).events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20, currency: 'USD' });
    const fetchBody = `{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${junk}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}`;
    expect(fetchBody.length).toBeLessThan(2 * 1024 * 1024);
    expect(await rawBackend(fetchBody).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ id: 'b1', price_min: 10, price_max: 20, currency: 'USD' });
  });

  it('keeps the surviving occurrence of a duplicated bound on the fetch path', async () => {
    const body = '{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":1e-400,"min":25,"max":50}]}';
    expect(await rawBackend(body).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal())).toMatchObject({ price_min: 25, price_max: 50, currency: 'USD' });
  });

  it('keeps the event when a duplicated ignored field is overwritten with null after nested containers', async () => {
    // JSON.parse keeps null for `details`, so the first occurrence's subtree is discarded. The
    // scan never dereferences the decoded payload while walking, so descending into that
    // discarded subtree cannot crash the audit (#367).
    const event = '"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","details":{"attractions":[{"id":"a1"}]},"details":null,"priceRanges":[{"currency":"USD","min":10,"max":20}]';
    expect((await rawBackend(`{"_embedded":{"events":[{${event}}]}}`).search(searchInput, signal())).events[0])
      .toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
    expect(await rawBackend(`{${event}}`).fetch(eventsFetchInputSchema.parse({ id: 'b1' }), signal()))
      .toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('keeps the event when an overwritten ignored subtree changes container shape', async () => {
    // The discarded occurrence is a nested object while the survivor is an array: the audit must
    // resolve mirrors only along surviving descents and never replay the discarded shape (#367).
    const event = '"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","nested":{"deep":{"deeper":[1e-400]},"meta":{"min":1e-400}},"nested":[[1,2]],"priceRanges":[{"currency":"USD","min":10,"max":20}]';
    const page = await rawBackend(`{"_embedded":{"events":[{${event}}]}}`).search(searchInput, signal());
    expect(page.events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('scans a deeply nested ignored field without exhausting the call stack', async () => {
    // A valid event carrying a deeply nested ignored field must not turn into UPSTREAM_ERROR: the
    // underflow scan walks the body on an explicit frame stack, not the call stack (#367).
    const depth = 20_000;
    const nested = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","nested":${nested}}]}}`;
    const page = await rawBackend(body).search(searchInput, signal());
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'b1' });
  });

  it('keeps the event valid when a deeply nested ignored field underflows at every level', async () => {
    // The audit records only the object-member keys the mapper consults, so underflows in a
    // deeply nested ignored field never produce a mark (#367).
    const depth = 20_000;
    const nested = '{"x":1e-400,"n":'.repeat(depth) + '0' + '}'.repeat(depth);
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","nested":${nested},"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}`;
    const page = await rawBackend(body).search(searchInput, signal());
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
  });

  it('keeps the audit linear when a deeply nested ignored field repeats an audited key', async () => {
    // `number` is an audited key, so every nesting level records a token; the validity pass still
    // marks in one linear sweep, so a megabyte-scale body cannot block the event loop (#367).
    // The bound catches the quadratic chain-and-path replay this replaces: that pass needed
    // ~33s for this body, while the linear audit finishes in well under a second.
    const depth = 40_000;
    const nested = '{"number":1e-400,"next":'.repeat(depth) + '0' + '}'.repeat(depth);
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","nested":${nested},"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}`;
    const started = process.hrtime.bigint();
    const page = await rawBackend(body).search(searchInput, signal());
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ id: 'b1', price_min: 10, price_max: 20 });
    expect(elapsedMs).toBeLessThan(5_000);
  }, 30_000);

  it('refuses nothing when a duplicated page container hides the underflow in its discarded first occurrence', async () => {
    // JSON.parse keeps the last `page`, so the underflowed count sits in a discarded subtree and
    // must never mark the metadata the mapper actually reads (#367).
    const body = '{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[{"currency":"USD","min":10,"max":20}]}]},"page":{"size":1e-400,"totalElements":1,"totalPages":1,"number":0},"page":{"size":10,"totalElements":1,"totalPages":1,"number":0}}';
    const page = await rawBackend(body).search(searchInput, signal());
    expect(page.events).toHaveLength(1);
    expect(page.coverage).toMatchObject({ page: 0, page_size: 10, total_results: 1, total_pages: 1, has_more: false });
  });
});

