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

  async searchEvents(query: string, options: TicketmasterSearchOptions, signal?: AbortSignal): Promise<unknown> {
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

  async getEvent(id: string, signal?: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ apikey: this.apiKey });
    return this.apiRequest(`/discovery/v2/events/${encodeURIComponent(id)}.json?${params}`, signal);
  }

  private async apiRequest(path: string, signal?: AbortSignal): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { Accept: 'application/json' }, signal
    });
    if (!response.ok) throw await responseError(response);
    const body = await response.text();
    return JSON.parse(preserveUnderflowedNumbers(body));
  }
}

// A JSON number that states a nonzero amount but decodes to zero (`1e-400` -> +0) is
// indistinguishable from a genuine zero after decoding. Rather than refuse the whole response,
// each is rewritten to a sentinel the mapper refuses only where it examines an applicable price
// bound, so underflow past the limit or in a currency-less range cannot fail the result (#367).
const UNDERFLOW_SENTINEL_KEY = '__ticketmasterUnderflow';
const UNDERFLOW_SENTINEL_JSON = `{"${UNDERFLOW_SENTINEL_KEY}":true}`;

export function isTicketmasterUnderflowSentinel(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (value as Record<string, unknown>)[UNDERFLOW_SENTINEL_KEY] === true;
}

function preserveUnderflowedNumbers(body: string): string {
  const ranges: Array<[number, number]> = [];
  let inString = false;
  let escaped = false;
  let tokenStart = -1;
  const endToken = (end: number): void => {
    const start = tokenStart;
    const token = body.slice(start, end);
    tokenStart = -1;
    // Only the significand states an amount, so `0e-400` is a genuine zero, not underflow.
    const significand = token.split(/[eE]/)[0] ?? token;
    if (/[1-9]/.test(significand) && Number(token) === 0) ranges.push([start, end]);
  };
  for (let i = 0; i < body.length; i++) {
    const char = body[i] ?? '';
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (tokenStart === -1) {
      if (char === '-' || (char >= '0' && char <= '9')) tokenStart = i;
      continue;
    }
    if (char === '-' || char === '+' || char === '.' || char === 'e' || char === 'E' || (char >= '0' && char <= '9')) continue;
    endToken(i);
  }
  if (tokenStart !== -1) endToken(body.length);
  if (ranges.length === 0) return body;
  let result = '';
  let last = 0;
  for (const [start, end] of ranges) {
    result += body.slice(last, start) + UNDERFLOW_SENTINEL_JSON;
    last = end;
  }
  return result + body.slice(last);
}

async function responseError(response: Response): Promise<TicketmasterHttpError> {
  // Consume the error body before throwing so the keep-alive connection is released and
  // reused instead of pinned until GC (#258).
  await drainErrorBody(response);
  // Normalization (blank/negative/nonnumeric/out-of-range → no hint, fraction truncated) is
  // shared with the other provider clients in retry-after.ts.
  return new TicketmasterHttpError(response.status, normalizeRetryAfterHeader(response.headers.get('retry-after')));
}
