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

export class TicketmasterResponseTooLargeError extends Error {
  constructor() {
    super('Ticketmaster response exceeded the maximum size');
    this.name = 'TicketmasterResponseTooLargeError';
  }
}

export class TicketmasterAuditBudgetError extends Error {
  constructor() {
    super('Ticketmaster response exceeded the audit budget');
    this.name = 'TicketmasterAuditBudgetError';
  }
}

// A documented page is at most 200 events, so a legit Discovery response stays well under this
// cap; it bounds the decode and the per-container underflow audit before either allocates.
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// The audit allocates bookkeeping only on the mapper's examined paths, and the deepest examined
// container (a price range under a search envelope) sits a handful of levels down, so open frames
// are bounded by the examined nesting, not by a budget. What remains to bound is what the audit
// keeps: an examined token retains its whole descent chain, and a body under the byte cap can hold
// many chains at once. A documented response never approaches this budget; scan-time retention
// (which still holds occurrences a duplicate key will discard) stays bounded by the examined paths
// under the byte cap, the budget is adjudicated against the surviving frames, so discarded or
// irrelevant content alone can never refuse a body, and surviving drifted examined content that
// crosses it is refused typed (#367).
const MAX_AUDIT_RETAINED_FRAMES = 65_536;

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
    // The backend mapper maps events until it holds `limit` of them, so it can never examine a
    // bound in a later row; the audit scopes its bookkeeping by the same cutoff (#367).
    return this.apiRequest(`/discovery/v2/events.json?${params}`, { kind: 'search', maxEvents: options.limit }, signal);
  }

  async getEvent(id: string, signal?: AbortSignal): Promise<TicketmasterDecodedResponse> {
    const params = new URLSearchParams({ apikey: this.apiKey });
    return this.apiRequest(`/discovery/v2/events/${encodeURIComponent(id)}.json?${params}`, { kind: 'event' }, signal);
  }

  private async apiRequest(path: string, target: AuditTarget, signal?: AbortSignal): Promise<TicketmasterDecodedResponse> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { Accept: 'application/json' }, signal
    });
    if (!response.ok) throw await responseError(response);
    const body = await readBoundedBody(response);
    const payload = JSON.parse(body);
    return { payload, underflowed: markUnderflowedNumbers(body, payload, target) };
  }
}

// Read the success body with a hard byte cap, cancelling as soon as the stream crosses it, so
// neither JSON.parse nor the underflow audit ever sees an unbounded body (#367). The header is a
// fast path only; the count over the chunks is what enforces the cap. Either refusal cancels the
// stream it abandons, because a provider that stalls after sending headers must not keep the
// connection occupied after the tool has returned, and a cancellation that fails never masks the
// typed size error.
async function readBoundedBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new TicketmasterResponseTooLargeError();
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value !== undefined) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new TicketmasterResponseTooLargeError();
        }
        chunks.push(value);
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  let body = '';
  for (const chunk of chunks) body += decoder.decode(chunk, { stream: true });
  return body + decoder.decode();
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

// Where a value sits inside its parent container: an object member with the occurrence count the
// scan assigned that key, or an array element position.
type Slot = { kind: 'object'; key: string; occ: number } | { kind: 'array'; index: number };

// Which response the mapper will read, so the audit knows which paths its marks can ever reach:
// a search maps the envelope's `page` metadata and the `priceRanges` of the first `maxEvents`
// rows; a fetch maps the payload root's own `priceRanges` (#367).
export type AuditTarget = { kind: 'search'; maxEvents: number } | { kind: 'event' };

// Where a scanned container sits relative to the mapper's examined paths. Only a `meta` or
// `range` container can record an underflow token; the other states exist only to reach them.
// Everything under a field the mapper never reads stays `off` and takes no part in the audit's
// bookkeeping (#367).
type FrameScope = 'off' | 'root' | 'meta' | 'embedded' | 'events' | 'event' | 'ranges' | 'range';

// The keys the mapper consults, per examined container: page-metadata counts in readPageMeta and
// price-range bounds in readPriceBound. These sets must stay in step with the keys the mapper reads.
const PAGE_META_KEYS = new Set(['size', 'totalElements', 'totalPages', 'number']);
const PRICE_BOUND_KEYS = new Set(['min', 'max']);

// One step down the examined-path tree. The path names mirror the mapper's reads: `page` and
// `_embedded` on a search envelope, `events` rows below the caller's limit, `priceRanges` on an
// examined event or on a fetched root. A range is only examined when it carries a non-empty
// string currency, but that is a value fact the range frame proves itself when it closes.
function frameScope(target: AuditTarget, parent: FrameScope, slot: Slot | null): FrameScope {
  if (slot === null) return 'root';
  if (slot.kind === 'array') {
    if (parent === 'events') return target.kind === 'search' && slot.index < target.maxEvents ? 'event' : 'off';
    if (parent === 'ranges') return 'range';
    return 'off';
  }
  switch (parent) {
    case 'root':
      if (target.kind !== 'search') return slot.key === 'priceRanges' ? 'ranges' : 'off';
      if (slot.key === 'page') return 'meta';
      if (slot.key === '_embedded') return 'embedded';
      return 'off';
    case 'embedded':
      return slot.key === 'events' ? 'events' : 'off';
    case 'event':
      return slot.key === 'priceRanges' ? 'ranges' : 'off';
    default:
      return 'off';
  }
}

// One container during the walk. `obj` mirrors the payload container the raw body sits in, but is
// resolved only in the final pass, and only for frames whose whole descent chain survived
// duplicate-key collapse. The scan never dereferences the decoded payload, so a discarded subtree
// — an ignored field overwritten with a value of a different shape, where the mirror would land on
// null or a primitive — can never crash the walk (#367). `descentKey`/`descentOcc` record an
// object-parent descent, `descentIndex` an array-parent one. `seen`/`curKey`/`curOcc` serve objects
// (per-key occurrence counting); `index` serves arrays; `state` is the position within the container.
// `scope` is the frame's place on the mapper's examined paths, and `currencyApplicable` is the
// range frame's note of its latest-scanned `currency` value: a non-empty string, which is what
// makes the mapper read the range's bounds. `seen`, `tokens`, and `survivors` stay null until the
// container's content needs them, and a frame joins the retained `frames` list only when it closes
// carrying a surviving examined token, so a subtree the mapper never reads — or an ignored range —
// keeps no bookkeeping beyond the open-container stack (#367).
type ScanFrame = {
  kind: 'object' | 'array';
  parent: ScanFrame | null;
  obj: unknown;
  descentKey: string;
  descentOcc: number;
  descentIndex: number;
  seen: Map<string, number> | null;
  curKey: string;
  curOcc: number;
  index: number;
  state: 'key' | 'value' | 'sep';
  scope: FrameScope;
  currencyApplicable: boolean;
  tokens: { key: string; occ: number }[] | null;
  survivors: string[] | null;
  valid: boolean;
  retained: boolean;
};

// Scan the raw body for number tokens that state a nonzero amount but decode to zero, and record
// each only against the payload object and key that carries its surviving occurrence. Runs only
// after JSON.parse succeeds, so the structure walked is guaranteed valid JSON and an invalid body
// is never silently repaired. Only the significand states an amount, so `0e-400` is a genuine
// zero and is never recorded. Tokens are recorded only on the containers the mapper examines —
// the page-metadata container and the currency-carrying price ranges within the caller's limit —
// so a bound the mapper would ignore cannot enter the audit's bookkeeping or its budgets (#367).
// The walk runs on an explicit frame stack instead of the call stack, and the whole audit is
// linear in the body: only containers on the mapper's examined paths get a frame, and every
// off-scope subtree is consumed framelessly, so arbitrarily deep or wide irrelevant content —
// including an occurrence a duplicate key overwrites — allocates nothing per level and can never
// fail the result. Frames buffer their own underflow tokens, a frame and its unretained descent
// chain join the retained list when the frame closes with a surviving examined token, and a second
// pass over that list — in creation order, so every parent resolves before its children — marks
// exactly the tokens whose descent chain survived duplicate-key collapse (#367). Subtrees without
// examined tokens keep no retained bookkeeping, so a body packed with ignored containers cannot
// turn the audit into hundreds of megabytes of retained allocation (#367).
function markUnderflowedNumbers(body: string, payload: unknown, target: AuditTarget): TicketmasterUnderflow {
  const underflowed = new TicketmasterUnderflow();
  const frames: ScanFrame[] = [];
  const stack: ScanFrame[] = [];
  let pos = 0;

  // A value just completed; its container now expects a separator or its close bracket.
  const valueDone = (): void => {
    const parent = stack[stack.length - 1];
    if (parent !== undefined) parent.state = 'sep';
  };

  // Retain a frame that closed with a surviving examined token plus every unretained frame above
  // it, root-first, so the retained list still holds every parent ahead of its children; the walk
  // stops at the nearest retained ancestor because retention always brings a frame's whole
  // unretained chain with it. Retention cannot yet know which occurrences a duplicate key will
  // discard, so it never enforces the budget here; the final pass adjudicates it against the
  // frames that survive duplicate-key collapse, and scan-time retention stays bounded because
  // only the mapper's examined paths retain frames at all (#367).
  const retainChain = (frame: ScanFrame): void => {
    const chain: ScanFrame[] = [];
    let cursor: ScanFrame | null = frame;
    while (cursor !== null && !cursor.retained) {
      chain.push(cursor);
      cursor = cursor.parent;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const entry = chain[i]!;
      entry.retained = true;
      frames.push(entry);
    }
  };

  const closeFrame = (): void => {
    const frame = stack.pop()!;
    pos += 1;
    // A token states a surviving amount only when its occurrence is the key's last one, and a
    // range's bounds are only read when its surviving currency states a unit; a range the mapper
    // skips can never consult its marks, so its tokens are dropped here (#367).
    if (frame.tokens !== null && (frame.scope !== 'range' || frame.currencyApplicable)) {
      const survivors: string[] = [];
      for (const token of frame.tokens) {
        if (frame.seen?.get(token.key) === token.occ) survivors.push(token.key);
      }
      if (survivors.length > 0) {
        frame.survivors = survivors;
        retainChain(frame);
      }
    }
    valueDone();
  };

  // Scan one value at `pos` under `parent` at `slot`. Containers record only where they sit; the
  // payload mirror is resolved later, after the validity pass proves the descent survived.
  const scanValue = (parent: ScanFrame | null, slot: Slot | null): void => {
    const char = body[pos] ?? '';
    // A range's currency decides whether the mapper reads its bounds, so every occurrence is
    // classified as it is scanned and the last one governs. A raw token longer than the empty
    // string `""` always decodes to a non-empty string, so no decoding is needed to classify.
    if (parent !== null && parent.scope === 'range' && slot !== null && slot.kind === 'object' && slot.key === 'currency') {
      parent.currencyApplicable = char === '"' && skipString(body, pos) - pos > 2;
    }
    if (char === '{' || char === '[') {
      const scope = parent === null ? 'root' : frameScope(target, parent.scope, slot);
      // The 'off' scope is terminal, so a container that lands off-scope can never hold a bound
      // or count the mapper reads — not at this depth, not at any depth. Consume its whole subtree
      // with a frameless balanced scan: an arbitrarily deep or wide irrelevant field — including a
      // duplicate-key occurrence a later value overwrites — costs no per-level allocation and can
      // never fail the result (#367).
      if (scope === 'off') {
        pos = skipNested(body, pos);
        valueDone();
        return;
      }
      // An empty container carries no key, token, or descendant, so it never needs a frame;
      // consuming it inline keeps a body packed with empty containers out of the audit's memory.
      const closer = char === '{' ? '}' : ']';
      const next = skipWhitespace(body, pos + 1);
      if (body[next] === closer) {
        pos = next + 1;
        valueDone();
        return;
      }
      const frame: ScanFrame = {
        kind: char === '{' ? 'object' : 'array',
        parent,
        obj: undefined,
        descentKey: slot !== null && slot.kind === 'object' ? slot.key : '',
        descentOcc: slot !== null && slot.kind === 'object' ? slot.occ : 0,
        descentIndex: slot !== null && slot.kind === 'array' ? slot.index : -1,
        seen: null,
        curKey: '',
        curOcc: 0,
        index: 0,
        state: char === '{' ? 'key' : 'value',
        scope,
        currencyApplicable: false,
        tokens: null,
        survivors: null,
        valid: false,
        retained: false
      };
      stack.push(frame);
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
      // Only an object member of an examined container can carry a mark; an array element and a
      // member of any other field never does. Retention waits for the container to close, when
      // currency and occurrence survival are both known.
      if (parent !== null && parent.kind === 'object' && slot !== null && slot.kind === 'object'
        && ((parent.scope === 'meta' && PAGE_META_KEYS.has(slot.key)) || (parent.scope === 'range' && PRICE_BOUND_KEYS.has(slot.key)))) {
        const token = body.slice(pos, end);
        if (tokenUnderflowsToZero(token)) {
          parent.tokens ??= [];
          parent.tokens.push({ key: slot.key, occ: slot.occ });
        }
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
          const seen = frame.seen ?? (frame.seen = new Map());
          const occ = (seen.get(key.value) ?? 0) + 1;
          seen.set(key.value, occ);
          frame.curKey = key.value;
          frame.curOcc = occ;
          pos = skipWhitespace(body, pos);
          if (body[pos] === ':') pos += 1;
          frame.state = 'value';
          continue;
        }
        break;
      }
      if (frame.state === 'value') {
        scanValue(frame, { kind: 'object', key: frame.curKey, occ: frame.curOcc });
        continue;
      }
      if (char === ',') { pos += 1; frame.state = 'key'; continue; }
      if (char === '}') { closeFrame(); continue; }
      break;
    }
    if (frame.state === 'value') {
      if (char === ']') { closeFrame(); continue; }
      scanValue(frame, { kind: 'array', index: frame.index });
      continue;
    }
    if (char === ',') { pos += 1; frame.index += 1; frame.state = 'value'; continue; }
    if (char === ']') { closeFrame(); continue; }
    break;
  }

  // Creation order resolves every parent before its children: a frame is valid only when its own
  // descent and every descent above it was that key's last occurrence. Only then does resolving
  // the mirror from the parent's already-resolved mirror land on the container JSON.parse kept;
  // an invalid frame keeps no mirror and is never dereferenced, so a discarded subtree cannot
  // crash the resolution or receive a mark, and its surviving tokens mark nothing.
  let surviving = 0;
  for (const frame of frames) {
    const parent = frame.parent;
    if (parent === null) {
      frame.valid = true;
      frame.obj = payload;
    } else if (parent.valid && (parent.kind === 'array' || parent.seen?.get(frame.descentKey) === frame.descentOcc)) {
      frame.valid = true;
      frame.obj = parent.kind === 'array'
        ? (parent.obj as unknown[])[frame.descentIndex]
        : (parent.obj as Record<string, unknown>)[frame.descentKey];
    }
    // The retained list also holds occurrences a duplicate key discarded. A bound the mapper
    // would ignore cannot fail the result, so the retained-frame budget is adjudicated here,
    // against surviving content only: the frames kept under a discarded priceRanges or page
    // container count for nothing (#367).
    if (frame.valid && ++surviving > MAX_AUDIT_RETAINED_FRAMES) throw new TicketmasterAuditBudgetError();
    if (!frame.valid || frame.survivors === null) continue;
    for (const key of frame.survivors) underflowed.mark(frame.obj as object, key);
  }
  return underflowed;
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

// Consume the container at `pos` (opened by `{` or `[`) with no per-level state: only bracket
// balance and string skipping matter, because the JSON already parsed, so every bracket pairs.
function skipNested(body: string, pos: number): number {
  let depth = 0;
  let i = pos;
  while (i < body.length) {
    const char = body[i]!;
    if (char === '"') { i = skipString(body, i); continue; }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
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
