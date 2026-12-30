import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { conversationMessageSchema, listingSchema } from '../src/domain.js';
import {
  MautrixMetaClient,
  MautrixMetaContractError,
  MautrixMetaHttpError,
  MautrixMetaResponseTooLargeError,
  isLoopbackTransportHost,
  isValidMautrixMetaServiceToken,
  resolveMetaTransportBaseUrl
} from '../src/mautrix-meta.js';

const baseUrl = 'http://127.0.0.1:9000';
const serviceToken = 'synth-service-token';
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const MAX_THREAD_LIST_RESPONSE_BYTES = 1024 * 1024; // keeps step with MAX_THREAD_LIST_RESPONSE_BYTES in src/mautrix-meta.ts
const MAX_MESSAGES_RESPONSE_BYTES = 3 * 1024 * 1024; // keeps step with MAX_MESSAGES_RESPONSE_BYTES in src/mautrix-meta.ts
const MAX_ERROR_RESPONSE_BYTES = 64 * 1024; // keeps step with MAX_ERROR_RESPONSE_BYTES in src/mautrix-meta.ts

const threadRow = { thread_id: 'synth-meta-thread-001', preview: 'Synthetic list preview.' };
const messageRow = { sender: 'other', text: 'Synthetic tail message.', sent_at: '2025-03-01T10:00:00.000Z' };
const listBody = { threads: [threadRow], truncated: false };
const tailBody = { messages: [messageRow], coverage: { window: 'tail', scanned_rows: 1, truncated: false } };
const backfillBody = { messages: [messageRow], coverage: { window: 'backfill', scanned_rows: 1, has_more_before: false } };
const bodyFor = (url: string): unknown => url.includes('before=') ? backfillBody : url.includes('/messages') ? tailBody : listBody;

describe('resolveMetaTransportBaseUrl', () => {
  it('accepts loopback http without a credential and an operator-private https host with one', () => {
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000')).toBe('http://127.0.0.1:9000');
    expect(resolveMetaTransportBaseUrl('http://localhost:9000')).toBe('http://localhost:9000');
    expect(resolveMetaTransportBaseUrl('https://meta.internal.example', serviceToken)).toBe('https://meta.internal.example');
  });

  it('refuses a non-loopback destination without a credential', () => {
    expect(() => resolveMetaTransportBaseUrl('https://meta.internal.example')).toThrow(TypeError);
    expect(() => resolveMetaTransportBaseUrl('https://meta.internal.example')).toThrow(/MAUTRIX_META_SERVICE_TOKEN/);
  });

  it('strips one trailing slash', () => {
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000/')).toBe('http://127.0.0.1:9000');
    expect(resolveMetaTransportBaseUrl('https://meta.internal.example/', serviceToken)).toBe('https://meta.internal.example');
  });

  it('trims surrounding whitespace', () => {
    expect(resolveMetaTransportBaseUrl('  http://127.0.0.1:9000  ')).toBe('http://127.0.0.1:9000');
    expect(resolveMetaTransportBaseUrl('\t https://meta.internal.example \n', serviceToken)).toBe('https://meta.internal.example');
  });

  it('strips a trailing question mark', () => {
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000?')).toBe('http://127.0.0.1:9000');
  });

  it('strips a trailing hash sign', () => {
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000#')).toBe('http://127.0.0.1:9000');
  });

  it('strips whitespace and a trailing question mark and hash sign together', () => {
    expect(resolveMetaTransportBaseUrl('  http://127.0.0.1:9000/?#  ')).toBe('http://127.0.0.1:9000');
  });

  it('keeps a non-root pathname as parsed: the removed trailing slash is only the bare-host one', () => {
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000/base')).toBe('http://127.0.0.1:9000/base');
    expect(resolveMetaTransportBaseUrl('http://127.0.0.1:9000/base/')).toBe('http://127.0.0.1:9000/base/');
  });

  it('refuses Meta-owned hosts by exact host and dotted subdomain', () => {
    for (const rejected of ['https://facebook.com', 'https://messenger.com', 'https://meta.com', 'https://m.facebook.com']) {
      expect(() => resolveMetaTransportBaseUrl(rejected)).toThrow(TypeError);
    }
  });

  it('refuses the trailing-dot FQDN spelling of Meta hosts: DNS resolves them to Meta', () => {
    for (const rejected of ['https://facebook.com.', 'https://messenger.com.', 'https://m.facebook.com.']) {
      expect(() => resolveMetaTransportBaseUrl(rejected)).toThrow(TypeError);
    }
  });

  it('accepts the bracketed IPv6 loopback over http (the documented sidecar shape)', () => {
    expect(resolveMetaTransportBaseUrl('http://[::1]:9000')).toBe('http://[::1]:9000');
  });

  it('accepts a trailing-dot operator-private host', () => {
    expect(resolveMetaTransportBaseUrl('https://meta.internal.example.', serviceToken)).toBe('https://meta.internal.example.');
  });

  it('accepts a Meta-lookalike suffix: only real Meta hosts are refused', () => {
    // The dotted-suffix rule is exactly what separates `checkpoint.facebook.com` (refused)
    // from `checkpoint.facebook.com.evil.example` — an unrelated host whose name merely ends
    // the way a Meta subdomain path segment does.
    expect(resolveMetaTransportBaseUrl('https://checkpoint.facebook.com.evil.example', serviceToken)).toBe('https://checkpoint.facebook.com.evil.example');
  });

  it('refuses userinfo, query, fragment, non-http(s), non-loopback http, empty host, and garbage', () => {
    for (const rejected of [
      'https://u:p@meta.internal.example',
      'https://meta.internal.example/?x=1',
      'https://meta.internal.example#frag',
      'ftp://meta.internal.example',
      'http://meta.internal.example',
      'http://',
      'meta.internal.example',
      'not a url'
    ]) {
      expect(() => resolveMetaTransportBaseUrl(rejected)).toThrow(TypeError);
    }
  });

  it('refuses a query or fragment with content: only an empty trailing ? or # is stripped', () => {
    for (const rejected of ['http://127.0.0.1:9000?x=1', 'http://127.0.0.1:9000#x', 'http://127.0.0.1:9000/?x=1#y']) {
      expect(() => resolveMetaTransportBaseUrl(rejected)).toThrow(TypeError);
    }
  });
});

describe('isLoopbackTransportHost', () => {
  it('names the loopback destinations that need no service credential', () => {
    expect(isLoopbackTransportHost('http://127.0.0.1:9000')).toBe(true);
    expect(isLoopbackTransportHost('http://localhost:9000')).toBe(true);
    expect(isLoopbackTransportHost('http://[::1]:9000')).toBe(true);
  });

  it('treats every other destination as one that leaves the host', () => {
    expect(isLoopbackTransportHost('https://meta.internal.example')).toBe(false);
    expect(isLoopbackTransportHost('https://198.51.100.7:9000')).toBe(false);
  });

  it('refuses a destination that does not parse instead of reading it as non-loopback', () => {
    expect(() => isLoopbackTransportHost('not a url')).toThrow(TypeError);
  });
});

describe('isValidMautrixMetaServiceToken', () => {
  it('accepts printable ASCII of 1 to 512 characters', () => {
    expect(isValidMautrixMetaServiceToken('a')).toBe(true);
    expect(isValidMautrixMetaServiceToken('A-b_0.+/=')).toBe(true);
    expect(isValidMautrixMetaServiceToken('x'.repeat(512))).toBe(true);
  });

  it('refuses an empty value, a value with a space, a control character, and an over-long value', () => {
    for (const invalid of ['', 'has space', 'tab\there', 'x'.repeat(513)]) {
      expect(isValidMautrixMetaServiceToken(invalid)).toBe(false);
    }
  });
});

describe('MautrixMetaClient', () => {
  it('is GET-only with Accept: application/json on every route and forwards the abort signal', async () => {
    const seen: Array<{ method: string | undefined; accept: string | null; signal: AbortSignal | null | undefined }> = [];
    const controller = new AbortController();
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async (input, init) => {
      const url = String(input);
      seen.push({ method: init?.method, accept: new Headers(init?.headers).get('accept'), signal: init?.signal });
      return ok(bodyFor(url));
    } });
    await client.listThreads(5, controller.signal);
    await client.readThreadTail('synth-meta-thread-001', controller.signal);
    await client.backfillThread('synth-meta-thread-001', 1761955200000, 25, controller.signal);
    expect(seen).toHaveLength(3);
    for (const call of seen) {
      expect(call.method).toBe('GET');
      expect(call.accept).toBe('application/json');
      expect(call.signal).toBe(controller.signal);
    }
  });

  it('requests manual redirects so a transport reply can never aim Musebridge at another host', async () => {
    const seen: unknown[] = [];
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async (_input, init) => {
      seen.push(init?.redirect);
      return ok(listBody);
    } });
    await client.listThreads(5);
    expect(seen).toEqual(['manual']);
  });

  it('treats a 3xx reply as a typed failure instead of following or parsing it', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://facebook.com/v1/threads' } }) });
    const error = await client.listThreads(5).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MautrixMetaHttpError);
    if (error instanceof MautrixMetaHttpError) expect(error.status).toBe(302);
  });

  it('assembles the pinned request URLs', async () => {
    const seenUrls: string[] = [];
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async (input) => {
      const url = String(input);
      seenUrls.push(url);
      return ok(bodyFor(url));
    } });
    await client.listThreads(5);
    await client.readThreadTail('t.1-2');
    await client.backfillThread('t1', 1762000000000, 25);
    expect(seenUrls[0]).toBe('http://127.0.0.1:9000/v1/threads?limit=5');
    expect(seenUrls[1]).toBe('http://127.0.0.1:9000/v1/threads/t.1-2/messages');
    expect(seenUrls[2]).toBe('http://127.0.0.1:9000/v1/threads/t1/messages?before=1762000000000&limit=25');
  });

  it('requests the normalized base, not the operator string', async () => {
    // The resolver's value is what the request is built from, so the artifacts the
    // operator wrote — surrounding spaces, a trailing `?` or `#` — must not reach the
    // request path.
    let seenUrl = '';
    const client = new MautrixMetaClient({ baseUrl: '  http://127.0.0.1:9000/?#  ', fetchImpl: async (input) => { seenUrl = String(input); return ok(listBody); } });
    await client.listThreads(5);
    expect(seenUrl).toBe('http://127.0.0.1:9000/v1/threads?limit=5');
  });

  it('joins a path-prefixed base with a trailing slash without doubling the slash (#214)', async () => {
    // The resolver keeps `http://h/base/` as parsed (#210), and every request path starts
    // with `/`. The join must not produce `http://h/base//v1/...`.
    const seenUrls: string[] = [];
    const client = new MautrixMetaClient({ baseUrl: 'http://127.0.0.1:9000/base/', fetchImpl: async (input) => {
      const url = String(input);
      seenUrls.push(url);
      return ok(bodyFor(url));
    } });
    await client.listThreads(5);
    await client.readThreadTail('t1');
    await client.backfillThread('t1', 1762000000000, 25);
    expect(seenUrls).toEqual([
      'http://127.0.0.1:9000/base/v1/threads?limit=5',
      'http://127.0.0.1:9000/base/v1/threads/t1/messages',
      'http://127.0.0.1:9000/base/v1/threads/t1/messages?before=1762000000000&limit=25'
    ]);
  });

  it('keeps a path-prefixed base without a trailing slash unchanged in the request (#214 regression)', async () => {
    let seenUrl = '';
    const client = new MautrixMetaClient({ baseUrl: 'http://127.0.0.1:9000/base', fetchImpl: async (input) => { seenUrl = String(input); return ok(listBody); } });
    await client.listThreads(5);
    expect(seenUrl).toBe('http://127.0.0.1:9000/base/v1/threads?limit=5');
  });

  it('percent-encodes thread ids per encodeURIComponent semantics', async () => {
    let seenUrl = '';
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async (input) => { seenUrl = String(input); return ok(tailBody); } });
    await client.readThreadTail('t/1 2');
    expect(seenUrl).toBe('http://127.0.0.1:9000/v1/threads/t%2F1%202/messages');
  });

  it('fails loud on wire drift instead of returning an empty success', async () => {
    const clientFor = (body: unknown) => new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok(body) });
    // Missing required field, wrong field type, and extra unknown fields (strict) each throw
    // a ZodError from parse — before any value is returned to the caller.
    await expect(clientFor({ threads: [threadRow] }).listThreads(5)).rejects.toBeInstanceOf(z.ZodError);
    await expect(clientFor({ threads: [{ thread_id: 42 }], truncated: false }).listThreads(5)).rejects.toBeInstanceOf(z.ZodError);
    await expect(clientFor({ threads: [], truncated: false, unexpected: 1 }).listThreads(5)).rejects.toBeInstanceOf(z.ZodError);
    await expect(clientFor({ messages: [messageRow], coverage: { window: 'tail', scanned_rows: 1 } }).readThreadTail('t1')).rejects.toBeInstanceOf(z.ZodError);
    // The backfill wire carries provider-authored coverage only: a body shipping its own
    // `before` — a caller-facing field the backend composes from the request — is drift.
    await expect(clientFor({
      messages: [messageRow],
      coverage: { window: 'backfill', scanned_rows: 1, has_more_before: false, before: '2025-03-01T10:00:00.000Z' }
    }).backfillThread('t1', 1761955200000, 25)).rejects.toBeInstanceOf(z.ZodError);
  });

  it('surfaces a typed error body as MautrixMetaHttpError with its code', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok({ error: { code: 'challenge_required', message: 'Synthetic challenge notice.' } }, 403) });
    const error = await client.readThreadTail('t1').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MautrixMetaHttpError);
    if (error instanceof MautrixMetaHttpError) {
      expect(error.status).toBe(403);
      expect(error.code).toBe('challenge_required');
    }
  });

  it('classifies a non-JSON failure body as unknown without losing the status', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('gateway failure text', { status: 502 }) });
    const error = await client.listThreads(5).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MautrixMetaHttpError);
    if (error instanceof MautrixMetaHttpError) {
      expect(error.status).toBe(502);
      expect(error.code).toBe('unknown');
    }
  });

  it('lets a body retry_after win over the header', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok({ error: { code: 'rate_limited', message: 'Synthetic rate limit.', retry_after: 45 } }, 429, { 'retry-after': '30' }) });
    await expect(client.listThreads(5)).rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 45 });
  });

  it('normalizes a retry-after header into retryAfter when the body carries none', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok({ error: { code: 'rate_limited', message: 'Synthetic rate limit.' } }, 429, { 'retry-after': '30' }) });
    await expect(client.listThreads(5)).rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 30 });
  });

  it('drops a garbage retry-after header instead of fabricating a hint', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok({ error: { code: 'rate_limited', message: 'Synthetic rate limit.' } }, 429, { 'retry-after': 'later' }) });
    await expect(client.listThreads(5)).rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: undefined });
  });

  it('refuses a success body over the cap on listThreads', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('x'.repeat(MAX_THREAD_LIST_RESPONSE_BYTES + 1), { status: 200 }) });
    await expect(client.listThreads(5)).rejects.toBeInstanceOf(MautrixMetaResponseTooLargeError);
  });

  it('refuses a success body over the cap on readThreadTail', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('x'.repeat(MAX_MESSAGES_RESPONSE_BYTES + 1), { status: 200 }) });
    await expect(client.readThreadTail('synth-meta-thread-001')).rejects.toBeInstanceOf(MautrixMetaResponseTooLargeError);
  });

  it('cancels a chunked stream that crosses the cap when the declared length lies', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78)); },
      cancel() { cancelled = true; }
    });
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.listThreads(5)).rejects.toBeInstanceOf(MautrixMetaResponseTooLargeError);
    expect(cancelled).toBe(true);
  });

  it('cancels an over-length declared body without streaming it', async () => {
    let cancelled = false;
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { produced += 1; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; }
    });
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_THREAD_LIST_RESPONSE_BYTES + 1) } }) });
    await expect(client.listThreads(5)).rejects.toBeInstanceOf(MautrixMetaResponseTooLargeError);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(64);
  });

  it('refuses a success body over the cap on backfillThread', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('x'.repeat(MAX_MESSAGES_RESPONSE_BYTES + 1), { status: 200 }) });
    await expect(client.backfillThread('synth-meta-thread-001', 1_700_000_000_000, 10)).rejects.toBeInstanceOf(MautrixMetaResponseTooLargeError);
  });

  // Worst-case wire pages: 200 rows at the schema maxima (2000-char text, 128-char sender
  // name). Japanese text is three UTF-8 bytes per character, and a control character
  // JSON-escapes to six bytes per character; either encoding puts a valid page over 1 MiB.
  it('accepts worst-case tail and backfill pages over 1 MiB', async () => {
    const startMs = Date.parse('2025-03-01T00:00:00.000Z');
    const maxPage = (fill: string, kind: 'tail' | 'backfill') => {
      const messages = Array.from({ length: 200 }, (_, index) => ({
        sender: 'other' as const,
        sender_name: fill.repeat(128),
        text: fill.repeat(2000),
        sent_at: new Date(startMs + index * 1000).toISOString()
      }));
      return kind === 'tail'
        ? { messages, coverage: { window: 'tail', scanned_rows: 200, truncated: true } }
        : { messages, coverage: { window: 'backfill', scanned_rows: 200, has_more_before: true } };
    };
    for (const fill of ['あ', '\u0001']) {
      for (const kind of ['tail', 'backfill'] as const) {
        const body = maxPage(fill, kind);
        const encodedBytes = new TextEncoder().encode(JSON.stringify(body)).length;
        expect(encodedBytes).toBeGreaterThan(1024 * 1024);
        expect(encodedBytes).toBeLessThanOrEqual(MAX_MESSAGES_RESPONSE_BYTES);
        const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok(body) });
        if (kind === 'tail') {
          await expect(client.readThreadTail('synth-meta-thread-001')).resolves.toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: fill.repeat(2000) })]) });
        } else {
          await expect(client.backfillThread('synth-meta-thread-001', Date.parse('2025-03-01T00:04:00.000Z'), 50)).resolves.toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ text: fill.repeat(2000) })]) });
        }
      }
    }
  });

  // Worst-case thread-list page: 100 threads, each with 8 participants of 128 chars, a
  // 280-char preview, and a 128-char item_id, all control-filled (six encoded bytes each).
  it('accepts a worst-case thread list page under the 1 MiB cap', async () => {
    const body = {
      threads: Array.from({ length: 100 }, (_, index) => ({
        thread_id: `synth-thread-${String(index).padStart(3, '0')}`,
        participants: Array.from({ length: 8 }, () => '\u0001'.repeat(128)),
        preview: '\u0001'.repeat(280),
        item_id: '\u0001'.repeat(128)
      })),
      truncated: true
    };
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThanOrEqual(MAX_THREAD_LIST_RESPONSE_BYTES);
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok(body) });
    await expect(client.listThreads(20)).resolves.toMatchObject({ threads: expect.arrayContaining([expect.objectContaining({ thread_id: 'synth-thread-099' })]) });
  });

  it('bounds wire sent_at to 64 characters while the public schemas stay unbounded', async () => {
    // '2025-03-01T10:00:00.' is 20 characters, plus the fraction and 'Z': 43 fraction
    // digits make 64 characters and 44 make 65.
    const timestamp = (fractionDigits: number) => `2025-03-01T10:00:00.${'0'.repeat(fractionDigits)}Z`;
    expect(timestamp(43)).toHaveLength(64);
    expect(timestamp(44)).toHaveLength(65);
    const clientFor = (body: unknown) => new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok(body) });
    const tailWith = (sentAt: string) => clientFor({ messages: [{ text: 'Synthetic row.', sent_at: sentAt }], coverage: { window: 'tail', scanned_rows: 1, truncated: false } });
    const backfillWith = (sentAt: string) => clientFor({ messages: [{ text: 'Synthetic row.', sent_at: sentAt }], coverage: { window: 'backfill', scanned_rows: 1, has_more_before: false } });
    await expect(tailWith(timestamp(43)).readThreadTail('t1')).resolves.toMatchObject({ messages: [{ sent_at: timestamp(43) }] });
    await expect(backfillWith(timestamp(43)).backfillThread('t1', Date.parse(timestamp(43)) + 1000, 25)).resolves.toMatchObject({ messages: [{ sent_at: timestamp(43) }] });
    await expect(tailWith(timestamp(44)).readThreadTail('t1')).rejects.toBeInstanceOf(z.ZodError);
    await expect(backfillWith(timestamp(44)).backfillThread('t1', Date.parse(timestamp(44)) + 1000, 25)).rejects.toBeInstanceOf(z.ZodError);
    // The wire row stays strict: an extra field is still drift under the extended schema.
    await expect(clientFor({ messages: [{ text: 'Synthetic row.', sent_at: timestamp(43), unexpected: 1 }], coverage: { window: 'tail', scanned_rows: 1, truncated: false } }).readThreadTail('t1')).rejects.toBeInstanceOf(z.ZodError);
    // The public contract admits a valid ISO instant with more fractional digits than the
    // wire bound allows, on both message rows and listings.
    expect(conversationMessageSchema.parse({ text: 'Synthetic row.', sent_at: timestamp(100) })).toMatchObject({ sent_at: timestamp(100) });
    expect(listingSchema.parse({
      id: 'synth-listing-001',
      url: 'https://example.com/marketplace/listing/synth-listing-001',
      title: 'Contract item',
      price: 10,
      currency: 'USD',
      location: 'Portland, OR',
      posted_at: timestamp(100),
      updated_at: null,
      description: 'Contract item for timestamp tests.',
      images: [],
      seller: null,
      state: 'active'
    })).toMatchObject({ posted_at: timestamp(100) });
  });

  it('keeps the status as an unknown typed failure when a chunked error body exceeds the error cap', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(64 * 1024).fill(0x78)); }
    });
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => ({ ok: false, status: 400, headers: new Headers(), body: stream } as unknown as Response) });
    const error = await client.listThreads(5).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MautrixMetaHttpError);
    expect(error).not.toBeInstanceOf(MautrixMetaResponseTooLargeError);
    if (error instanceof MautrixMetaHttpError) {
      expect(error.status).toBe(400);
      expect(error.code).toBe('unknown');
    }
  });

  it('keeps the status as an unknown typed failure when the error body exceeds the error cap', async () => {
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async () => new Response('x'.repeat(MAX_ERROR_RESPONSE_BYTES + 1), { status: 400 }) });
    const error = await client.listThreads(5).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(MautrixMetaHttpError);
    expect(error).not.toBeInstanceOf(MautrixMetaResponseTooLargeError);
    if (error instanceof MautrixMetaHttpError) {
      expect(error.status).toBe(400);
      expect(error.code).toBe('unknown');
    }
  });

  it('sends the service credential as a Bearer authorization header on every route', async () => {
    const seen: Headers[] = [];
    const client = new MautrixMetaClient({ baseUrl, serviceToken, fetchImpl: async (input, init) => {
      seen.push(new Headers(init?.headers));
      return ok(bodyFor(String(input)));
    } });
    await client.listThreads(5);
    await client.readThreadTail('synth-meta-thread-001');
    expect(seen).toHaveLength(2);
    for (const headers of seen) {
      expect(headers.get('authorization')).toBe(`Bearer ${serviceToken}`);
    }
  });

  it('sends no authorization header at all when no credential is configured', async () => {
    const seen: Headers[] = [];
    const client = new MautrixMetaClient({ baseUrl, fetchImpl: async (input, init) => {
      seen.push(new Headers(init?.headers));
      return ok(listBody);
    } });
    await client.listThreads(5);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.has('authorization')).toBe(false);
  });

  it('refuses a non-loopback destination without a credential', () => {
    expect(() => new MautrixMetaClient({ baseUrl: 'https://meta.internal.example' }))
      .toThrow(/MAUTRIX_META_SERVICE_TOKEN/);
  });

  it('refuses an invalid credential format and never echoes the value', () => {
    const invalid = 'not a valid token';
    let failure: unknown;
    try {
      new MautrixMetaClient({ baseUrl, serviceToken: invalid });
    } catch (reason) {
      failure = reason;
    }
    expect(failure).toBeInstanceOf(TypeError);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/MAUTRIX_META_SERVICE_TOKEN/);
    expect(message).not.toContain(invalid);
  });

  it('refuses an invalid credential format on a non-loopback destination too', () => {
    expect(() => new MautrixMetaClient({ baseUrl: 'https://meta.internal.example', serviceToken: 'bad token' }))
      .toThrow(/MAUTRIX_META_SERVICE_TOKEN/);
  });

  it('refuses a blank credential on a non-loopback destination', () => {
    // A blank value is not a credential. Treating it as one would let a non-loopback
    // destination start without authentication.
    for (const blank of ['', '   ']) {
      expect(() => new MautrixMetaClient({ baseUrl: 'https://meta.internal.example', serviceToken: blank }))
        .toThrow(/MAUTRIX_META_SERVICE_TOKEN/);
    }
  });

  it('refuses a credential that is not a string', () => {
    // The pattern test alone would coerce null to the text "null" and accept it.
    expect(() => new MautrixMetaClient({ baseUrl: 'https://meta.internal.example', serviceToken: null as unknown as string }))
      .toThrow(/MAUTRIX_META_SERVICE_TOKEN/);
  });

  it('reads the credential once, so a changing options property cannot drop it', async () => {
    // A caller can pass an options object whose property returns a different value on each
    // read. The value that passed the check must be the value the client sends.
    let reads = 0;
    const seen: Headers[] = [];
    const options = {
      baseUrl: 'https://meta.internal.example',
      get serviceToken(): string | undefined {
        reads += 1;
        return reads === 1 ? 'synth-service-token' : undefined;
      },
      fetchImpl: async (_input: unknown, init: { headers?: HeadersInit } | undefined) => {
        seen.push(new Headers(init?.headers));
        return ok(listBody);
      }
    };
    const client = new MautrixMetaClient(options as unknown as ConstructorParameters<typeof MautrixMetaClient>[0]);
    expect(reads).toBe(1);
    await client.listThreads(5);
    expect(seen[0]?.get('authorization')).toBe('Bearer synth-service-token');
  });
});

// The coverage contract (#195): every coverage claim this boundary makes is proven by the
// message rows' own timestamps. A page that cannot carry that proof is a typed failure, not
// a window — never a `truncated: false` claim the transport never proved.
describe('MautrixMetaClient coverage contract', () => {
  const clientFor = (body: unknown) => new MautrixMetaClient({ baseUrl, fetchImpl: async () => ok(body) });
  const tailCoverage = { window: 'tail', scanned_rows: 2, truncated: false };
  const backfillCoverage = { window: 'backfill', scanned_rows: 2, has_more_before: false };
  const boundIso = '2025-11-01T00:00:00.000Z';
  const boundMs = Date.parse(boundIso);

  it('refuses a tail window whose rows carry no timestamps', async () => {
    // The newest end of a tail window is the newest row's own instant. An undated row cannot
    // be placed in the window at all, so the answer is a failure and not an empty window.
    const client = clientFor({
      messages: [{ sender: 'other', text: 'Synthetic undated row.' }],
      coverage: { window: 'tail', scanned_rows: 1, truncated: false }
    });
    await expect(client.readThreadTail('t1')).rejects.toBeInstanceOf(MautrixMetaContractError);
  });

  it('refuses a tail window whose rows are not chronological', async () => {
    // Out-of-order rows cannot say which row is the newest, so the newest end is unproven.
    const client = clientFor({
      messages: [
        { sender: 'other', text: 'Synthetic newer row.', sent_at: '2025-03-01T10:05:00.000Z' },
        { sender: 'other', text: 'Synthetic older row.', sent_at: '2025-03-01T10:00:00.000Z' }
      ],
      coverage: tailCoverage
    });
    await expect(client.readThreadTail('t1')).rejects.toBeInstanceOf(MautrixMetaContractError);
  });

  it('refuses an empty tail window: no rows means no newest end', async () => {
    const client = clientFor({ messages: [], coverage: { window: 'tail', scanned_rows: 0, truncated: false } });
    await expect(client.readThreadTail('t1')).rejects.toBeInstanceOf(MautrixMetaContractError);
  });

  it('refuses a backfill row that is not strictly older than the exclusive bound', async () => {
    // The bound is exclusive: a row at the bound is outside the requested window, and so is a
    // row newer than it. Either would make the returned window a different window than the
    // coverage describes.
    for (const sentAt of [boundIso, '2025-11-01T00:00:00.001Z']) {
      const client = clientFor({
        messages: [{ sender: 'other', text: 'Synthetic out-of-window row.', sent_at: sentAt }],
        coverage: backfillCoverage
      });
      await expect(client.backfillThread('t1', boundMs, 25)).rejects.toBeInstanceOf(MautrixMetaContractError);
    }
  });

  it('refuses a backfill row without a timestamp', async () => {
    const client = clientFor({
      messages: [{ sender: 'other', text: 'Synthetic undated row.' }],
      coverage: backfillCoverage
    });
    await expect(client.backfillThread('t1', boundMs, 25)).rejects.toBeInstanceOf(MautrixMetaContractError);
  });

  it('refuses a backfill page whose rows are not chronological', async () => {
    const client = clientFor({
      messages: [
        { sender: 'other', text: 'Synthetic newer row.', sent_at: '2025-10-31T09:05:00.000Z' },
        { sender: 'other', text: 'Synthetic older row.', sent_at: '2025-10-31T09:00:00.000Z' }
      ],
      coverage: backfillCoverage
    });
    await expect(client.backfillThread('t1', boundMs, 25)).rejects.toBeInstanceOf(MautrixMetaContractError);
  });

  it('accepts a chronological, dated page inside the requested bound', async () => {
    const client = clientFor({
      messages: [
        { sender: 'other', text: 'Synthetic older row.', sent_at: '2025-10-31T09:00:00.000Z' },
        { sender: 'other', text: 'Synthetic newer row.', sent_at: '2025-10-31T09:05:00.000Z' }
      ],
      coverage: backfillCoverage
    });
    await expect(client.backfillThread('t1', boundMs, 25)).resolves.toMatchObject({ coverage: { has_more_before: false } });
  });

  it('accepts an empty backfill page: an exhausted range with no older row is a complete window', async () => {
    // The tail needs at least one row because a window with no rows has no newest end. An
    // empty backfill window is the other case: the range holds no older row at all.
    const client = clientFor({ messages: [], coverage: { window: 'backfill', scanned_rows: 0, has_more_before: false } });
    await expect(client.backfillThread('t1', boundMs, 25)).resolves.toMatchObject({ messages: [], coverage: { has_more_before: false } });
  });
});
