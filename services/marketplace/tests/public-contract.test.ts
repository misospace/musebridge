// Imported first: it patches the superRefine method before the contract schemas are built so the
// inventory can record each closure's source.
import { capturedSuperRefineSource } from './super-refine-source-capture.js';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ISO_4217_CURRENCIES, SCHEMA_VERSION, SERVICE_VERSION } from '../src/domain.js';
import { TOOLS } from '../src/tools.js';

const serviceDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const contractsDir = join(serviceDir, 'schema', 'contracts');
const changesDir = join(serviceDir, 'schema', 'changes');

interface ToolEntry {
  readonly name: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly definition: { readonly riskClass: string; readonly scope: unknown };
  readonly requires?: unknown;
}

interface ContractTool {
  name: string;
  input: unknown;
  output: unknown;
  definition: unknown;
  requires?: unknown;
  constraints: ToolConstraints;
}

interface ToolConstraints {
  input: ConstraintEntry[];
  output: ConstraintEntry[];
}

interface ConstraintEntry {
  path: string;
  kind: string;
  message?: string;
  issuePath?: string[];
  predicate?: string;
  probes?: ProbeOutcome[];
}

interface ProbeOutcome {
  label: string;
  outcome: ProbeResult;
}

type ProbeResult = { readonly ok: true } | { readonly issues: ReadonlyArray<ProbeIssue> };

interface ProbeIssue {
  path: string;
  code: string;
  message: string;
}

interface Probe {
  label: string;
  value: unknown;
}

interface ConstraintSite {
  entry: ConstraintEntry;
  owner: z.ZodType;
}

function contractFileName(name: string): string {
  return `${name}.json`;
}

// The snapshot carries the contract shape only, so the version literal is replaced by a
// placeholder: a version bump must not turn the snapshot into a diff of its own.
const schemaVersionPlaceholder = '<schema_version>';
const serviceVersionPlaceholder = '<service_version>';

function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value === SCHEMA_VERSION) return schemaVersionPlaceholder;
    if (value === SERVICE_VERSION) return serviceVersionPlaceholder;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = normalize(source[key]);
    return sorted;
  }
  return value;
}

function jsonSchema(schema: z.ZodType): unknown {
  const converted = z.toJSONSchema(schema) as Record<string, unknown>;
  delete converted.$schema;
  return normalize(converted);
}

// Check kinds zod's JSON Schema generator represents; the JSON schema snapshot already carries
// them, so they never enter the constraint inventory.
const REPRESENTABLE_CHECKS = new Set([
  'greater_than',
  'less_than',
  'multiple_of',
  'number_format',
  'bigint_format',
  'min_length',
  'max_length',
  'length_equals',
  'min_size',
  'max_size',
  'size_equals',
  'string_format',
  'mime_type'
]);

// Metadata checks are not constraints, and `.meta` contributions surface in the JSON schema.
const METADATA_CHECKS = new Set(['describe', 'meta']);

// The vitest SSR transform rewrites imported bindings as `__vite_ssr_import_N__.name`; strip the
// prefix and collapse whitespace so a reformat never churns the snapshot and a semantic change does.
function normalizePredicateSource(source: string): string {
  return source.replace(/__vite_ssr_import_\d+__\./g, '').replace(/\s+/g, ' ').trim();
}

function checkMessage(def: Record<string, unknown>): string | undefined {
  const error = def.error;
  if (typeof error === 'function') {
    try {
      const value = (error as () => unknown)();
      if (typeof value === 'string') return value;
    } catch {
      return undefined;
    }
  }
  if (typeof error === 'string') return error;
  if (typeof def.message === 'string') return def.message;
  return undefined;
}

function checkKind(kind: string, def: Record<string, unknown>): string {
  if (kind === 'overwrite') return 'trim';
  if (kind === 'custom') return typeof def.fn === 'function' ? 'refine' : 'superRefine';
  return kind;
}

function joinPath(path: string, suffix: string): string {
  return path === '' ? suffix : `${path}.${suffix}`;
}

function zodDef(value: unknown): Record<string, unknown> | undefined {
  const internals = (value as { _zod?: { def?: unknown } })._zod;
  return (internals?.def ?? undefined) as Record<string, unknown> | undefined;
}

function collectConstraints(schema: z.ZodType, path: string, seen: Set<unknown>, out: ConstraintSite[]): void {
  if (seen.has(schema)) return;
  seen.add(schema);
  const def = zodDef(schema);
  if (def === undefined) return;
  const checks = (def.checks as ReadonlyArray<unknown> | undefined) ?? [];
  for (const check of checks) {
    const checkDef = zodDef(check) ?? {};
    const kind = typeof checkDef.check === 'string' ? checkDef.check : 'unknown';
    if (REPRESENTABLE_CHECKS.has(kind) || METADATA_CHECKS.has(kind)) continue;
    const entry: ConstraintEntry = { path, kind: checkKind(kind, checkDef) };
    const message = checkMessage(checkDef);
    if (message !== undefined) entry.message = message;
    if (Array.isArray(checkDef.path)) entry.issuePath = [...(checkDef.path as string[])];
    const fn = checkDef.fn;
    if (typeof fn === 'function') entry.predicate = normalizePredicateSource(String(fn));
    else if (checkKind(kind, checkDef) === 'superRefine') {
      const captured = capturedSuperRefineSource(schema);
      if (captured !== undefined) entry.predicate = normalizePredicateSource(captured);
    }
    out.push({ entry, owner: schema });
  }
  const type = def.type;
  if (type === 'object') {
    const shape = def.shape as Record<string, z.ZodType> | undefined;
    if (shape !== undefined) {
      for (const [key, value] of Object.entries(shape)) {
        collectConstraints(value, joinPath(path, key), seen, out);
      }
    }
  } else if (type === 'array') {
    collectConstraints(def.element as z.ZodType, `${path}[]`, seen, out);
  } else if (type === 'union') {
    const options = def.options as ReadonlyArray<z.ZodType> | undefined;
    if (options !== undefined) {
      options.forEach((option, index) => collectConstraints(option, joinPath(path, `anyOf[${index}]`), seen, out));
    }
  } else if (type === 'intersection') {
    collectConstraints(def.left as z.ZodType, path, seen, out);
    collectConstraints(def.right as z.ZodType, path, seen, out);
  } else if (type === 'tuple') {
    const items = def.items as ReadonlyArray<z.ZodType> | undefined;
    if (items !== undefined) {
      items.forEach((item, index) => collectConstraints(item, `${path}[${index}]`, seen, out));
    }
    if (def.rest !== undefined) collectConstraints(def.rest as z.ZodType, `${path}[...]`, seen, out);
  } else if (type === 'record' || type === 'map') {
    collectConstraints(def.keyType as z.ZodType, joinPath(path, 'key'), seen, out);
    collectConstraints(def.valueType as z.ZodType, joinPath(path, 'value'), seen, out);
  } else if (type === 'set') {
    collectConstraints(def.valueType as z.ZodType, joinPath(path, 'value'), seen, out);
  } else if (type === 'pipe' || type === 'transform') {
    collectConstraints(def.in as z.ZodType, path, seen, out);
    collectConstraints(def.out as z.ZodType, joinPath(path, 'out'), seen, out);
  } else if (type === 'optional' || type === 'nullable' || type === 'default' || type === 'prefault'
    || type === 'catch' || type === 'readonly' || type === 'nonoptional' || type === 'promise' || type === 'success') {
    collectConstraints(def.innerType as z.ZodType, path, seen, out);
  }
}

function runProbe(schema: z.ZodType, value: unknown): ProbeResult {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true };
  const issues = parsed.error.issues
    .map((issue) => ({ path: issue.path.join('.'), code: issue.code, message: issue.message }))
    .sort((left, right) => (left.path === right.path
      ? (left.message < right.message ? -1 : left.message > right.message ? 1 : 0)
      : (left.path < right.path ? -1 : 1)));
  return { issues };
}

// A refine or superRefine predicate is a closure zod cannot serialize, so the inventory records
// its source — the `.refine` predicate directly, the `.superRefine` closure as captured when the
// schema was built — and pins its behavior with probes. The source still only names the constants
// and helpers a predicate closes over, so every rule also gets probes on both sides of its
// boundary — the largest accepted value and the first refused one for a threshold, every host root
// and lookalike for an allowlist, and every registry member plus the excluded codes for a currency.
// Changing a constant, helper, or registry the predicate merely references flips a recorded probe
// outcome. The bijection test refuses a probed-kind site without probes, a probe without a site,
// and a superRefine site without a recorded closure source, so coverage stays complete.
const PROBE_TOKEN = 'a'.repeat(16);
const PROBE_DIGEST = 'a'.repeat(64);

const PROBE_LISTING = {
  id: 'listing-1',
  url: 'https://example.com/marketplace/listing/listing-1',
  title: 'Bike',
  price: null,
  currency: 'USD',
  location: 'Berlin',
  posted_at: null,
  updated_at: null,
  description: '',
  images: [],
  seller: null,
  state: 'active'
};

const PROBE_OWN_LISTING = {
  id: 'listing-1',
  status: 'active',
  title: 'Bike',
  price: null,
  currency: 'USD',
  location: 'Berlin',
  url: 'https://example.com/marketplace/listing/listing-1',
  posted_at: null,
  updated_at: null
};

const PROBE_EDITED_LISTING = {
  ...PROBE_OWN_LISTING,
  description: 'A bike',
  condition: 'used_like_new',
  images: []
};

const PROBE_EVENT = {
  provider: 'ticketmaster',
  id: 'event-1',
  url: 'https://example.com/events/event-1',
  name: 'Concert',
  starts_at: '2026-06-01T19:00:00Z',
  timezone: null,
  status: 'on_sale',
  price_min: null,
  price_max: null,
  currency: null,
  venue: null,
  location: null,
  on_sale_start: null,
  on_sale_end: null,
  classifications: [],
  images: [],
  local_date: null,
  time_precision: 'instant'
};

const EVENT_PROBES: ReadonlyArray<Probe> = [
  { label: 'instant event with a start time', value: PROBE_EVENT },
  { label: 'date event with a local date and no start time', value: { ...PROBE_EVENT, time_precision: 'date', starts_at: null, local_date: '2026-06-01' } },
  { label: 'unknown event with neither start time nor local date', value: { ...PROBE_EVENT, time_precision: 'unknown', starts_at: null, local_date: null } },
  { label: 'event without a time precision', value: { ...PROBE_EVENT, starts_at: null, local_date: null, time_precision: undefined } },
  { label: 'instant event without a start time', value: { ...PROBE_EVENT, time_precision: 'instant', starts_at: null } },
  { label: 'date event with a start time', value: { ...PROBE_EVENT, time_precision: 'date', local_date: '2026-06-01' } },
  { label: 'date event without a local date', value: { ...PROBE_EVENT, time_precision: 'date', starts_at: null, local_date: null } },
  { label: 'unknown event with a start time', value: { ...PROBE_EVENT, time_precision: 'unknown', local_date: null } },
  { label: 'unknown event with a local date', value: { ...PROBE_EVENT, time_precision: 'unknown', starts_at: null, local_date: '2026-06-01' } }
];

const HTTP_URL_PROBES: ReadonlyArray<Probe> = [
  { label: 'https url', value: 'https://example.com/listing/1' },
  { label: 'http url', value: 'http://example.com/listing/1' },
  { label: 'url with userinfo', value: 'https://user@example.com/listing/1' },
  { label: 'unparseable url', value: 'not-a-url' }
];

const sortedCurrencies = [...ISO_4217_CURRENCIES].sort();

const CURRENCY_PROBES: ReadonlyArray<Probe> = [
  ...sortedCurrencies.map((code) => ({ label: `supported currency ${code}`, value: code })),
  { label: 'well-formed but unsupported currency', value: 'ABC' },
  { label: 'pseudo currency code', value: 'XXX' },
  { label: 'metal unit-of-account code', value: 'XAU' },
  { label: 'excluded unit-of-account code CLF', value: 'CLF' },
  { label: 'excluded unit-of-account code MXV', value: 'MXV' },
  { label: 'test currency code', value: 'XTS' },
  { label: 'lower-case currency', value: 'usd' }
];

const CURRENCY_PREPARE_PROBES: ReadonlyArray<Probe> = [
  ...sortedCurrencies.map((code) => ({ label: `lower-case supported currency ${code}`, value: code.toLowerCase() })),
  { label: 'well-formed but unsupported currency', value: 'ABC' },
  { label: 'lower-case well-formed but unsupported currency', value: 'abc' },
  { label: 'pseudo currency code', value: 'XXX' },
  { label: 'lower-case pseudo currency code', value: 'xxx' }
];

const SELLER_IMAGE_PROBES: ReadonlyArray<Probe> = [
  { label: 'fbcdn root host', value: 'https://fbcdn.net/photo.jpg' },
  { label: 'fbcdn dotted subdomain', value: 'https://scontent.fbcdn.net/photo.jpg' },
  { label: 'cdninstagram root host', value: 'https://cdninstagram.com/photo.jpg' },
  { label: 'cdninstagram dotted subdomain', value: 'https://scontent.cdninstagram.com/photo.jpg' },
  { label: 'host root as a suffix of another host', value: 'https://fbcdn.net.evil.example/photo.jpg' },
  { label: 'host ending in a root without a dot boundary', value: 'https://notfbcdn.net/photo.jpg' },
  { label: 'cdn host ending in a root without a dot boundary', value: 'https://notcdninstagram.com/photo.jpg' },
  { label: 'http seller image', value: 'http://fbcdn.net/photo.jpg' },
  { label: 'unrelated host', value: 'https://example.com/photo.jpg' }
];

const THREADS_MEDIA_PROBES: ReadonlyArray<Probe> = [
  { label: 'threads.net host', value: 'https://threads.net/media.jpg' },
  { label: 'www.threads.net host', value: 'https://www.threads.net/media.jpg' },
  { label: 'threads.com host', value: 'https://threads.com/media.jpg' },
  { label: 'www.threads.com host', value: 'https://www.threads.com/media.jpg' },
  { label: 'cdninstagram root host', value: 'https://cdninstagram.com/media.jpg' },
  { label: 'cdninstagram dotted subdomain', value: 'https://scontent.cdninstagram.com/media.jpg' },
  { label: 'fbcdn root host', value: 'https://fbcdn.net/media.jpg' },
  { label: 'fbcdn dotted subdomain', value: 'https://scontent.fbcdn.net/media.jpg' },
  { label: 'threads host as a suffix of another host', value: 'https://threads.com.evil.example/media.jpg' },
  { label: 'threads host without a dot boundary', value: 'https://notthreads.com/media.jpg' },
  { label: 'cdn host without a dot boundary', value: 'https://notcdninstagram.com/media.jpg' },
  { label: 'fbcdn host without a dot boundary', value: 'https://notfbcdn.net/media.jpg' },
  { label: 'http media url', value: 'http://threads.net/media.jpg' },
  { label: 'unrelated host', value: 'https://example.com/media.jpg' }
];

const THREADS_PERMALINK_PROBES: ReadonlyArray<Probe> = [
  { label: 'threads.net host', value: 'https://threads.net/@user/post/1' },
  { label: 'www.threads.net host', value: 'https://www.threads.net/@user/post/1' },
  { label: 'threads.com host', value: 'https://threads.com/@user/post/1' },
  { label: 'www.threads.com host', value: 'https://www.threads.com/@user/post/1' },
  { label: 'threads host as a suffix of another host', value: 'https://threads.com.evil.example/@user/post/1' },
  { label: 'threads host without a dot boundary', value: 'https://notthreads.com/@user/post/1' },
  { label: 'media cdn host', value: 'https://cdninstagram.com/@user/post/1' },
  { label: 'http permalink', value: 'http://threads.net/@user/post/1' },
  { label: 'unrelated host', value: 'https://example.com/@user/post/1' }
];

const CALENDAR_DATE_PROBES: ReadonlyArray<Probe> = [
  { label: 'leap day in a leap year', value: '2024-02-29' },
  { label: 'leap day in a common year', value: '2023-02-29' },
  { label: 'impossible month and day', value: '2025-99-99' }
];

const CURSOR_PROBES: ReadonlyArray<Probe> = [
  { label: 'canonical cursor for offset zero', value: 'MA' },
  { label: 'canonical cursor for offset ten', value: 'MTA' },
  { label: 'cursor with a leading-zero offset', value: 'MDE' },
  { label: 'padded cursor', value: 'MA==' },
  { label: 'non-canonical cursor', value: 'not-a-cursor' }
];

const FETCH_BY_REFERENCE_PROBES: ReadonlyArray<Probe> = [
  { label: 'id only', value: { id: 'listing-1' } },
  { label: 'url only', value: { url: 'https://example.com/listing/1' } },
  { label: 'id and url together', value: { id: 'listing-1', url: 'https://example.com/listing/1' } },
  { label: 'neither id nor url', value: {} }
];

const MARKETPLACE_PRICE_RANGE_PROBES: ReadonlyArray<Probe> = [
  { label: 'equal price bounds', value: { query: 'bike', location: 'Berlin', min_price: 10, max_price: 10 } },
  { label: 'min below max', value: { query: 'bike', location: 'Berlin', min_price: 5, max_price: 10 } },
  { label: 'min only', value: { query: 'bike', location: 'Berlin', min_price: 5 } },
  { label: 'min above max', value: { query: 'bike', location: 'Berlin', min_price: 11, max_price: 10 } }
];

const SHOPPING_PRICE_RANGE_PROBES: ReadonlyArray<Probe> = [
  { label: 'equal price bounds', value: { query: 'bike', min_price: 10, max_price: 10 } },
  { label: 'min below max', value: { query: 'bike', min_price: 5, max_price: 10 } },
  { label: 'min only', value: { query: 'bike', min_price: 5 } },
  { label: 'min above max', value: { query: 'bike', min_price: 11, max_price: 10 } }
];

const EVENTS_SEARCH_PROBES: ReadonlyArray<Probe> = [
  { label: 'ordered date range', value: { query: 'concert', start_date: '2026-06-01', end_date: '2026-06-30', limit: 10, page: 0 } },
  { label: 'equal date range', value: { query: 'concert', start_date: '2026-06-01', end_date: '2026-06-01', limit: 10, page: 0 } },
  { label: 'page at the largest depth below the bound', value: { query: 'concert', limit: 20, page: 49 } },
  { label: 'page one below the bound at unit limit', value: { query: 'concert', limit: 1, page: 999 } },
  { label: 'page at the bound', value: { query: 'concert', limit: 20, page: 50 } },
  { label: 'page at the bound at unit limit', value: { query: 'concert', limit: 1, page: 1000 } },
  { label: 'reversed date range', value: { query: 'concert', start_date: '2026-06-30', end_date: '2026-06-01', limit: 10, page: 0 } }
];

const MENTIONS_SINCE_PROBES: ReadonlyArray<Probe> = [
  { label: 'leap day in a leap year', value: '2024-02-29' },
  { label: 'first date at the endpoint minimum', value: '2023-07-06' },
  { label: 'leap day in a common year', value: '2023-02-29' },
  { label: 'day before the endpoint minimum', value: '2023-07-05' }
];

const BEFORE_PROBES: ReadonlyArray<Probe> = [
  { label: 'whole-second instant', value: '2026-01-01T00:00:00Z' },
  { label: 'whole-millisecond instant', value: '2026-01-01T00:00:00.123Z' },
  { label: 'sub-millisecond instant', value: '2026-01-01T00:00:00.1234Z' }
];

const CANONICAL_TEXT_PROBES: ReadonlyArray<Probe> = [
  { label: 'single-spaced text', value: 'a b' },
  { label: 'double-spaced text', value: 'a  b' },
  { label: 'tab-separated text', value: 'a\tb' }
];

const CHANGES_PROBES: ReadonlyArray<Probe> = [
  { label: 'one changed field', value: { title: 'Bike' } },
  { label: 'empty change set', value: {} }
];

const LISTING_PREVIEW_PROBES: ReadonlyArray<Probe> = [
  { label: 'preview at the preview bound', value: { ...PROBE_LISTING, description_coverage: 'preview', description: 'a'.repeat(280) } },
  { label: 'non-preview past the preview bound', value: { ...PROBE_LISTING, description_coverage: 'observed_full', description: 'a'.repeat(281) } },
  { label: 'preview past the preview bound', value: { ...PROBE_LISTING, description_coverage: 'preview', description: 'a'.repeat(281) } }
];

function targetWriteProbes(confirmedStatus: string): ReadonlyArray<Probe> {
  return [
    { label: 'confirmed transition', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: 'listing-1', idempotency_token: PROBE_TOKEN } },
    { label: 'unknown with a reconcile directive and no identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'confirmed without an identity', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: null, idempotency_token: PROBE_TOKEN } },
    { label: 'confirmed with a reconcile directive', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: 'listing-1', idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown naming an identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: 'listing-1', idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, idempotency_token: PROBE_TOKEN } }
  ];
}

const constraintProbes: Readonly<Record<string, ReadonlyArray<Probe>>> = {
  'consumer_threads_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'consumer_threads_search:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'events_fetch:input:': FETCH_BY_REFERENCE_PROBES,
  'events_fetch:input:url': HTTP_URL_PROBES,
  'events_fetch:output:anyOf[0].event': EVENT_PROBES,
  'events_fetch:output:anyOf[0].event.local_date': CALENDAR_DATE_PROBES,
  'events_fetch:output:anyOf[0].event.url': HTTP_URL_PROBES,
  'events_search:input:': EVENTS_SEARCH_PROBES,
  'events_search:output:anyOf[0].events[]': EVENT_PROBES,
  'events_search:output:anyOf[0].events[].local_date': CALENDAR_DATE_PROBES,
  'events_search:output:anyOf[0].events[].url': HTTP_URL_PROBES,
  'marketplace_fetch:input:': FETCH_BY_REFERENCE_PROBES,
  'marketplace_fetch:input:url': HTTP_URL_PROBES,
  'marketplace_fetch:output:anyOf[0].listing': LISTING_PREVIEW_PROBES,
  'marketplace_fetch:output:anyOf[0].listing.url': HTTP_URL_PROBES,
  'marketplace_listing_edit:input:': [
    { label: 'title-only edit', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null }, changes: { title: 'Bike' } } },
    { label: 'photo replacement with the old set declared', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null, images: ['https://fbcdn.net/photo.jpg'] }, changes: { images: ['https://fbcdn.net/other.jpg'] } } },
    { label: 'expected old set without a photo change', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null, images: ['https://fbcdn.net/photo.jpg'] }, changes: { title: 'Bike' } } },
    { label: 'photo replacement without the old set', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null }, changes: { images: ['https://fbcdn.net/photo.jpg'] } } }
  ],
  'marketplace_listing_edit:input:changes': CHANGES_PROBES,
  'marketplace_listing_edit:input:changes.currency': CURRENCY_PROBES,
  'marketplace_listing_edit:input:changes.description': CANONICAL_TEXT_PROBES,
  'marketplace_listing_edit:input:changes.location': CANONICAL_TEXT_PROBES,
  'marketplace_listing_edit:input:changes.title': CANONICAL_TEXT_PROBES,
  'marketplace_listing_edit:input:expected.images[]': SELLER_IMAGE_PROBES,
  'marketplace_listing_edit:output:anyOf[0]': [
    { label: 'confirmed edit', value: { ok: true, backend: 'fixture', status: 'edited', listing: PROBE_EDITED_LISTING } },
    { label: 'unknown edit with a reconcile directive and no listing', value: { ok: true, backend: 'fixture', status: 'unknown', listing: null, reconciliation: 'reconcile_before_retry' } },
    { label: 'edited without a listing record', value: { ok: true, backend: 'fixture', status: 'edited', listing: null } },
    { label: 'confirmed edit with a reconcile directive', value: { ok: true, backend: 'fixture', status: 'edited', listing: PROBE_EDITED_LISTING, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown edit naming a listing state', value: { ok: true, backend: 'fixture', status: 'unknown', listing: PROBE_EDITED_LISTING, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown edit without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing: null } }
  ],
  'marketplace_listing_edit:output:anyOf[0].listing': [
    { label: 'published edited listing', value: PROBE_EDITED_LISTING },
    { label: 'draft edited listing without a url', value: { ...PROBE_EDITED_LISTING, status: 'draft', url: null } },
    { label: 'draft edited listing carrying a url', value: { ...PROBE_EDITED_LISTING, status: 'draft' } }
  ],
  'marketplace_listing_edit:output:anyOf[0].listing.currency': CURRENCY_PROBES,
  'marketplace_listing_edit:output:anyOf[0].listing.images[]': SELLER_IMAGE_PROBES,
  'marketplace_listing_edit:output:anyOf[0].listing.url': HTTP_URL_PROBES,
  'marketplace_listing_mark_sold:output:anyOf[0]': targetWriteProbes('marked_sold'),
  'marketplace_listing_mark_sold:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'marketplace_listing_prepare:input:currency': CURRENCY_PREPARE_PROBES,
  'marketplace_listing_prepare:input:images[]': SELLER_IMAGE_PROBES,
  'marketplace_listing_prepare:output:anyOf[0].canonical_listing.currency': CURRENCY_PROBES,
  'marketplace_listing_prepare:output:anyOf[0].canonical_listing.images[]': SELLER_IMAGE_PROBES,
  'marketplace_listing_prepare:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'marketplace_listing_publish:input:listing.currency': CURRENCY_PROBES,
  'marketplace_listing_publish:input:listing.images[]': SELLER_IMAGE_PROBES,
  'marketplace_listing_publish:output:anyOf[0]': [
    { label: 'confirmed publish', value: { ok: true, backend: 'fixture', status: 'published', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN } },
    { label: 'unknown publish with a reconcile directive and no identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, url: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'published without an identity', value: { ok: true, backend: 'fixture', status: 'published', listing_id: null, url: null, idempotency_token: PROBE_TOKEN } },
    { label: 'confirmed publish with a reconcile directive', value: { ok: true, backend: 'fixture', status: 'published', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown publish naming an identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown publish naming only a url', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, url: 'https://example.com/listing/1', idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown publish without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, url: null, idempotency_token: PROBE_TOKEN } }
  ],
  'marketplace_listing_publish:output:anyOf[0].url': HTTP_URL_PROBES,
  'marketplace_listing_remove:output:anyOf[0]': targetWriteProbes('removed'),
  'marketplace_listing_remove:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'marketplace_my_listings:input:cursor': CURSOR_PROBES,
  'marketplace_my_listings:output:anyOf[0]': [
    { label: 'empty observed page', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete', digest: PROBE_DIGEST } },
    { label: 'window equal to the observed set', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [PROBE_OWN_LISTING], observed_count: 1, next_cursor: null, coverage: 'complete', digest: PROBE_DIGEST } },
    { label: 'bounded page with a canonical cursor', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: 'MA', coverage: 'bounded', digest: PROBE_DIGEST } },
    { label: 'non-canonical cursor', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: 'not-a-cursor', coverage: 'bounded', digest: PROBE_DIGEST } },
    { label: 'complete page carrying a cursor', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: 'MA', coverage: 'complete', digest: PROBE_DIGEST } },
    { label: 'window larger than the observed set', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [PROBE_OWN_LISTING], observed_count: 0, next_cursor: null, coverage: 'complete', digest: PROBE_DIGEST } }
  ],
  'marketplace_my_listings:output:anyOf[0].listings[]': [
    { label: 'published listing', value: PROBE_OWN_LISTING },
    { label: 'draft listing without a url', value: { ...PROBE_OWN_LISTING, status: 'draft', url: null } },
    { label: 'draft listing carrying a url', value: { ...PROBE_OWN_LISTING, status: 'draft' } }
  ],
  'marketplace_my_listings:output:anyOf[0].listings[].currency': CURRENCY_PROBES,
  'marketplace_my_listings:output:anyOf[0].listings[].url': HTTP_URL_PROBES,
  'marketplace_saved_listings:input:cursor': CURSOR_PROBES,
  'marketplace_saved_listings:output:anyOf[0]': [
    { label: 'complete page without a cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: null, coverage: 'complete' } },
    { label: 'combined window at the bound', value: { ok: true, backend: 'fixture', listings: [PROBE_LISTING], unavailable_ids: Array.from({ length: 19 }, (_unused, index) => `unavailable-${index}`), next_cursor: null, coverage: 'bounded' } },
    { label: 'bounded page with a canonical cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: 'MA', coverage: 'bounded' } },
    { label: 'combined window over the bound', value: { ok: true, backend: 'fixture', listings: [PROBE_LISTING], unavailable_ids: Array.from({ length: 20 }, (_unused, index) => `unavailable-${index}`), next_cursor: null, coverage: 'bounded' } },
    { label: 'non-canonical cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: 'not-a-cursor', coverage: 'bounded' } },
    { label: 'complete page carrying a cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: 'MA', coverage: 'complete' } }
  ],
  'marketplace_saved_listings:output:anyOf[0].listings[]': LISTING_PREVIEW_PROBES,
  'marketplace_saved_listings:output:anyOf[0].listings[].url': HTTP_URL_PROBES,
  'marketplace_search:input:': MARKETPLACE_PRICE_RANGE_PROBES,
  'marketplace_search:output:anyOf[0].listings[].url': HTTP_URL_PROBES,
  'marketplace_seller_info:input:': FETCH_BY_REFERENCE_PROBES,
  'marketplace_seller_info:input:url': HTTP_URL_PROBES,
  'marketplace_seller_info:output:anyOf[0].reputation': [
    { label: 'rated reputation', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: 10, feedback: [] } },
    { label: 'rated reputation with feedback', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: 10, feedback: [{ label: 'fast', count: 1 }] } },
    { label: 'verified-empty reputation', value: { listing_id: 'listing-1', seller_name: null, rating: null, rating_count: 0, feedback: [] } },
    { label: 'rating beside a missing count', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: null, feedback: [] } },
    { label: 'rating beside a verified-empty count', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: 0, feedback: [] } },
    { label: 'feedback beside a verified-empty count', value: { listing_id: 'listing-1', seller_name: null, rating: null, rating_count: 0, feedback: [{ label: 'fast', count: 1 }] } }
  ],
  'marketplace_seller_info:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_meta_thread_backfill:input:before': BEFORE_PROBES,
  'messenger_meta_thread_backfill:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_meta_thread_read:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_meta_threads_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_prepare:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_send:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_thread_read:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'messenger_threads_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'shopping_fetch:input:': FETCH_BY_REFERENCE_PROBES,
  'shopping_fetch:input:url': HTTP_URL_PROBES,
  'shopping_fetch:output:anyOf[0].offer.url': HTTP_URL_PROBES,
  'shopping_search:input:': SHOPPING_PRICE_RANGE_PROBES,
  'shopping_search:output:anyOf[0].offers[].url': HTTP_URL_PROBES,
  'threads_mentions_list:input:since': MENTIONS_SINCE_PROBES,
  'threads_mentions_list:output:anyOf[0].mentions[].media_urls[]': THREADS_MEDIA_PROBES,
  'threads_mentions_list:output:anyOf[0].mentions[].permalink': THREADS_PERMALINK_PROBES,
  'threads_mentions_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'threads_posts_list:input:since': CALENDAR_DATE_PROBES,
  'threads_posts_list:output:anyOf[0].posts[].media_urls[]': THREADS_MEDIA_PROBES,
  'threads_posts_list:output:anyOf[0].posts[].permalink': THREADS_PERMALINK_PROBES,
  'threads_posts_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'threads_profile_get:output:anyOf[0].profile.profile_picture_url': THREADS_MEDIA_PROBES,
  'threads_profile_get:output:anyOf[1].error.login_url': HTTP_URL_PROBES,
  'threads_replies_list:output:anyOf[0].replies[].media_urls[]': THREADS_MEDIA_PROBES,
  'threads_replies_list:output:anyOf[0].replies[].permalink': THREADS_PERMALINK_PROBES,
  'threads_replies_list:output:anyOf[1].error.login_url': HTTP_URL_PROBES
};

function buildSideConstraints(schema: z.ZodType, toolName: string, side: 'input' | 'output'): ConstraintEntry[] {
  const sites: ConstraintSite[] = [];
  collectConstraints(schema, '', new Set(), sites);
  return sites.map(({ entry, owner }) => {
    if (entry.kind !== 'refine' && entry.kind !== 'superRefine') return entry;
    const probes = constraintProbes[`${toolName}:${side}:${entry.path}`];
    if (probes === undefined) return entry;
    return { ...entry, probes: probes.map((probe) => ({ label: probe.label, outcome: runProbe(owner, probe.value) })) };
  });
}

function buildConstraints(tool: ToolEntry): ToolConstraints {
  return {
    input: buildSideConstraints(tool.inputSchema, tool.name, 'input'),
    output: buildSideConstraints(tool.outputSchema, tool.name, 'output')
  };
}

function buildContract(): ContractTool[] {
  const tools: ContractTool[] = [];
  for (const tool of TOOLS as readonly ToolEntry[]) {
    const entry = {
      name: tool.name,
      input: jsonSchema(tool.inputSchema),
      output: jsonSchema(tool.outputSchema),
      definition: normalize(tool.definition),
      ...(tool.requires !== undefined ? { requires: normalize(tool.requires) } : {}),
      constraints: buildConstraints(tool)
    } satisfies ContractTool;
    tools.push(entry);
  }
  return tools;
}

function readContractFiles(): string[] {
  return readdirSync(contractsDir).filter((name) => name.endsWith('.json')).sort();
}

function readContractTool(name: string): ContractTool {
  return JSON.parse(readFileSync(join(contractsDir, contractFileName(name)), 'utf8')) as ContractTool;
}

function writeContractFiles(tools: readonly ContractTool[]): void {
  mkdirSync(contractsDir, { recursive: true });
  const expected = new Set(tools.map((tool) => contractFileName(tool.name)));
  for (const name of readContractFiles()) {
    if (!expected.has(name)) rmSync(join(contractsDir, name));
  }
  for (const tool of tools) {
    writeFileSync(join(contractsDir, contractFileName(tool.name)), `${JSON.stringify(tool, null, 2)}\n`);
  }
}

interface LedgerEntry {
  readonly change: string;
  readonly kind: string;
  readonly version?: string;
  readonly summary: string;
  readonly migration?: string;
}

function readLedger(): LedgerEntry[] {
  return readdirSync(changesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(changesDir, name), 'utf8')) as LedgerEntry);
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const releasedHistory = Array.from({ length: 26 }, (_unused, index) => `1.${index + 2}.0`);

describe('public contract snapshot', () => {
  it('matches the committed per-tool contract snapshots', () => {
    const tools = buildContract();
    if (process.env.UPDATE_PUBLIC_CONTRACT === '1') {
      writeContractFiles(tools);
      return;
    }
    expect(readContractFiles()).toEqual(tools.map((tool) => contractFileName(tool.name)).sort());
    for (const tool of tools) {
      expect(readContractTool(tool.name)).toEqual(tool);
    }
  });

  it('carries every registered tool with its input and output schemas', () => {
    const tools = buildContract();
    expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
    for (const tool of tools) {
      expect(tool.input).toBeTypeOf('object');
      expect(tool.output).toBeTypeOf('object');
      const definition = tool.definition as { riskClass: string };
      expect(definition.riskClass.length).toBeGreaterThan(0);
    }
  });

  it('replaces the schema and service version literals with placeholders', () => {
    const committed = readFileSync(join(contractsDir, contractFileName('marketplace_status')), 'utf8');
    expect(committed).not.toContain(SCHEMA_VERSION);
    expect(committed).not.toContain(SERVICE_VERSION);
    expect(committed).toContain(schemaVersionPlaceholder);
    expect(committed).toContain(serviceVersionPlaceholder);
  });
});

describe('runtime constraint inventory', () => {
  it('probes every member of the ISO 4217 currency registry', () => {
    const strictValues = new Set(CURRENCY_PROBES.map((probe) => probe.value));
    for (const code of ISO_4217_CURRENCIES) expect(strictValues.has(code)).toBe(true);
    const prepareValues = new Set(CURRENCY_PREPARE_PROBES.map((probe) => probe.value));
    for (const code of ISO_4217_CURRENCIES) expect(prepareValues.has(code.toLowerCase())).toBe(true);
  });

  it('records the fetch-by-reference arity rule the JSON schema cannot represent', () => {
    const tool = buildContract().find((entry) => entry.name === 'events_fetch');
    const arity = tool?.constraints.input.find((entry) => entry.kind === 'refine');
    expect(arity).toMatchObject({ path: '', message: 'Provide exactly one of id or url' });
    expect(arity?.predicate).toBe('(input) => Number(input.id !== undefined) + Number(input.url !== undefined) === 1');
  });

  it('detects a refinement change the JSON schema cannot represent', () => {
    const exactlyOne = (input: { readonly id?: string; readonly url?: string }): boolean =>
      Number(input.id !== undefined) + Number(input.url !== undefined) === 1;
    const shape = () => z.object({ id: z.string().optional(), url: z.string().optional() }).strict();
    const base = shape().refine(exactlyOne, { message: 'Provide exactly one of id or url' });
    const inverted = shape().refine((input) => !exactlyOne(input), { message: 'Provide exactly one of id or url' });
    expect(z.toJSONSchema(base)).toEqual(z.toJSONSchema(inverted));
    const sites: ConstraintSite[] = [];
    collectConstraints(base, '', new Set(), sites);
    const invertedSites: ConstraintSite[] = [];
    collectConstraints(inverted, '', new Set(), invertedSites);
    expect(sites.map((site) => site.entry)).not.toEqual(invertedSites.map((site) => site.entry));
  });

  it('detects a superRefine rule change the JSON schema cannot represent', () => {
    const shape = () => z.object({ items: z.array(z.string()) });
    const first = shape().superRefine((value, ctx) => {
      if (value.items.length > 1) ctx.addIssue({ code: 'custom', message: 'too many items' });
    });
    const second = shape().superRefine((value, ctx) => {
      if (value.items.length > 2) ctx.addIssue({ code: 'custom', message: 'too many items' });
    });
    expect(z.toJSONSchema(first)).toEqual(z.toJSONSchema(second));
    const firstSites: ConstraintSite[] = [];
    collectConstraints(first, '', new Set(), firstSites);
    const secondSites: ConstraintSite[] = [];
    collectConstraints(second, '', new Set(), secondSites);
    expect(firstSites.map((site) => site.entry)).not.toEqual(secondSites.map((site) => site.entry));
  });

  it('pins every refine and superRefine constraint with a behavioral probe', () => {
    const pinned = new Set<string>();
    for (const tool of buildContract()) {
      for (const side of ['input', 'output'] as const) {
        for (const entry of tool.constraints[side]) {
          if (entry.kind !== 'refine' && entry.kind !== 'superRefine') continue;
          pinned.add(`${tool.name}:${side}:${entry.path}`);
          const probes = entry.probes ?? [];
          expect(probes.length).toBeGreaterThan(0);
          expect(probes.some((probe) => 'ok' in probe.outcome)).toBe(true);
          expect(probes.some((probe) => !('ok' in probe.outcome))).toBe(true);
          if (entry.kind === 'superRefine') {
            expect(entry.predicate, `superRefine site ${tool.name}:${side}:${entry.path} has no captured closure source`).toBeTypeOf('string');
          }
        }
      }
    }
    expect(Object.keys(constraintProbes).sort()).toEqual([...pinned].sort());
  });
});

describe('schema change ledger', () => {
  it('reports the highest assigned version as the schema version', () => {
    const assigned = readLedger()
      .filter((entry) => entry.version !== undefined)
      .map((entry) => entry.version as string)
      .sort(compareVersions);
    expect(assigned.length).toBeGreaterThan(0);
    expect(SCHEMA_VERSION).toBe(assigned.at(-1));
  });

  it('keeps the schema version a strict semantic version', () => {
    expect(SCHEMA_VERSION).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  });

  it('keeps the released versions unique and keeps the published history', () => {
    const assigned = readLedger()
      .filter((entry) => entry.version !== undefined)
      .map((entry) => entry.version as string)
      .sort(compareVersions);
    expect(new Set(assigned).size).toBe(assigned.length);
    expect(assigned.slice(0, releasedHistory.length)).toEqual(releasedHistory);
    for (const version of assigned.slice(releasedHistory.length)) {
      expect(compareVersions(version, releasedHistory.at(-1) as string)).toBeGreaterThan(0);
    }
  });

  it('gives every breaking change a migration note', () => {
    const breaking = readLedger().filter((entry) => entry.kind === 'breaking');
    expect(breaking.length).toBeGreaterThan(0);
    for (const entry of breaking) {
      expect(entry.migration ?? '').not.toBe('');
    }
  });
});
