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

function buildContract(): ContractTool[] {
  const tools: ContractTool[] = [];
  for (const tool of TOOLS as readonly ToolEntry[]) {
    const entry: ContractTool = {
      name: tool.name,
      input: jsonSchema(tool.inputSchema),
      output: jsonSchema(tool.outputSchema),
      definition: normalize(tool.definition),
    };
    if (tool.requires !== undefined) entry.requires = normalize(tool.requires);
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
