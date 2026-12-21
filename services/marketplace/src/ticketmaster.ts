import { drainErrorBody } from './error-body.js';
import { normalizeRetryAfterHeader } from './retry-after.js';
import { resolveCredentialBaseUrl } from './credential-url.js';

export interface TicketmasterClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface TicketmasterSearchOptions {
  city?: string;
  startDate?: string;
  endDate?: string;
  countryCode?: string;
  stateCode?: string;
  classificationName?: string;
  sort?: string;
  pageIndex?: number;
  limit: number;
}

export class TicketmasterHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number) {
    super(`Ticketmaster API returned HTTP ${status}`);
    this.name = 'TicketmasterHttpError';
  }
}

export class TicketmasterClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiKey: string;

  constructor(options: TicketmasterClientOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
    if (typeof options.apiKey !== 'string' || !options.apiKey.trim()) throw new TypeError('apiKey must not be empty');
    // The Discovery API key travels as a query parameter; destination restriction
    // shared with the other provider clients (see credential-url.ts).
    this.baseUrl = resolveCredentialBaseUrl(
      options.baseUrl ?? 'https://app.ticketmaster.com',
      ['app.ticketmaster.com'],
      'baseUrl must be https://app.ticketmaster.com or a loopback test address'
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiKey = options.apiKey;
  }

  async searchEvents(query: string, options: TicketmasterSearchOptions, signal?: AbortSignal): Promise<TicketmasterDecodedResponse> {
    const params = new URLSearchParams({ apikey: this.apiKey, keyword: query, size: String(options.limit) });
    if (options.city !== undefined) params.set('city', options.city);
    // The user-supplied bounds are calendar dates (YYYY-MM-DD), not instants. Mapping them to
    // `startDateTime`/`endDateTime` would treat local-midnight in the event's timezone as a UTC
    // instant and silently drop late-evening shows on `end_date` while admitting events from the
    // previous local day. Discovery's documented `localStartDateTime` / `localEndDateTime`
    // parameters filter by the event's own local clock, which is the semantics a calendar date
    // implies. The bare `T00:00:00` / `T23:59:59` (no `Z`) is intentional — the provider reads
    // the value as the local event time.
    if (options.startDate !== undefined) params.set('localStartDateTime', `${options.startDate}T00:00:00`);
    if (options.endDate !== undefined) params.set('localEndDateTime', `${options.endDate}T23:59:59`);
    // Values arrive pre-validated from the backend; map them to the documented Discovery parameter names.
    if (options.countryCode !== undefined) params.set('countryCode', options.countryCode);
    if (options.stateCode !== undefined) params.set('stateCode', options.stateCode);
    if (options.classificationName !== undefined) params.set('classificationName', options.classificationName);
    if (options.sort !== undefined) params.set('sort', options.sort);
    if (options.pageIndex !== undefined) params.set('page', String(options.pageIndex));
    return this.apiRequest(`/discovery/v2/events.json?${params}`, signal);
  }

  async getEvent(id: string, signal?: AbortSignal): Promise<TicketmasterDecodedResponse> {
    const params = new URLSearchParams({ apikey: this.apiKey });
    return this.apiRequest(`/discovery/v2/events/${encodeURIComponent(id)}.json?${params}`, signal);
  }

  private async apiRequest(path: string, signal?: AbortSignal): Promise<TicketmasterDecodedResponse> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { Accept: 'application/json' }, signal
    });
    if (!response.ok) throw await responseError(response);
    const body = await response.text();
    const payload = JSON.parse(body);
    return { payload, underflowed: markUnderflowedNumbers(body, payload) };
  }
}

// A JSON number that states a nonzero amount but decodes to zero (`1e-400` -> +0) is
// indistinguishable from a genuine zero after decoding. The response is never rewritten, so a
// malformed field stays malformed; instead each underflowed number is recorded by the identity of
// the object and key that carried it. The mapper consults those marks only where it examines an
// applicable price bound or page-metadata count, so underflow past the caller's limit or in a
// currency-less range cannot fail the result, and no value ever takes on a shape a validator
// would accept (#367).
export class TicketmasterUnderflow {
  private readonly marks = new Map<object, Set<string | number>>();

  mark(parent: object, key: string | number): void {
    let keys = this.marks.get(parent);
    if (keys === undefined) {
      keys = new Set();
      this.marks.set(parent, keys);
    }
    keys.add(key);
  }

  isUnderflowed(parent: object, key: string | number): boolean {
    return this.marks.get(parent)?.has(key) === true;
  }
}

export interface TicketmasterDecodedResponse {
  payload: unknown;
  underflowed: TicketmasterUnderflow;
}

// A path segment from the response root to a value: an object key or an array index.
type PathSegment = { key: string } | { index: number };

// Scan the raw body for underflowed number tokens and resolve each to the decoded object and key
// that carried it. Runs only after JSON.parse succeeds, so the structure walked is guaranteed
// valid JSON and an invalid body is never silently repaired. Only the significand states an
// amount, so `0e-400` is a genuine zero and is never marked.
function markUnderflowedNumbers(body: string, payload: unknown): TicketmasterUnderflow {
  const underflowed = new TicketmasterUnderflow();
  const paths: PathSegment[][] = [];
  scanValue(body, 0, [], paths);
  for (const path of paths) {
    if (path.length === 0) continue;
    let parent: unknown = payload;
    for (let i = 0; i < path.length - 1; i++) {
      const segment = path[i]!;
      if ('index' in segment) {
        if (!Array.isArray(parent)) { parent = undefined; break; }
        parent = parent[segment.index];
      } else {
        if (parent === null || typeof parent !== 'object') { parent = undefined; break; }
        parent = (parent as Record<string, unknown>)[segment.key];
      }
    }
    const last = path[path.length - 1]!;
    if (parent !== null && typeof parent === 'object' && !Array.isArray(parent)) {
      underflowed.mark(parent, 'key' in last ? last.key : last.index);
    }
  }
  return underflowed;
}

function scanValue(body: string, pos: number, path: PathSegment[], paths: PathSegment[][]): number {
  pos = skipWhitespace(body, pos);
  const char = body[pos] ?? '';
  if (char === '{') return scanObject(body, pos + 1, path, paths);
  if (char === '[') return scanArray(body, pos + 1, path, paths);
  if (char === '"') return skipString(body, pos);
  if (char === '-' || (char >= '0' && char <= '9')) {
    const end = scanNumber(body, pos);
    const token = body.slice(pos, end);
    const significand = token.split(/[eE]/)[0] ?? token;
    if (/[1-9]/.test(significand) && Number(token) === 0) paths.push(path);
    return end;
  }
  if (body.startsWith('true', pos)) return pos + 4;
  if (body.startsWith('false', pos)) return pos + 5;
  if (body.startsWith('null', pos)) return pos + 4;
  return pos + 1;
}

function scanObject(body: string, pos: number, path: PathSegment[], paths: PathSegment[][]): number {
  pos = skipWhitespace(body, pos);
  if (body[pos] === '}') return pos + 1;
  while (true) {
    pos = skipWhitespace(body, pos);
    if (body[pos] !== '"') break;
    const key = readStringValue(body, pos);
    pos = skipWhitespace(body, key.end);
    if (body[pos] === ':') pos++;
    pos = scanValue(body, pos, [...path, { key: key.value }], paths);
    pos = skipWhitespace(body, pos);
    if (body[pos] === ',') { pos++; continue; }
    break;
  }
  return pos + 1;
}

function scanArray(body: string, pos: number, path: PathSegment[], paths: PathSegment[][]): number {
  pos = skipWhitespace(body, pos);
  if (body[pos] === ']') return pos + 1;
  let index = 0;
  while (true) {
    pos = scanValue(body, pos, [...path, { index }], paths);
    pos = skipWhitespace(body, pos);
    if (body[pos] === ',') { pos++; index++; continue; }
    break;
  }
  return pos + 1;
}

function skipWhitespace(body: string, pos: number): number {
  while (pos < body.length) {
    const char = body[pos] ?? '';
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') pos++;
    else break;
  }
  return pos;
}

function skipString(body: string, pos: number): number {
  let i = pos + 1;
  while (i < body.length) {
    const char = body[i] ?? '';
    if (char === '\\') { i += 2; continue; }
    if (char === '"') return i + 1;
    i++;
  }
  return i;
}

function readStringValue(body: string, pos: number): { value: string; end: number } {
  const end = skipString(body, pos);
  const raw = body.slice(pos, end);
  try {
    return { value: JSON.parse(raw) as string, end };
  } catch {
    return { value: raw, end };
  }
}

function scanNumber(body: string, pos: number): number {
  let i = pos;
  while (i < body.length) {
    const char = body[i] ?? '';
    if (char === '-' || char === '+' || char === '.' || char === 'e' || char === 'E' || (char >= '0' && char <= '9')) i++;
    else break;
  }
  return i;
}

async function responseError(response: Response): Promise<TicketmasterHttpError> {
  // Consume the error body before throwing so the keep-alive connection is released and
  // reused instead of pinned until GC (#258).
  await drainErrorBody(response);
  // Normalization (blank/negative/nonnumeric/out-of-range → no hint, fraction truncated) is
  // shared with the other provider clients in retry-after.ts.
  return new TicketmasterHttpError(response.status, normalizeRetryAfterHeader(response.headers.get('retry-after')));
}
