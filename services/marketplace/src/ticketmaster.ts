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

// The path and the object-key occurrence chain are persistent linked nodes: every descent conses
// one node instead of copying the whole path, so a deeply nested response costs O(depth) memory,
// not O(depth^2), and the walk runs on an explicit frame stack instead of the call stack (#367).
type PathNode = { seg: PathSegment; prev: PathNode | null };
type ChainNode = { oid: number; key: string; occ: number; prev: ChainNode | null };

// One underflowed token: the path it sat at plus the object-key occurrences that carried it.
type UnderflowRecord = { path: PathNode | null; chain: ChainNode | null };

// The mapper consults underflow marks for exactly these object-member keys: price-range bounds
// (`min`/`max` in readPriceBound) and page-metadata counts (`size`/`totalElements`/`totalPages`/
// `number` in readPageMeta). Auditing every underflowed token instead would replay each token's
// ancestor chain and re-resolve its path, so a deeply nested ignored field carrying an underflow
// at each level would make the post-scan pass quadratic in the response (#367). Only these keys
// are recorded; the set must stay in step with the keys the mapper reads.
const AUDITED_UNDERFLOW_KEYS = new Set(['min', 'max', 'size', 'totalElements', 'totalPages', 'number']);

// One open container during the walk. `seen`/`key`/`occ` serve objects (per-key occurrence
// counting); `index` serves arrays. `state` is the position within the container.
type ScanFrame = {
  kind: 'object' | 'array';
  oid: number;
  path: PathNode | null;
  chain: ChainNode | null;
  seen: Map<string, number>;
  key: string;
  occ: number;
  index: number;
  state: 'key' | 'value' | 'sep';
};

// Scan the raw body for number tokens that state a nonzero amount but decode to zero, recording
// each only against the object-key occurrence that survives JSON.parse's duplicate-key collapse.
// Runs only after JSON.parse succeeds, so the structure walked is guaranteed valid JSON and an
// invalid body is never silently repaired. Only the significand states an amount, so `0e-400` is
// a genuine zero and is never recorded.
function markUnderflowedNumbers(body: string, payload: unknown): TicketmasterUnderflow {
  const underflowed = new TicketmasterUnderflow();
  const records: UnderflowRecord[] = [];
  // oid -> final per-key occurrence counts, captured as each object closes.
  const finalCounts = new Map<number, Map<string, number>>();
  let nextOid = 1;
  const stack: ScanFrame[] = [];
  let pos = 0;

  // A value just completed; its container now expects a separator or its close bracket.
  const valueDone = (): void => {
    const parent = stack[stack.length - 1];
    if (parent !== undefined) parent.state = 'sep';
  };

  const closeFrame = (): void => {
    const frame = stack.pop()!;
    if (frame.kind === 'object') finalCounts.set(frame.oid, frame.seen);
    pos += 1;
    valueDone();
  };

  // Scan one value at `pos`, threading the persistent path/chain for the occurrence audit.
  const scanValue = (path: PathNode | null, chain: ChainNode | null): void => {
    const char = body[pos] ?? '';
    if (char === '{' || char === '[') {
      stack.push({
        kind: char === '{' ? 'object' : 'array',
        oid: nextOid++,
        path,
        chain,
        seen: new Map(),
        key: '',
        occ: 0,
        index: 0,
        state: char === '{' ? 'key' : 'value'
      });
      pos += 1;
      return;
    }
    if (char === '"') {
      pos = skipString(body, pos);
      valueDone();
      return;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const end = scanNumber(body, pos);
      if (path !== null && 'key' in path.seg && AUDITED_UNDERFLOW_KEYS.has(path.seg.key)) {
        const token = body.slice(pos, end);
        if (tokenUnderflowsToZero(token)) records.push({ path, chain });
      }
      pos = end;
      valueDone();
      return;
    }
    if (body.startsWith('true', pos)) { pos += 4; valueDone(); return; }
    if (body.startsWith('false', pos)) { pos += 5; valueDone(); return; }
    if (body.startsWith('null', pos)) { pos += 4; valueDone(); return; }
    pos += 1;
    valueDone();
  };

  while (pos < body.length) {
    pos = skipWhitespace(body, pos);
    if (pos >= body.length) break;
    const char = body[pos]!;
    const frame = stack[stack.length - 1];
    if (frame === undefined) {
      scanValue(null, null);
      continue;
    }
    if (frame.kind === 'object') {
      if (frame.state === 'key') {
        if (char === '}') { closeFrame(); continue; }
        if (char === '"') {
          const key = readStringValue(body, pos);
          pos = key.end;
          const occ = (frame.seen.get(key.value) ?? 0) + 1;
          frame.seen.set(key.value, occ);
          frame.key = key.value;
          frame.occ = occ;
          pos = skipWhitespace(body, pos);
          if (body[pos] === ':') pos += 1;
          frame.state = 'value';
          continue;
        }
        break;
      }
      if (frame.state === 'value') {
        scanValue(
          { seg: { key: frame.key }, prev: frame.path },
          { oid: frame.oid, key: frame.key, occ: frame.occ, prev: frame.chain }
        );
        continue;
      }
      if (char === ',') { pos += 1; frame.state = 'key'; continue; }
      if (char === '}') { closeFrame(); continue; }
      break;
    }
    if (frame.state === 'value') {
      if (char === ']') { closeFrame(); continue; }
      scanValue({ seg: { index: frame.index }, prev: frame.path }, frame.chain);
      continue;
    }
    if (char === ',') { pos += 1; frame.index += 1; frame.state = 'value'; continue; }
    if (char === ']') { closeFrame(); continue; }
    break;
  }

  for (const record of records) {
    if (!everyOccurrenceIsLast(record.chain, finalCounts)) continue;
    const resolved = resolveUnderflowPath(payload, record.path);
    if (resolved !== null) underflowed.mark(resolved.parent, resolved.key);
  }
  return underflowed;
}

// A recorded token survives only when every object key on its path was that key's last occurrence
// in its container; a duplicate key overwritten by a later occurrence states no surviving amount,
// so it must not mark the property JSON.parse actually kept (#367).
function everyOccurrenceIsLast(chain: ChainNode | null, finalCounts: Map<number, Map<string, number>>): boolean {
  for (let node = chain; node !== null; node = node.prev) {
    const counts = finalCounts.get(node.oid);
    if (counts === undefined || counts.get(node.key) !== node.occ) return false;
  }
  return true;
}

// Walk a recorded path against the decoded payload and return the object member it names, or null
// when the path does not land on an object member. The mapper only consults object members, so a
// path ending in an array element is never marked.
function resolveUnderflowPath(payload: unknown, path: PathNode | null): { parent: object; key: string | number } | null {
  const segments: PathSegment[] = [];
  for (let node = path; node !== null; node = node.prev) segments.push(node.seg);
  segments.reverse();
  if (segments.length === 0) return null;
  let parent: unknown = payload;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if ('index' in segment) {
      if (!Array.isArray(parent)) return null;
      parent = parent[segment.index];
    } else {
      if (parent === null || typeof parent !== 'object') return null;
      parent = (parent as Record<string, unknown>)[segment.key];
    }
  }
  if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) return null;
  const last = segments[segments.length - 1]!;
  return { parent, key: 'index' in last ? last.index : last.key };
}

// Only the significand states an amount: `1e-400` states one and underflows, `0e-400` states
// exactly zero and does not.
function tokenUnderflowsToZero(token: string): boolean {
  const significand = token.split(/[eE]/)[0] ?? token;
  return /[1-9]/.test(significand) && Number(token) === 0;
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
