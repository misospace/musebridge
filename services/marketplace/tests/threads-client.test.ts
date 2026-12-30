import { describe, expect, it } from 'vitest';
import { ThreadsClient, ThreadsHttpError, ThreadsResponseTooLargeError } from '../src/threads.js';

const options = { accessToken: 'synthetic-token', threadsUserId: 'synthetic-user-id', baseUrl: 'http://localhost' };
const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // keeps step with MAX_RESPONSE_BYTES in src/threads.ts
const padToJson = (total: number) => {
  const shell = '{"id":"synthetic","filler":""}';
  return `{"id":"synthetic","filler":"${'x'.repeat(total - shell.length)}"}`;
};

describe('ThreadsClient', () => {
  it('sends the Bearer header, the documented fields list, and threads_user_id in the path', async () => {
    let seenUrl = '';
    let seenHeaders: Headers | undefined;
    const client = new ThreadsClient({ ...options, fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return ok({ data: [] });
    } });
    await client.listOwnPosts({ limit: 5 });
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/synthetic-user-id/threads');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('fields')).toContain('id');
    expect(url.searchParams.get('fields')).toContain('media_type');
    expect(url.searchParams.get('fields')).toContain('permalink');
    expect(url.searchParams.get('fields')).toContain('text');
    expect(url.searchParams.get('fields')).toContain('timestamp');
    // `threads_user_id` is mapped from `owner.id`, so `owner` must be requested or every
    // live post would map to `threads_user_id: null`.
    expect(url.searchParams.get('fields')).toContain('owner');
    expect(url.searchParams.get('fields')).toContain('reply_count');
    expect(url.searchParams.get('fields')).toContain('like_count');
    expect(url.searchParams.get('since')).toBeNull();
    expect(seenHeaders?.get('authorization')).toBe('Bearer synthetic-token');
    expect(seenHeaders?.get('accept')).toBe('application/json');
  });

  it('requests the own profile on the configured account path with the exact documented field projection', async () => {
    let seenUrl = '';
    let seenHeaders: Headers | undefined;
    const client = new ThreadsClient({ ...options, fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return ok({ id: 'synthetic-user-id', username: 'synth_user' });
    } });
    await client.getOwnProfile();
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/synthetic-user-id');
    // Exact documented projection for #283: only what the mapper interprets, and never the
    // also-retrievable `recently_searched_keywords` field.
    expect(url.searchParams.get('fields')).toBe('id,username,name,threads_profile_picture_url,threads_biography,is_verified');
    expect(seenHeaders?.get('authorization')).toBe('Bearer synthetic-token');
    expect(seenHeaders?.get('accept')).toBe('application/json');
  });

  it('forwards the abort signal on the profile request', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const client = new ThreadsClient({ ...options, fetchImpl: async (_input, init) => {
      seenSignal = init?.signal ?? undefined;
      return ok({ id: 'synthetic-user-id', username: 'synth_user' });
    } });
    await client.getOwnProfile(controller.signal);
    expect(seenSignal).toBe(controller.signal);
  });

  it('forwards the optional since calendar date verbatim', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listOwnPosts({ limit: 5, since: '2025-04-01' });
    const url = new URL(seenUrl);
    expect(url.searchParams.get('since')).toBe('2025-04-01');
  });

  it('forwards the optional after cursor for posts and replies', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listOwnPosts({ limit: 5, after: 'cursor-abc' });
    expect(new URL(seenUrl).searchParams.get('after')).toBe('cursor-abc');
    await client.listReplies({ mediaId: 'synth-thread-001', after: 'cursor-xyz' });
    expect(new URL(seenUrl).searchParams.get('after')).toBe('cursor-xyz');
  });

  it('omits an empty after cursor', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listOwnPosts({ limit: 5, after: '' });
    expect(new URL(seenUrl).searchParams.get('after')).toBeNull();
    await client.listReplies({ mediaId: 'synth-thread-001', after: '' });
    expect(new URL(seenUrl).searchParams.get('after')).toBeNull();
  });

  it('requests mentions on the operator path with the posts field projection', async () => {
    let seenUrl = '';
    let seenHeaders: Headers | undefined;
    const client = new ThreadsClient({ ...options, fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return ok({ data: [] });
    } });
    await client.listMentions({ limit: 7, since: '2025-04-01', after: 'mentions-cursor-1' });
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/synthetic-user-id/mentions');
    expect(url.searchParams.get('limit')).toBe('7');
    // Mentions documents `since` as a Unix timestamp (unlike the user-posts endpoints'
    // date form), so the client converts the calendar date to UTC-midnight seconds.
    expect(url.searchParams.get('since')).toBe('1743465600');
    expect(url.searchParams.get('after')).toBe('mentions-cursor-1');
    // Mentions return Threads media objects, so the projection matches the user-posts
    // endpoints — including `owner`, because a mention's `threads_user_id` maps from the
    // mentioning author's `owner.id`.
    for (const field of ['id', 'media_type', 'permalink', 'text', 'timestamp', 'owner', 'reply_count', 'like_count']) {
      expect(url.searchParams.get('fields')).toContain(field);
    }
    expect(seenHeaders?.get('authorization')).toBe('Bearer synthetic-token');
  });

  it('omits absent and empty optional params on mentions requests', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listMentions({ limit: 5 });
    expect(new URL(seenUrl).searchParams.get('since')).toBeNull();
    expect(new URL(seenUrl).searchParams.get('after')).toBeNull();
    await client.listMentions({ limit: 5, after: '' });
    expect(new URL(seenUrl).searchParams.get('after')).toBeNull();
  });

  it('enforces the mentions since lower bound at the client boundary', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    // First whole UTC date whose midnight satisfies `>= 1688540400`.
    await client.listMentions({ limit: 5, since: '2023-07-06' });
    expect(new URL(seenUrl).searchParams.get('since')).toBe('1688601600');
    // 2023-07-05T00:00Z is below the documented bound: the client refuses before any request.
    seenUrl = '';
    await expect(client.listMentions({ limit: 5, since: '2023-07-05' })).rejects.toBeInstanceOf(TypeError);
    expect(seenUrl).toBe('');
    await expect(client.listMentions({ limit: 5, since: 'not-a-date' })).rejects.toBeInstanceOf(TypeError);
    // Day-invalid strings roll over under Date.UTC; the round-trip guard rejects them too.
    await expect(client.listMentions({ limit: 5, since: '2025-02-30' })).rejects.toBeInstanceOf(TypeError);
    expect(seenUrl).toBe('');
  });

  it('fetches a replies tree by media id with the documented fields list', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listReplies({ mediaId: 'synth-thread-001' });
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/synth-thread-001/replies');
    expect(url.searchParams.get('fields')).toContain('id');
    expect(url.searchParams.get('fields')).toContain('permalink');
    expect(url.searchParams.get('fields')).toContain('text');
    // Same as the posts projection: a reply's `threads_user_id` comes from `owner.id`.
    expect(url.searchParams.get('fields')).toContain('owner');
  });

  it('url-encodes path segments that contain reserved characters', async () => {
    let seenUrl = '';
    const client = new ThreadsClient({ ...options, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
    await client.listReplies({ mediaId: 'media/with/slashes' });
    const url = new URL(seenUrl);
    expect(url.pathname).toBe('/media%2Fwith%2Fslashes/replies');
  });

  it('exposes a 401 as a typed HTTP error and never logs the token', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 401 }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ name: 'ThreadsHttpError', status: 401 });
  });

  it('consumes the error response body before throwing so the connection is released', async () => {
    let errorResponse: Response | undefined;
    const client = new ThreadsClient({ ...options, fetchImpl: async () => {
      errorResponse = new Response('synthetic upstream failure', { status: 429, headers: { 'retry-after': '9' } });
      return errorResponse;
    } });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ name: 'ThreadsHttpError', status: 429, retryAfter: 9 });
    // An undrained error body pins the keep-alive socket until GC (#258); bodyUsed proves
    // the error path read it.
    expect(errorResponse?.bodyUsed).toBe(true);
  });

  it('still throws the typed HTTP error when the error body itself fails', async () => {
    const broken = new ReadableStream({ start(controller) { controller.error(new Error('synthetic body failure')); } });
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response(broken, { status: 429 }) });
    await expect(client.listReplies({ mediaId: 'synth-thread-001' })).rejects.toMatchObject({ name: 'ThreadsHttpError', status: 429 });
  });

  it('preserves a numeric retry-after on 429', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '9' } }) });
    await expect(client.listReplies({ mediaId: 'synth-thread-001' })).rejects.toMatchObject({ status: 429, retryAfter: 9 });
  });

  it('treats a missing retry-after as no hint, not zero', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429 }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('truncates a malformed fractional retry-after to an integer', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '2.5' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: 2 });
  });

  it('treats a negative retry-after as no hint', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '-5' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a nonnumeric retry-after as no hint', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': 'later' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('drops a retry-after that is not a plain decimal delay', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '1e21' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('drops a retry-after beyond the safe integer range', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '9007199254740992' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a malformed-syntax retry-after as no hint', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '1e3' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('preserves a retry-after at the maximum safe integer', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '9007199254740991' } }) });
    await expect(client.listReplies({ mediaId: 'synth-thread-001' })).rejects.toMatchObject({ status: 429, retryAfter: 9007199254740991 });
  });

  it('treats a blank retry-after as no hint, not zero', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('treats a whitespace-only retry-after as no hint, not zero', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '   ' } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toMatchObject({ status: 429, retryAfter: undefined });
  });

  it('decodes a valid response at the byte cap', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response(padToJson(MAX_RESPONSE_BYTES), { status: 200 }) });
    await expect(client.listOwnPosts({ limit: 1 })).resolves.toMatchObject({ id: 'synthetic' });
  });

  it('refuses a response one byte over the cap', async () => {
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response(padToJson(MAX_RESPONSE_BYTES + 1), { status: 200 }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toBeInstanceOf(ThreadsResponseTooLargeError);
  });

  it('cancels a chunked stream that crosses the cap when the declared length lies', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78)); },
      cancel() { cancelled = true; }
    });
    const client = new ThreadsClient({ ...options, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toBeInstanceOf(ThreadsResponseTooLargeError);
    expect(cancelled).toBe(true);
  });

  it('cancels an over-length declared body without streaming it', async () => {
    let cancelled = false;
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { produced += 1; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; }
    });
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toBeInstanceOf(ThreadsResponseTooLargeError);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(64);
  });

  it('refuses an over-length declared body when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({ cancel() { return Promise.reject(new Error('synthetic cancel failure')); } });
    const client = new ThreadsClient({ ...options, fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) } }) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toBeInstanceOf(ThreadsResponseTooLargeError);
  });

  it('refuses a chunked stream that crossed the cap when cancelling it fails', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(0x78)); },
      cancel() { return Promise.reject(new Error('synthetic cancel failure')); }
    });
    const client = new ThreadsClient({ ...options, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: stream } as unknown as Response) });
    await expect(client.listOwnPosts({ limit: 1 })).rejects.toBeInstanceOf(ThreadsResponseTooLargeError);
  });

  it('validates constructor credentials and restricts the credential destination', () => {
    expect(() => new ThreadsClient({ ...options, accessToken: '  ' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, accessToken: '' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, threadsUserId: '' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, threadsUserId: '  ' })).toThrow(TypeError);
    // Credential-destination restriction: the bearer token travels on every call, so
    // only the official Threads Graph host (HTTPS) and the loopback test seam are
    // acceptable targets. There is deliberately no env var that can move this.
    expect(() => new ThreadsClient({ ...options, baseUrl: 'https://graph.threads.net' })).not.toThrow();
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://127.0.0.1:4123' })).not.toThrow();
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://localhost:4123' })).not.toThrow();
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://[::1]:4123' })).not.toThrow();
    expect(() => new ThreadsClient({ ...options, baseUrl: 'https://evil.example.com' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://graph.threads.net' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, baseUrl: 'https://user:pass@graph.threads.net' })).toThrow(TypeError);
    expect(ThreadsHttpError).toBeDefined();
  });

  it('normalizes bare query/fragment markers and surrounding whitespace out of the request URL', async () => {
    // #216: an empty trailing `?`/`#` or surrounding whitespace used to pass validation
    // unchanged and then corrupt the concatenated API route (path moved into the query
    // or fragment, or an invalid URL). The captured request must carry the API route in
    // the pathname with the real query, not just construct successfully.
    for (const baseUrl of [
      'https://graph.threads.net?',
      'https://graph.threads.net#',
      'https://graph.threads.net ',
      '  https://graph.threads.net  ',
      'http://localhost?',
      'http://localhost#',
      'http://localhost ',
      'http://127.0.0.1:8080',
      'http://localhost:80'
    ]) {
      let seenUrl = '';
      const client = new ThreadsClient({ ...options, baseUrl, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
      await client.listOwnPosts({ limit: 5 });
      const url = new URL(seenUrl);
      expect(url.pathname).toBe('/synthetic-user-id/threads');
      expect(url.searchParams.get('limit')).toBe('5');
      expect(url.searchParams.get('fields')).toContain('permalink');
      expect(url.hash).toBe('');
    }
  });

  it('preserves a supported base path when normalizing', async () => {
    for (const baseUrl of ['http://localhost/api/v1.0', 'http://localhost/api/v1.0/']) {
      let seenUrl = '';
      const client = new ThreadsClient({ ...options, baseUrl, fetchImpl: async (input) => { seenUrl = String(input); return ok({ data: [] }); } });
      await client.listOwnPosts({ limit: 5 });
      const url = new URL(seenUrl);
      expect(url.pathname).toBe('/api/v1.0/synthetic-user-id/threads');
      expect(url.searchParams.get('limit')).toBe('5');
    }
  });

  it('still refuses base URLs with a nonempty query or fragment', () => {
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://localhost?a=1' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, baseUrl: 'http://localhost#frag' })).toThrow(TypeError);
    expect(() => new ThreadsClient({ ...options, baseUrl: 'https://graph.threads.net?access_token=steal' })).toThrow(TypeError);
  });
});
