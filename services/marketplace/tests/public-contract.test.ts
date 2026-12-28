import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SCHEMA_VERSION, SERVICE_VERSION } from '../src/domain.js';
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

// A superRefine predicate is a closure zod cannot serialize, so the inventory records its
// existence and location structurally and pins its behavior with probes instead. Every rule in
// the closure gets its own refusal probe, so a change to any single rule flips that probe's
// recorded outcome, and the accept probe anchors the accepted side. The bijection test refuses a
// superRefine site without a probe and a probe without a site, so the coverage stays complete as
// schemas grow.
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
  { label: 'instant event without a start time', value: { ...PROBE_EVENT, time_precision: 'instant', starts_at: null } },
  { label: 'date event with a start time', value: { ...PROBE_EVENT, time_precision: 'date', local_date: '2026-06-01' } },
  { label: 'unknown event with a start time', value: { ...PROBE_EVENT, time_precision: 'unknown', local_date: '2026-06-01' } }
];

function targetWriteProbes(confirmedStatus: string): ReadonlyArray<Probe> {
  return [
    { label: 'confirmed transition', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: 'listing-1', idempotency_token: PROBE_TOKEN } },
    { label: 'confirmed without an identity', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: null, idempotency_token: PROBE_TOKEN } },
    { label: 'confirmed with a reconcile directive', value: { ok: true, backend: 'fixture', status: confirmedStatus, listing_id: 'listing-1', idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown naming an identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: 'listing-1', idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, idempotency_token: PROBE_TOKEN } }
  ];
}

const superRefineProbes: Readonly<Record<string, ReadonlyArray<Probe>>> = {
  'marketplace_saved_listings:output:anyOf[0]': [
    { label: 'complete page without a cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: null, coverage: 'complete' } },
    { label: 'combined window over the bound', value: { ok: true, backend: 'fixture', listings: [PROBE_LISTING], unavailable_ids: Array.from({ length: 20 }, (_unused, index) => `unavailable-${index}`), next_cursor: null, coverage: 'bounded' } },
    { label: 'non-canonical cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: 'not-a-cursor', coverage: 'bounded' } },
    { label: 'complete page carrying a cursor', value: { ok: true, backend: 'fixture', listings: [], unavailable_ids: [], next_cursor: 'MA', coverage: 'complete' } }
  ],
  'marketplace_seller_info:output:anyOf[0].reputation': [
    { label: 'rated reputation', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: 10, feedback: [] } },
    { label: 'rating beside a verified-empty count', value: { listing_id: 'listing-1', seller_name: null, rating: 4.5, rating_count: 0, feedback: [] } },
    { label: 'feedback beside a verified-empty count', value: { listing_id: 'listing-1', seller_name: null, rating: null, rating_count: 0, feedback: [{ label: 'fast', count: 1 }] } }
  ],
  'marketplace_my_listings:output:anyOf[0]': [
    { label: 'empty observed page', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: null, coverage: 'complete', digest: PROBE_DIGEST } },
    { label: 'non-canonical cursor', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: 'not-a-cursor', coverage: 'bounded', digest: PROBE_DIGEST } },
    { label: 'complete page carrying a cursor', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [], observed_count: 0, next_cursor: 'MA', coverage: 'complete', digest: PROBE_DIGEST } },
    { label: 'window larger than the observed set', value: { ok: true, backend: 'fixture', source: 'own_account', account: { id: null, name: null }, listings: [PROBE_OWN_LISTING], observed_count: 0, next_cursor: null, coverage: 'complete', digest: PROBE_DIGEST } }
  ],
  'marketplace_my_listings:output:anyOf[0].listings[]': [
    { label: 'published listing', value: PROBE_OWN_LISTING },
    { label: 'draft listing carrying a url', value: { ...PROBE_OWN_LISTING, status: 'draft' } }
  ],
  'marketplace_listing_publish:output:anyOf[0]': [
    { label: 'confirmed publish', value: { ok: true, backend: 'fixture', status: 'published', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN } },
    { label: 'published without an identity', value: { ok: true, backend: 'fixture', status: 'published', listing_id: null, url: null, idempotency_token: PROBE_TOKEN } },
    { label: 'confirmed publish with a reconcile directive', value: { ok: true, backend: 'fixture', status: 'published', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown publish naming an identity', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: 'listing-1', url: null, idempotency_token: PROBE_TOKEN, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown publish without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing_id: null, url: null, idempotency_token: PROBE_TOKEN } }
  ],
  'marketplace_listing_edit:input:': [
    { label: 'title-only edit', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null }, changes: { title: 'Bike' } } },
    { label: 'photo replacement without the old set', value: { listing_id: 'listing-1', operation: 'edit', expected: { status: 'active', updated_at: null }, changes: { images: ['https://fbcdn.net/photo.jpg'] } } }
  ],
  'marketplace_listing_edit:output:anyOf[0]': [
    { label: 'confirmed edit', value: { ok: true, backend: 'fixture', status: 'edited', listing: PROBE_EDITED_LISTING } },
    { label: 'edited without a listing record', value: { ok: true, backend: 'fixture', status: 'edited', listing: null } },
    { label: 'confirmed edit with a reconcile directive', value: { ok: true, backend: 'fixture', status: 'edited', listing: PROBE_EDITED_LISTING, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown edit naming a listing state', value: { ok: true, backend: 'fixture', status: 'unknown', listing: PROBE_EDITED_LISTING, reconciliation: 'reconcile_before_retry' } },
    { label: 'unknown edit without a reconcile directive', value: { ok: true, backend: 'fixture', status: 'unknown', listing: null } }
  ],
  'marketplace_listing_edit:output:anyOf[0].listing': [
    { label: 'published edited listing', value: PROBE_EDITED_LISTING },
    { label: 'draft edited listing carrying a url', value: { ...PROBE_EDITED_LISTING, status: 'draft' } }
  ],
  'marketplace_listing_mark_sold:output:anyOf[0]': targetWriteProbes('marked_sold'),
  'marketplace_listing_remove:output:anyOf[0]': targetWriteProbes('removed'),
  'events_fetch:output:anyOf[0].event': EVENT_PROBES,
  'events_search:output:anyOf[0].events[]': EVENT_PROBES
};

function buildSideConstraints(schema: z.ZodType, toolName: string, side: 'input' | 'output'): ConstraintEntry[] {
  const sites: ConstraintSite[] = [];
  collectConstraints(schema, '', new Set(), sites);
  return sites.map(({ entry, owner }) => {
    if (entry.kind !== 'superRefine') return entry;
    const probes = superRefineProbes[`${toolName}:${side}:${entry.path}`];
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

  it('pins every superRefine constraint with a behavioral probe', () => {
    const pinned = new Set<string>();
    for (const tool of buildContract()) {
      for (const side of ['input', 'output'] as const) {
        for (const entry of tool.constraints[side]) {
          if (entry.kind !== 'superRefine') continue;
          pinned.add(`${tool.name}:${side}:${entry.path}`);
          const probes = entry.probes ?? [];
          expect(probes.length).toBeGreaterThan(0);
          expect(probes.some((probe) => 'ok' in probe.outcome)).toBe(true);
          expect(probes.some((probe) => !('ok' in probe.outcome))).toBe(true);
        }
      }
    }
    expect(Object.keys(superRefineProbes).sort()).toEqual([...pinned].sort());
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
