import { describe, expect, it } from 'vitest';
import { TicketmasterAuditBudgetError, TicketmasterClient, TicketmasterHttpError, TicketmasterResponseTooLargeError } from '../src/ticketmaster.js';

const options = { apiKey: 'synthetic-api-key', baseUrl: 'http://localhost' };
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const MAX_BODY_BYTES = 2 * 1024 * 1024; // keeps step with MAX_RESPONSE_BYTES in src/ticketmaster.ts
const padToJson = (total: number) => {
  const shell = '{"id":"synthetic","filler":""}';
  return `{"id":"synthetic","filler":"${'x'.repeat(total - shell.length)}"}`;
};

describe('TicketmasterClient', () => {
  it('sends the Discovery query parameters without an Authorization header and uses local-time bounds for date-only inputs', async () => {
    let seenUrl = '';
    let seenHeaders: Headers | undefined;
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('synthetic jazz', { city: 'Portland', startDate: '2025-06-01', endDate: '2025-06-30', limit: 5 });
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/discovery/v2/events.json');
    expect(url.searchParams.get('apikey')).toBe('synthetic-api-key');
    expect(url.searchParams.get('keyword')).toBe('synthetic jazz');
    expect(url.searchParams.get('size')).toBe('5');
    expect(url.searchParams.get('city')).toBe('Portland');
    // Calendar dates map onto the provider's documented local-time filter (`localStartDateTime` /
    // `localEndDateTime`); the bare `T00:00:00` is intentional — no `Z` suffix, interpreted in
    // the event's local timezone — so a 20:00 show in Calgary on 2025-06-30 is not excluded by
    // `endDate=2025-06-30`. Mapping onto `startDateTime`/`endDateTime` instead would treat the
    // bounds as UTC instants and silently drop late-evening shows on the last day while
    // admitting events from the previous local day.
    expect(url.searchParams.get('localStartDateTime')).toBe('2025-06-01T00:00:00');
    expect(url.searchParams.get('localEndDateTime')).toBe('2025-06-30T23:59:59');
    expect(url.searchParams.has('startDateTime')).toBe(false);
    expect(url.searchParams.has('endDateTime')).toBe(false);
    expect(seenHeaders?.has('authorization')).toBe(false);
  });

  it('omits the local-time bounds when only one calendar date is supplied', async () => {
    const seenUrls: string[] = [];
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => {
      seenUrls.push(String(input));
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('synthetic', { startDate: '2025-06-01', limit: 5 });
    const onlyStart = new URL(seenUrls[0]!);
    expect(onlyStart.searchParams.get('localStartDateTime')).toBe('2025-06-01T00:00:00');
    expect(onlyStart.searchParams.has('localEndDateTime')).toBe(false);
    await client.searchEvents('synthetic', { endDate: '2025-06-30', limit: 5 });
    const onlyEnd = new URL(seenUrls[1]!);
    expect(onlyEnd.searchParams.has('localStartDateTime')).toBe(false);
    expect(onlyEnd.searchParams.get('localEndDateTime')).toBe('2025-06-30T23:59:59');
  });

  it('maps the region, classification, and sort options to the documented Discovery parameter names', async () => {
    let seenUrl = '';
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => {
      seenUrl = String(input);
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('calgary stampede', {
      city: 'Calgary', countryCode: 'CA', stateCode: 'AB', classificationName: 'Sports', sort: 'date,asc', limit: 10
    });
    const url = new URL(seenUrl);
    expect([...url.searchParams.entries()].sort()).toEqual([
      ['apikey', 'synthetic-api-key'],
      ['city', 'Calgary'],
      ['classificationName', 'Sports'],
      ['countryCode', 'CA'],
      ['keyword', 'calgary stampede'],
      ['size', '10'],
      ['sort', 'date,asc'],
      ['stateCode', 'AB']
    ].sort());
    expect(url.searchParams.has('page')).toBe(false);
    expect(url.searchParams.has('localStartDateTime')).toBe(false);
    expect(url.searchParams.has('localEndDateTime')).toBe(false);
  });

  it('keeps same-named city searches distinguishable and omits region fields when unset', async () => {
    const seenUrls: string[] = [];
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => {
      seenUrls.push(String(input));
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('calgary stampede', {
      city: 'Calgary', countryCode: 'CA', stateCode: 'AB', classificationName: 'Sports', sort: 'date,asc', limit: 10
    });
    await client.searchEvents('calgary stampede', { city: 'Calgary', limit: 10 });
    const regionScoped = new URL(seenUrls[0]!);
    const plain = new URL(seenUrls[1]!);
    expect([...plain.searchParams.entries()].sort()).toEqual([
      ['apikey', 'synthetic-api-key'],
      ['city', 'Calgary'],
      ['keyword', 'calgary stampede'],
      ['size', '10']
    ].sort());
    expect(regionScoped.searchParams.get('countryCode')).toBe('CA');
    expect(regionScoped.searchParams.get('stateCode')).toBe('AB');
    expect(plain.searchParams.has('countryCode')).toBe(false);
    expect(plain.searchParams.has('stateCode')).toBe(false);
  });

  it('forwards the 0-based page index including zero', async () => {
    const seenUrls: string[] = [];
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => {
      seenUrls.push(String(input));
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('synthetic', { limit: 5, pageIndex: 2 });
    expect(new URL(seenUrls[0]!).searchParams.get('page')).toBe('2');
    await client.searchEvents('synthetic', { limit: 5, pageIndex: 0 });
    const zeroPage = new URL(seenUrls[1]!);
    expect(zeroPage.searchParams.has('page')).toBe(true);
    expect(zeroPage.searchParams.get('page')).toBe('0');
  });

  it('omits the new Discovery parameters when none of the new options are set', async () => {
    let seenUrl = '';
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => {
      seenUrl = String(input);
      return ok({ _embedded: { events: [] } });
    } });
    await client.searchEvents('synthetic', { city: 'Portland', limit: 5 });
    const url = new URL(seenUrl);
    for (const param of ['countryCode', 'stateCode', 'classificationName', 'sort', 'page']) {
      expect(url.searchParams.has(param)).toBe(false);
    }
  });

  it('fetches an event by URL-encoded id with the api key', async () => {
    let seenUrl = '';
    const client = new TicketmasterClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ id: 'synthetic' }); } });
    await client.getEvent('abc/def');
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/discovery/v2/events/abc%2Fdef.json');
    expect(url.searchParams.get('apikey')).toBe('synthetic-api-key');
  });

  it('decodes a valid response at the byte cap', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(padToJson(MAX_BODY_BYTES), { status: 200 }) });
    const { payload } = await client.getEvent('synthetic');
    expect(payload).toMatchObject({ id: 'synthetic' });
  });

  it('refuses a response one byte over the cap before decoding it', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(padToJson(MAX_BODY_BYTES + 1), { status: 200 }) });
    await expect(client.getEvent('synthetic')).rejects.toBeInstanceOf(TicketmasterResponseTooLargeError);
  });

  it('cancels a stream that crosses the cap when the declared length lies', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x7b)); },
      cancel() { cancelled = true; }
    });
    // No content-length header, so only the count over the chunks can enforce the cap (#367).
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.getEvent('synthetic')).rejects.toBeInstanceOf(TicketmasterResponseTooLargeError);
    expect(cancelled).toBe(true);
  });

  it('cancels an over-length declared body without streaming it', async () => {
    let cancelled = false;
    let produced = 0;
    // Chunk counts tell the two cap paths apart: the declared-length refusal stops after the
    // stream's first pull, while the streamed refusal needs 2 MiB of chunks to trigger (#367).
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { produced += 1; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; }
    });
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }) });
    await expect(client.getEvent('synthetic')).rejects.toBeInstanceOf(TicketmasterResponseTooLargeError);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(64);
  });

  it('refuses an over-length declared body when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({ cancel() { return Promise.reject(new Error('synthetic cancel failure')); } });
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_BODY_BYTES + 1) } }) });
    await expect(client.getEvent('synthetic')).rejects.toBeInstanceOf(TicketmasterResponseTooLargeError);
  });

  it('refuses a stream that crossed the cap when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x7b)); },
      cancel() { return Promise.reject(new Error('synthetic cancel failure')); }
    });
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.getEvent('synthetic')).rejects.toBeInstanceOf(TicketmasterResponseTooLargeError);
  });

  it('decodes a deeply nested irrelevant body without a structural refusal', async () => {
    // 100,000 nesting levels fit under the byte cap at 2 bytes per level. The audit never reads
    // this shape, and off-path subtrees allocate nothing per level, so depth alone can neither
    // grow the audit nor fail the decode (#367).
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(deep, { status: 200 }) });
    const { payload } = await client.getEvent('synthetic');
    let depth = 0;
    let cursor: unknown = payload;
    while (Array.isArray(cursor)) { depth += 1; cursor = cursor[0]; }
    expect(depth).toBe(100_000);
  });

  it('audits a fetch whose first priceRanges is deep content a duplicate key overwrites', async () => {
    // The deep first occurrence crosses any plausible structural budget, but JSON.parse keeps
    // only the valid second one: discarded content alone can never exhaust an audit budget or
    // refuse the body (#367).
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const body = `{"priceRanges":[${deep}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}`;
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(body, { status: 200 }) });
    const { payload } = await client.getEvent('synthetic');
    expect((payload as { priceRanges: unknown[] }).priceRanges).toEqual([{ currency: 'USD', min: 10, max: 20 }]);
  });

  it('audits ignored deep sibling branches without retaining their frames', async () => {
    // Bookkeeping is scoped to the mapper's examined paths, so an ignored field's deep branches
    // keep no frames at all: two branches that would each retain a 40,000-frame chain under a
    // path-blind audit stay entirely out of the retained budget here (#367).
    const branch = '['.repeat(40_000) + '{"min":1e-400}' + ']'.repeat(40_000);
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(`{"a":${branch},"b":${branch}}`, { status: 200 }) });
    const { payload } = await client.getEvent('synthetic');
    expect(payload).toMatchObject({ a: expect.anything(), b: expect.anything() });
  });

  it('refuses a search whose examined underflowed ranges cross the retained-frame budget', async () => {
    // Retention is scoped, but the budget still bounds drifted examined content: an examined
    // event's currency-carrying underflowed ranges each retain their range frame, and a single
    // range the mapper reads would already refuse the event (#367).
    const ranges = ['{"currency":"USD","min":10,"max":20}', ...Array.from({ length: 65_600 }, () => '{"currency":"U","min":1e-400}')].join(',');
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${ranges}]}]}}`;
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(body, { status: 200 }) });
    await expect(client.searchEvents('synthetic', { limit: 1 })).rejects.toBeInstanceOf(TicketmasterAuditBudgetError);
  });

  it('does not fail when a discarded duplicate array exhausts the retained-frame budget', async () => {
    // The first priceRanges is overwritten, so JSON.parse keeps only the short valid one and the
    // mapper never reads the junk array's bounds: the budget must not refuse a body whose
    // retained-but-discarded occurrences alone cross it (#367).
    const junk = Array.from({ length: 65_600 }, () => '{"currency":"U","min":1e-400}').join(',');
    const body = `{"_embedded":{"events":[{"id":"b1","name":"Synthetic Bound","url":"https://www.ticketmaster.com/event/b1","priceRanges":[${junk}],"priceRanges":[{"currency":"USD","min":10,"max":20}]}]}}`;
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(body, { status: 200 }) });
    const { payload } = await client.searchEvents('synthetic', { limit: 1 });
    expect((payload as { _embedded: { events: { priceRanges: unknown[] }[] } })._embedded.events[0]!.priceRanges).toEqual([{ currency: 'USD', min: 10, max: 20 }]);
  });

  it('exposes a 401 as a typed HTTP error', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 401 }) });
    await expect(client.searchEvents('synthetic', { limit: 1 })).rejects.toMatchObject({ name: 'TicketmasterHttpError', status: 401 });
  });

  it('consumes the error response body before throwing so the connection is released', async () => {
    let errorResponse: Response | undefined;
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => {
      errorResponse = new Response('synthetic upstream failure', { status: 503, headers: { 'retry-after': '7' } });
      return errorResponse;
    } });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ name: 'TicketmasterHttpError', status: 503, retryAfter: 7 });
    // An undrained error body pins the keep-alive socket until GC (#258); bodyUsed proves
    // the error path read it.
    expect(errorResponse?.bodyUsed).toBe(true);
  });

  it('still throws the typed HTTP error when the error body itself fails', async () => {
    const broken = new ReadableStream({ start(controller) { controller.error(new Error('synthetic body failure')); } });
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response(broken, { status: 503 }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ name: 'TicketmasterHttpError', status: 503 });
  });

  it('preserves a numeric retry-after on 429', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '7' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: 7 });
  });

  it('treats a missing retry-after as no hint, not zero', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429 }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('truncates a malformed fractional retry-after to an integer', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '3.5' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: 3 });
  });

  it('treats a negative retry-after as no hint', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '-5' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a nonnumeric retry-after as no hint', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': 'later' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('drops a retry-after that is not a plain decimal delay', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '1e21' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('drops a retry-after beyond the safe integer range', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '9007199254740992' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a malformed-syntax retry-after as no hint', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '1e3' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('preserves a retry-after at the maximum safe integer', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '9007199254740991' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: 9007199254740991 });
  });

  it('treats a blank retry-after as no hint, not zero', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a whitespace-only retry-after as no hint, not zero', async () => {
    const client = new TicketmasterClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '   ' } }) });
    await expect(client.getEvent('synthetic')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('validates the API key and restricts the credential destination', () => {
    expect(() => new TicketmasterClient({ ...options, apiKey: '  ' })).toThrow(TypeError);
    expect(() => new TicketmasterClient({ ...options, apiKey: '' })).toThrow(TypeError);
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'https://app.ticketmaster.com' })).not.toThrow();
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'http://127.0.0.1:4123' })).not.toThrow();
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'http://localhost:4123' })).not.toThrow();
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'http://[::1]:4123' })).not.toThrow();
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'https://evil.example.com' })).toThrow(TypeError);
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'http://app.ticketmaster.com' })).toThrow(TypeError);
    expect(() => new TicketmasterClient({ ...options, baseUrl: 'https://user:pass@app.ticketmaster.com' })).toThrow(TypeError);
    expect(TicketmasterHttpError).toBeDefined();
  });
});
