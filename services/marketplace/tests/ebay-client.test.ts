import { describe, expect, it } from 'vitest';
import { EbayClient, EbayHttpError, EbayResponseTooLargeError, buildEndUserContextHeader, validateEbayDeliveryDestination, type EbayDeliveryDestination } from '../src/ebay.js';

const options = { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', baseUrl: 'http://localhost' };
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024; // keeps step with MAX_API_RESPONSE_BYTES in src/ebay.ts
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024; // keeps step with MAX_TOKEN_RESPONSE_BYTES in src/ebay.ts
const padToJson = (total: number) => {
  const shell = '{"id":"synthetic","filler":""}';
  return `{"id":"synthetic","filler":"${'x'.repeat(total - shell.length)}"}`;
};

describe('EbayClient', () => {
  it('caches an application token across calls', async () => {
    let tokenCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) { tokenCalls++; return ok({ access_token: 'synthetic', expires_in: 3600 }); }
      return ok({ itemSummaries: [] });
    } });
    await client.searchItems('synthetic', { limit: 2 });
    await client.getItemByLegacyId('123');
    expect(tokenCalls).toBe(1);
  });

  it('refreshes an expired token lazily', async () => {
    let tokenCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) { tokenCalls++; return ok({ access_token: `synthetic-${tokenCalls}`, expires_in: 1 }); }
      return ok({ itemSummaries: [] });
    } });
    await client.searchItems('synthetic', { limit: 1 });
    await client.searchItems('synthetic', { limit: 1 });
    expect(tokenCalls).toBe(2);
  });

  it('retries a 401 once with a refreshed token, then exposes AUTH mapping status', async () => {
    let tokenCalls = 0;
    let apiCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) { tokenCalls++; return ok({ access_token: `synthetic-${tokenCalls}`, expires_in: 3600 }); }
      apiCalls++;
      return new Response('', { status: 401 });
    } });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ name: 'EbayHttpError', status: 401 });
    expect(tokenCalls).toBe(2);
    expect(apiCalls).toBe(2);
  });

  it('consumes the API error response body before throwing so the connection is released', async () => {
    let errorResponse: Response | undefined;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      errorResponse = new Response('synthetic upstream failure', { status: 429, headers: { 'retry-after': '7' } });
      return errorResponse;
    } });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ name: 'EbayHttpError', status: 429, retryAfter: 7 });
    // An undrained error body pins the keep-alive socket until GC (#258); bodyUsed proves
    // the error path read it.
    expect(errorResponse?.bodyUsed).toBe(true);
  });

  it('still throws the typed HTTP error when the error body itself fails', async () => {
    const broken = new ReadableStream({ start(controller) { controller.error(new Error('synthetic body failure')); } });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      return new Response(broken, { status: 503 });
    } });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ name: 'EbayHttpError', status: 503 });
  });

  it('consumes the token exchange error body before throwing', async () => {
    let errorResponse: Response | undefined;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        errorResponse = new Response('{"error":"unauthorized_client"}', { status: 400 });
        return errorResponse;
      }
      return ok({ itemSummaries: [] });
    } });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ name: 'EbayHttpError', status: 400 });
    // The Basic-credential token exchange drops its failure response too; an undrained body
    // pins its socket exactly like an API failure (#258).
    expect(errorResponse?.bodyUsed).toBe(true);
  });

  it('consumes the discarded 401 body on the token-refresh retry path', async () => {
    const apiResponses: Response[] = [];
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      // Every API answer is a 401: the first is discarded on the retry path, the second throws.
      const response = new Response('expired token', { status: 401 });
      apiResponses.push(response);
      return response;
    } });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ name: 'EbayHttpError', status: 401 });
    // The retried-away 401 never throws, so it needs the same drain or it pins its socket.
    expect(apiResponses).toHaveLength(2);
    expect(apiResponses.every((response) => response.bodyUsed)).toBe(true);
  });

  it('abandons a token exchange stalled on the error body and recovers on a later call', async () => {
    let tokenCalls = 0;
    let drainStarted = false;
    const client = new EbayClient({ ...options, tokenRequestTimeoutMs: 100, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        // Headers say 503, the failure body never finishes: the exchange deadline has to
        // cover the error-body drain too, or the poisoned shared refresh would outlive every
        // later caller exactly like a stalled success body (#115).
        if (tokenCalls === 1) {
          // The body never produces or ends; `pull` records that the drain actually began
          // reading it, so the deadline raced a real in-flight body read.
          const stalled = new ReadableStream({ pull() { drainStarted = true; } });
          return new Response(stalled, { status: 503, headers: { 'retry-after': '5' } });
        }
        return ok({ access_token: 'synthetic-recovered', expires_in: 3600 });
      }
      return ok({ itemSummaries: [] });
    } });
    await expect(client.searchItems('synthetic', { limit: 1 })).rejects.toThrow(/timed out/);
    expect(tokenCalls).toBe(1);
    // The stall was in the failure body and the drain was already racing the deadline when
    // it fired — that is the window the fix has to keep covered.
    expect(drainStarted).toBe(true);
    // The poisoned in-flight promise was cleared: the next call performs a fresh OAuth fetch.
    await expect(client.searchItems('synthetic', { limit: 1 })).resolves.toBeDefined();
    expect(tokenCalls).toBe(2);
  });

  it('preserves numeric retry-after on 429', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '7' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: 7 });
  });

  it('treats a missing retry-after as no hint, not zero', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429 }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('truncates a malformed fractional retry-after to an integer', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '1.5' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: 1 });
  });

  it('treats a negative retry-after as no hint', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '-5' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a nonnumeric retry-after as no hint', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': 'later' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it.each(['+5', '1e3', '0x10', '-0'])('treats non-decimal numeric syntax %s as no hint', async (header) => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': header } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('parses a leading-zero decimal retry-after', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '007' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: 7 });
  });

  it('drops a retry-after beyond the safe integer range', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '1e21' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('preserves a retry-after at the maximum safe integer', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '9007199254740991' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: 9007199254740991 });
  });

  it('treats an HTTP-date retry-after as no hint', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a blank retry-after as no hint, not zero', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a whitespace-only retry-after as no hint, not zero', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '   ' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('parses a padded numeric retry-after, truncating the fraction', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 }) : new Response('', { status: 429, headers: { 'retry-after': '  2.5  ' } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toMatchObject({ status: 429, retryAfter: 2 });
  });

  it('shares one token refresh across concurrent callers', async () => {
    let tokenCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return ok({ access_token: 'synthetic', expires_in: 3600 });
      }
      return ok({ itemSummaries: [] });
    } });
    const calls = Array.from({ length: 4 }, () => client.searchItems('synthetic', { limit: 1 }));
    const results = await Promise.all(calls);
    expect(results).toHaveLength(4);
    expect(tokenCalls).toBe(1);
  });

  it('joins concurrent 401-triggered refreshes instead of stampeding the token endpoint', async () => {
    let tokenCalls = 0;
    let apiCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return ok({ access_token: `synthetic-${tokenCalls}`, expires_in: 3600 });
      }
      apiCalls++;
      return new Response('', { status: 401 });
    } });
    const attempts = Array.from({ length: 3 }, () => client.getItemByLegacyId('123'));
    await Promise.allSettled(attempts);
    // One initial token fetch plus exactly one shared refresh; every caller retried once.
    expect(tokenCalls).toBe(2);
    expect(apiCalls).toBeGreaterThanOrEqual(3);
  });

  it('lets one caller abort without failing waiters or losing the shared token', async () => {
    let tokenCalls = 0;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return ok({ access_token: 'synthetic', expires_in: 3600 });
      }
      return ok({ itemSummaries: [] });
    } });
    const aborter = new AbortController();
    const aborted = client.searchItems('synthetic', { limit: 1 }, aborter.signal);
    const patient = client.searchItems('synthetic', { limit: 1 });
    aborter.abort(new Error('cancel first caller'));
    await expect(aborted).rejects.toThrow('cancel first caller');
    await expect(patient).resolves.toBeDefined();
    // The shared refresh survived the abort and was cached — no second token fetch.
    expect(tokenCalls).toBe(1);
  });

  it('abandons a shared token refresh stalled on the response body and recovers on a later call', async () => {
    let tokenCalls = 0;
    let stalledResponse: Response | undefined;
    let bodyRead = false;
    const client = new EbayClient({ ...options, tokenRequestTimeoutMs: 100, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        // Headers arrive, the body never finishes: the bounded body read would hang forever on its own.
        if (tokenCalls === 1) {
          const response = new Response(new ReadableStream({ pull() { bodyRead = true; } }), { status: 200 });
          stalledResponse = response;
          return response;
        }
        return ok({ access_token: 'synthetic-recovered', expires_in: 3600 });
      }
      return ok({ itemSummaries: [] });
    } });
    await expect(client.searchItems('synthetic', { limit: 1 })).rejects.toThrow(/timed out/);
    expect(tokenCalls).toBe(1);
    // The stall was in the body, not in the headers: the response was received and its body
    // consumption started, which is exactly what the deadline has to cover.
    expect(stalledResponse?.status).toBe(200);
    expect(bodyRead).toBe(true);
    // The poisoned in-flight promise was cleared: the next call performs a fresh OAuth fetch.
    await expect(client.searchItems('synthetic', { limit: 1 })).resolves.toBeDefined();
    expect(tokenCalls).toBe(2);
  });

  it('releases joined waiters when the token fetch never returns headers, cancelling the underlying request', async () => {
    let tokenCalls = 0;
    let stalledSignal: AbortSignal | undefined;
    const client = new EbayClient({ ...options, tokenRequestTimeoutMs: 100, fetchImpl: async (input, init) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        if (tokenCalls === 1) {
          stalledSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {}); // headers never arrive
        }
        return ok({ access_token: 'synthetic-recovered', expires_in: 3600 });
      }
      return ok({ itemSummaries: [] });
    } });
    const caller = new AbortController();
    const waiters = Promise.allSettled([
      client.searchItems('synthetic', { limit: 1 }, caller.signal),
      client.getItemByLegacyId('123')
    ]);
    const settled = await waiters;
    expect(settled.every((result) => result.status === 'rejected'
      && result.reason instanceof Error && /timed out/.test(result.reason.message))).toBe(true);
    expect(tokenCalls).toBe(1);
    // The deadline is bound to the client's own controller, not a caller's, so the stalled
    // request is actually cancelled and the caller's signal is left untouched.
    expect(stalledSignal?.aborted).toBe(true);
    expect(stalledSignal).not.toBe(caller.signal);
    expect(caller.signal.aborted).toBe(false);
    await expect(client.searchItems('synthetic', { limit: 1 })).resolves.toBeDefined();
    expect(tokenCalls).toBe(2);
  });

  it('does not cache a token refresh that failed before it could start', async () => {
    let tokenCalls = 0;
    const client = new EbayClient({ ...options, tokenRequestTimeoutMs: 100, fetchImpl: (input) => {
      if (String(input).includes('/oauth2/token')) {
        tokenCalls++;
        // A synchronous throw, not a rejected promise: the refresh never reaches the network.
        if (tokenCalls === 1) throw new Error('synthetic synchronous failure');
        return Promise.resolve(ok({ access_token: 'synthetic-recovered', expires_in: 3600 }));
      }
      return Promise.resolve(ok({ itemSummaries: [] }));
    } });
    await expect(client.searchItems('synthetic', { limit: 1 })).rejects.toThrow(/synthetic synchronous failure/);
    // The failed refresh is not left cached as the shared in-flight promise: the next call
    // performs a fresh OAuth fetch instead of joining the rejected one forever.
    await expect(client.searchItems('synthetic', { limit: 1 })).resolves.toBeDefined();
    expect(tokenCalls).toBe(2);
  });

  it('decodes a valid API response at the byte cap', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : new Response(padToJson(MAX_API_RESPONSE_BYTES), { status: 200 }) });
    await expect(client.getItemByLegacyId('123')).resolves.toMatchObject({ id: 'synthetic' });
  });

  it('refuses an API response one byte over the cap', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : new Response(padToJson(MAX_API_RESPONSE_BYTES + 1), { status: 200 }) });
    await expect(client.getItemByLegacyId('123')).rejects.toBeInstanceOf(EbayResponseTooLargeError);
  });

  it('cancels a chunked API stream that crosses the cap when the declared length lies', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78)); },
      cancel() { cancelled = true; }
    });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.getItemByLegacyId('123')).rejects.toBeInstanceOf(EbayResponseTooLargeError);
    expect(cancelled).toBe(true);
  });

  it('cancels an over-length declared API body without streaming it', async () => {
    let cancelled = false;
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { produced += 1; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; }
    });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : new Response(stream, { status: 200, headers: { 'content-length': String(MAX_API_RESPONSE_BYTES + 1) } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toBeInstanceOf(EbayResponseTooLargeError);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(64);
  });

  it('refuses a token response over the token byte cap', async () => {
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? new Response(JSON.stringify({ access_token: 'x'.repeat(MAX_TOKEN_RESPONSE_BYTES), expires_in: 3600 }), { status: 200 })
      : ok({ itemSummaries: [] }) });
    await expect(client.searchItems('synthetic', { limit: 1 })).rejects.toBeInstanceOf(EbayResponseTooLargeError);
  });

  it('decodes a token response at the token byte cap', async () => {
    const tokenBody = JSON.stringify({ access_token: 'synthetic', expires_in: 3600, filler: '' });
    const padded = `{"access_token":"synthetic","expires_in":3600,"filler":"${'x'.repeat(MAX_TOKEN_RESPONSE_BYTES - tokenBody.length)}"}`;
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? new Response(padded, { status: 200 })
      : ok({ itemSummaries: [] }) });
    await expect(client.searchItems('synthetic', { limit: 1 })).resolves.toEqual({ itemSummaries: [] });
  });

  it('refuses a chunked token response that crosses the token byte cap', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(64 * 1024).fill(0x78)); }
    });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response)
      : ok({ itemSummaries: [] }) });
    await expect(client.searchItems('synthetic', { limit: 1 })).rejects.toBeInstanceOf(EbayResponseTooLargeError);
  });

  it('refuses an over-length declared API body when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({ cancel() { return Promise.reject(new Error('synthetic cancel failure')); } });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : new Response(stream, { status: 200, headers: { 'content-length': String(MAX_API_RESPONSE_BYTES + 1) } }) });
    await expect(client.getItemByLegacyId('123')).rejects.toBeInstanceOf(EbayResponseTooLargeError);
  });

  it('refuses a chunked API stream that crossed the cap when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78)); },
      cancel() { return Promise.reject(new Error('synthetic cancel failure')); }
    });
    const client = new EbayClient({ ...options, fetchImpl: async (input) => String(input).includes('/oauth2/token')
      ? ok({ access_token: 'synthetic', expires_in: 3600 })
      : ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.getItemByLegacyId('123')).rejects.toBeInstanceOf(EbayResponseTooLargeError);
  });

  it('validates the token request timeout option', () => {
    expect(() => new EbayClient({ ...options, tokenRequestTimeoutMs: 0 })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, tokenRequestTimeoutMs: -1 })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, tokenRequestTimeoutMs: 1.5 })).toThrow(TypeError);
    // setTimeout coerces delays above 2^31-1 to 1, so the bound is enforced, not clamped.
    expect(() => new EbayClient({ ...options, tokenRequestTimeoutMs: 2_147_483_648 })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, tokenRequestTimeoutMs: 5000 })).not.toThrow();
  });

  it('validates constructor credentials and base URL', () => {
    expect(() => new EbayClient({ ...options, clientId: '  ' })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, clientSecret: '' })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, baseUrl: 'https://user:pass@host' })).toThrow(TypeError);
    // Credential-destination restriction: the token POST carries Basic-encoded secrets, so
    // only eBay's HTTPS hosts and loopback test addresses are acceptable targets.
    expect(() => new EbayClient({ ...options, baseUrl: 'https://api.ebay.com' })).not.toThrow();
    expect(() => new EbayClient({ ...options, baseUrl: 'https://api.sandbox.ebay.com' })).not.toThrow();
    expect(() => new EbayClient({ ...options, baseUrl: 'http://127.0.0.1:4123' })).not.toThrow();
    expect(() => new EbayClient({ ...options, baseUrl: 'http://[::1]:4123' })).not.toThrow();
    expect(() => new EbayClient({ ...options, baseUrl: 'https://evil.example.com' })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, baseUrl: 'http://api.ebay.com' })).toThrow(TypeError);
    expect(EbayHttpError).toBeDefined();
  });

  it('rejects an unknown marketplaceId at construction (#286)', () => {
    expect(() => new EbayClient({ ...options, marketplaceId: 'EBAY_UK' as 'EBAY_US' })).toThrow(TypeError);
    expect(() => new EbayClient({ ...options, marketplaceId: 'EBAY_US' })).not.toThrow();
    expect(() => new EbayClient({ ...options, marketplaceId: 'EBAY_CA' })).not.toThrow();
  });

  it('sends the configured marketplace header and price currency on every API request, never on the token exchange (#286)', async () => {
    const apiRequests: { url: string; marketplaceId: string | null }[] = [];
    let tokenMarketplaceHeader: string | null | undefined;
    let searchUrl = '';
    const client = new EbayClient({ ...options, marketplaceId: 'EBAY_CA', fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      if (String(input).includes('/oauth2/token')) {
        tokenMarketplaceHeader = headers.get('X-EBAY-C-MARKETPLACE-ID');
        return ok({ access_token: 'synthetic', expires_in: 3600 });
      }
      const marketplaceId = headers.get('X-EBAY-C-MARKETPLACE-ID');
      apiRequests.push({ url: String(input), marketplaceId });
      if (String(input).includes('/search')) searchUrl = String(input);
      return ok({ itemSummaries: [] });
    } });
    await client.searchItems('synthetic', { limit: 5, minPrice: 10, maxPrice: 50 });
    await client.getItemByRestfulId('v1|123|4');
    await client.getItemByLegacyId('123');
    expect(client.marketplace).toEqual({ id: 'EBAY_CA', currency: 'CAD', country: 'CA' });
    expect(apiRequests).toHaveLength(3);
    expect(apiRequests.every((request) => request.marketplaceId === 'EBAY_CA')).toBe(true);
    expect(new URL(searchUrl).searchParams.get('filter')).toBe('price:[10..50],priceCurrency:CAD');
    // The token flow is marketplace-independent: application credentials, not a marketplace call.
    expect(tokenMarketplaceHeader).toBeNull();
  });

  it('carries the configured marketplace header on the 401 token-refresh retry (#286)', async () => {
    const apiMarketplaceIds: (string | null)[] = [];
    const client = new EbayClient({ ...options, marketplaceId: 'EBAY_CA', fetchImpl: async (input, init) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      apiMarketplaceIds.push(new Headers(init?.headers).get('X-EBAY-C-MARKETPLACE-ID'));
      return apiMarketplaceIds.length === 1 ? new Response('', { status: 401 }) : ok({ itemSummaries: [] });
    } });
    await client.getItemByLegacyId('123');
    expect(apiMarketplaceIds).toEqual(['EBAY_CA', 'EBAY_CA']);
  });

  it('defaults to EBAY_US with USD price bounds when no marketplace is configured (#286)', async () => {
    let apiMarketplaceId: string | null = null;
    let searchUrl = '';
    const client = new EbayClient({ ...options, fetchImpl: async (input, init) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      apiMarketplaceId = new Headers(init?.headers).get('X-EBAY-C-MARKETPLACE-ID');
      searchUrl = String(input);
      return ok({ itemSummaries: [] });
    } });
    await client.searchItems('synthetic', { limit: 1, minPrice: 10 });
    expect(client.marketplace).toEqual({ id: 'EBAY_US', currency: 'USD', country: 'US' });
    expect(apiMarketplaceId).toBe('EBAY_US');
    expect(new URL(searchUrl).searchParams.get('filter')).toBe('price:[10..],priceCurrency:USD');
  });
});

describe('buildEndUserContextHeader (#287)', () => {
  it('encodes the documented CA contextualLocation value exactly', () => {
    expect(buildEndUserContextHeader({ country: 'CA', postalCode: 'T2P1G9' })).toBe('contextualLocation=country%3DCA%2Czip%3DT2P1G9');
  });
  it('omits the value when no postal code is configured: eBay requires country plus zip where the country uses one', () => {
    expect(buildEndUserContextHeader({ country: 'US' })).toBeUndefined();
  });
  it('returns undefined without a destination so the header is omitted', () => {
    expect(buildEndUserContextHeader(undefined)).toBeUndefined();
  });
});

describe('validateEbayDeliveryDestination (#287)', () => {
  it('accepts a valid country with and without a well-formed postal code', () => {
    expect(validateEbayDeliveryDestination({ country: 'CA' })).toEqual({ country: 'CA' });
    expect(validateEbayDeliveryDestination({ country: 'US', postalCode: '19406' })).toEqual({ country: 'US', postalCode: '19406' });
  });
  it('canonicalizes a formatted postal code to the compact form eBay documents', () => {
    expect(validateEbayDeliveryDestination({ country: 'CA', postalCode: 'T2P 1G9' })).toEqual({ country: 'CA', postalCode: 'T2P1G9' });
    expect(validateEbayDeliveryDestination({ country: 'CA', postalCode: 't2p-1g9' })).toEqual({ country: 'CA', postalCode: 'T2P1G9' });
  });
  // The failure text must stay static: the postal code is PII and never reaches a message.
  const rejections: Array<[string, EbayDeliveryDestination, string]> = [
    ['an empty country', { country: '' }, ''],
    ['a lowercase country', { country: 'ca' }, 'ca'],
    ['a three-letter country', { country: 'USA' }, 'USA'],
    ['a wrong-case country', { country: 'Ca' }, 'Ca'],
    ['a postal code without a country', { country: undefined as unknown as string, postalCode: 'T2P1G9' }, 'T2P1G9'],
    ['a postal code with a newline', { country: 'CA', postalCode: 'T2P\nG9' }, 'T2P\nG9'],
    ['a postal code with a carriage return', { country: 'CA', postalCode: 'T2P\rG9' }, 'T2P\rG9'],
    ['a postal code with =', { country: 'CA', postalCode: 'T2P=G9' }, 'T2P=G9'],
    ['a postal code with &', { country: 'CA', postalCode: 'T2P&G9' }, 'T2P&G9'],
    ['a postal code with a parenthesis', { country: 'CA', postalCode: 'T2P(G9)' }, 'T2P(G9)'],
    // A pasted encoded form must never reach the wire: `+` is the percent-encoding of a space.
    ['a postal code with +', { country: 'CA', postalCode: 'T2P+G9' }, 'T2P+G9'],
    ['a postal code longer than 16 characters', { country: 'CA', postalCode: 'ABCDEFGHIJKLMNOPQ' }, 'ABCDEFGHIJKLMNOPQ'],
    ['a postal code with a leading space', { country: 'CA', postalCode: ' T2P1G9' }, 'T2P1G9'],
    ['an empty postal code', { country: 'CA', postalCode: '' }, '']
  ];
  it.each(rejections)('rejects %s with a TypeError that never carries the value (#287)', (_label, destination, secret) => {
    let thrown: unknown;
    try { validateEbayDeliveryDestination(destination); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(TypeError);
    if (secret) expect((thrown as TypeError).message).not.toContain(secret);
  });
});

describe('EbayClient destination context (#287)', () => {
  const CA_CONTEXT = 'contextualLocation=country%3DCA%2Czip%3DT2P1G9';
  const recorder = (destination?: EbayDeliveryDestination) => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const client = new EbayClient({ ...options, destination, fetchImpl: async (input, init) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      return url.includes('/oauth2/token') ? ok({ access_token: 'synthetic', expires_in: 3600 }) : ok({ itemSummaries: [] });
    } });
    const api = () => requests.filter((entry) => !entry.url.includes('/oauth2/token'));
    return { client, requests, api };
  };

  it('sends the end-user context header and delivery filters on search', async () => {
    const { client, api } = recorder({ country: 'CA', postalCode: 'T2P1G9' });
    await client.searchItems('synthetic', { limit: 2 });
    const [request] = api();
    expect(request?.headers.get('X-EBAY-C-ENDUSERCTX')).toBe(CA_CONTEXT);
    const filter = new URL(request!.url).searchParams.get('filter');
    expect(filter).toContain('deliveryCountry:CA');
    expect(filter).toContain('deliveryPostalCode:T2P1G9');
  });

  it('canonicalizes a formatted configured postal code before it reaches the wire', async () => {
    const { client, api } = recorder({ country: 'CA', postalCode: 't2p 1g-9' });
    await client.searchItems('synthetic', { limit: 1 });
    const [request] = api();
    expect(request?.headers.get('X-EBAY-C-ENDUSERCTX')).toBe(CA_CONTEXT);
    // Raw URL assertion: a separator surviving to the wire would show as `+` or `%20`, which no
    // documented eBay example carries.
    expect(request!.url).toContain('deliveryPostalCode%3AT2P1G9');
  });

  it('sends the context header on item fetch without delivery filters', async () => {
    const { client, api } = recorder({ country: 'CA', postalCode: 'T2P1G9' });
    await client.getItemByLegacyId('123');
    const [request] = api();
    expect(request?.headers.get('X-EBAY-C-ENDUSERCTX')).toBe(CA_CONTEXT);
    // Delivery filters are a search narrowing only; an id fetch must address the exact item.
    expect(request!.url).not.toContain('deliveryCountry');
  });

  it('keeps the destination context off the token POST', async () => {
    const { client, requests } = recorder({ country: 'CA', postalCode: 'T2P1G9' });
    await client.searchItems('synthetic', { limit: 1 });
    const tokenRequest = requests.find((entry) => entry.url.includes('/oauth2/token'));
    expect(tokenRequest).toBeDefined();
    expect(tokenRequest!.headers.get('X-EBAY-C-ENDUSERCTX')).toBeNull();
  });

  it('sends no context header and no delivery filters when no destination is configured', async () => {
    const { client, api } = recorder();
    await client.searchItems('synthetic', { limit: 1 });
    const [request] = api();
    expect(request?.headers.has('X-EBAY-C-ENDUSERCTX')).toBe(false);
    expect(request!.url).not.toContain('deliveryCountry');
  });

  it('applies the country delivery filter but sends no incomplete context header for a country-only destination', async () => {
    const { client, api } = recorder({ country: 'CA' });
    await client.searchItems('synthetic', { limit: 1 });
    const [request] = api();
    expect(request?.headers.has('X-EBAY-C-ENDUSERCTX')).toBe(false);
    expect(new URL(request!.url).searchParams.get('filter')).toContain('deliveryCountry:CA');
  });

  it('combines price and delivery into one comma-joined filter', async () => {
    const { client, api } = recorder({ country: 'CA', postalCode: 'T2P1G9' });
    await client.searchItems('synthetic', { limit: 1, minPrice: 5, maxPrice: 100 });
    const [request] = api();
    const filters = new URL(request!.url).searchParams.getAll('filter');
    // eBay takes every browse constraint in one filter expression; a second one would overwrite.
    expect(filters).toHaveLength(1);
    expect(filters[0]).toBe('price:[5..100],priceCurrency:USD,deliveryCountry:CA,deliveryPostalCode:T2P1G9');
  });

  // Acceptance case from #287: the provider rejects the destination filters (documented 400 on an
  // invalid deliveryPostalCode/deliveryCountry combination). The rejection stays typed and PII-free.
  it('surfaces a provider rejection of a destination-filtered search without the postal code', async () => {
    const postalCode = 'T2P1G9';
    const client = new EbayClient({ ...options, destination: { country: 'CA', postalCode }, fetchImpl: async (input) => {
      if (String(input).includes('/oauth2/token')) return ok({ access_token: 'synthetic', expires_in: 3600 });
      return new Response('{"error":"INVALID_INPUT","message":"synthetic filter rejection"}', { status: 400 });
    } });
    let thrown: unknown;
    try { await client.searchItems('synthetic', { limit: 1 }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(EbayHttpError);
    expect((thrown as EbayHttpError).status).toBe(400);
    expect((thrown as Error).message).not.toContain(postalCode);
  });

  it('exposes destinationRequested only as a boolean', () => {
    expect(new EbayClient({ ...options, destination: { country: 'CA' } }).destinationRequested).toBe(true);
    expect(new EbayClient(options).destinationRequested).toBe(false);
  });

  it('refuses an invalid destination at construction without leaking the postal code', () => {
    const postalCode = 'T2P\rG9';
    let thrown: unknown;
    try { new EbayClient({ ...options, destination: { country: 'CA', postalCode } }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).not.toContain(postalCode);
  });
});

describe('EbayClient destination echo confirmation (#287)', () => {
  it('confirms only when the echo carries the configured country and postal code', () => {
    const client = new EbayClient({ ...options, destination: { country: 'CA', postalCode: 'T2P1G9' }, fetchImpl: async () => ok({}) });
    expect(client.isEstimatedDestinationConfirmed({ country: 'CA', postalCode: 'T2P1G9' })).toBe(true);
    expect(client.isEstimatedDestinationConfirmed({ country: 'CA', postalCode: 't2p 1g9' })).toBe(true);
    expect(client.isEstimatedDestinationConfirmed({ country: 'CA', postalCode: 'T2P-1G9' })).toBe(true);
    expect(client.isEstimatedDestinationConfirmed({ country: 'US', postalCode: 'T2P1G9' })).toBe(false);
    expect(client.isEstimatedDestinationConfirmed({ country: 'CA', postalCode: 'V6B1A1' })).toBe(false);
    expect(client.isEstimatedDestinationConfirmed({ country: 'CA' })).toBe(false);
    expect(client.isEstimatedDestinationConfirmed({ postalCode: 'T2P1G9' })).toBe(false);
    expect(client.isEstimatedDestinationConfirmed(undefined)).toBe(false);
    expect(client.isEstimatedDestinationConfirmed(null)).toBe(false);
    expect(client.isEstimatedDestinationConfirmed('T2P1G9')).toBe(false);
    expect(client.isEstimatedDestinationConfirmed([])).toBe(false);
  });

  it('confirms nothing when no compliant context could have been sent', () => {
    const countryOnly = new EbayClient({ ...options, destination: { country: 'CA' }, fetchImpl: async () => ok({}) });
    expect(countryOnly.isEstimatedDestinationConfirmed({ country: 'CA' })).toBe(false);
    const none = new EbayClient({ ...options, fetchImpl: async () => ok({}) });
    expect(none.isEstimatedDestinationConfirmed({ country: 'CA', postalCode: 'T2P1G9' })).toBe(false);
  });
});
