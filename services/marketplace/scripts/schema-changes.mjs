#!/usr/bin/env node
// Maintains the marketplace schema-change ledger under schema/changes and the generated
// src/schema-version.ts. Every contract change is one independently maintained entry, so two
// pull requests that change the contract touch two files and never contend on a shared
// version literal. The version is assigned at integration time from the base ledger, so a
// published version is never reused and a branch that lost the race is rewritten instead of
// merged with a stale number.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const serviceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const changesDir = join(serviceRoot, 'schema', 'changes');
const contractsDir = join(serviceRoot, 'schema', 'contracts');
const generatedPath = join(serviceRoot, 'src', 'schema-version.ts');

const entryFields = ['change', 'kind', 'version', 'summary', 'migration'];
const changeKinds = ['additive', 'breaking'];
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// A release-<version> name belongs to the published history, so it must carry exactly that
// version. Without the rule a released entry could lose its version and be reassigned.
const releasedChangePattern = /^release-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

class LedgerError extends Error {}

function fail(message) {
  throw new LedgerError(message);
}

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseVersion(text) {
  const match = semverPattern.exec(text);
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function formatVersion(version) {
  return `${version.major}.${version.minor}.${version.patch}`;
}

function compareVersions(left, right) {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

// An additive change advances the minor version, a breaking change advances the major one.
function nextVersion(current, kind) {
  if (kind === 'breaking') return { major: current.major + 1, minor: 0, patch: 0 };
  return { major: current.major, minor: current.minor + 1, patch: 0 };
}

function byChangeId(left, right) {
  if (left.raw.change === right.raw.change) return 0;
  return left.raw.change < right.raw.change ? -1 : 1;
}

function collectFiles(dir) {
  if (!existsSync(dir)) fail(`the change directory ${dir} is missing`);
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}

function parseEntries(files) {
  const entries = [];
  for (const file of files) {
    let raw;
    try {
      raw = JSON.parse(file.text);
    } catch (error) {
      fail(`${file.name}: the entry is not valid JSON (${describe(error)})`);
    }
    entries.push({ name: file.name, stem: file.name.slice(0, -'.json'.length), raw });
  }
  return entries;
}

function validateEntry(entry) {
  const errors = [];
  const raw = entry.raw;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return [`${entry.name}: the entry must be a JSON object`];
  }
  for (const key of Object.keys(raw)) {
    if (!entryFields.includes(key)) errors.push(`${entry.name}: unknown field "${key}"`);
  }
  if (typeof raw.change !== 'string' || raw.change.length === 0) {
    errors.push(`${entry.name}: "change" must be a non-empty string`);
  } else if (raw.change !== entry.stem) {
    errors.push(`${entry.name}: "change" is ${JSON.stringify(raw.change)} but the file name says ${JSON.stringify(entry.stem)}`);
  }
  if (!changeKinds.includes(raw.kind)) {
    errors.push(`${entry.name}: "kind" must be "additive" or "breaking"`);
  }
  if (typeof raw.summary !== 'string' || raw.summary.trim() === '') {
    errors.push(`${entry.name}: "summary" must be a non-empty string`);
  }
  if (raw.version !== undefined && (typeof raw.version !== 'string' || parseVersion(raw.version) === null)) {
    errors.push(`${entry.name}: "version" must be a semantic version like 1.2.3 without leading zeros`);
  }
  if (raw.kind === 'breaking' && (typeof raw.migration !== 'string' || raw.migration.trim() === '')) {
    errors.push(`${entry.name}: a breaking change must carry a non-empty "migration" note`);
  }
  const released = typeof raw.change === 'string' ? releasedChangePattern.exec(raw.change) : null;
  if (released !== null) {
    const releasedVersion = `${released[1]}.${released[2]}.${released[3]}`;
    if (raw.version === undefined) {
      errors.push(`${entry.name}: the released change ${JSON.stringify(raw.change)} must carry the version ${releasedVersion}`);
    } else if (raw.version !== releasedVersion) {
      errors.push(`${entry.name}: the released change ${JSON.stringify(raw.change)} must carry the version ${releasedVersion}, not ${JSON.stringify(raw.version)}. A published version is immutable.`);
    }
  }
  return errors;
}

function checkUniqueness(entries) {
  const errors = [];
  const byChange = new Map();
  const byVersion = new Map();
  for (const entry of entries) {
    const change = entry.raw.change;
    if (typeof change === 'string') {
      if (byChange.has(change)) errors.push(`${entry.name}: the change ${JSON.stringify(change)} is already recorded in ${byChange.get(change)}`);
      else byChange.set(change, entry.name);
    }
    const version = entry.raw.version;
    if (typeof version === 'string') {
      if (byVersion.has(version)) errors.push(`${entry.name}: the version ${version} is already recorded in ${byVersion.get(version)}`);
      else byVersion.set(version, entry.name);
    }
  }
  return errors;
}

function loadCurrentEntries() {
  const entries = parseEntries(collectFiles(changesDir));
  const errors = entries.flatMap(validateEntry);
  if (errors.length > 0) fail(`the change ledger is invalid:\n${errors.join('\n')}`);
  return entries;
}

function assignedEntries(entries) {
  return entries.filter((entry) => entry.raw.version !== undefined);
}

function highestVersion(entries) {
  let highest = null;
  for (const entry of assignedEntries(entries)) {
    const version = parseVersion(entry.raw.version);
    if (highest === null || compareVersions(version, highest) > 0) highest = version;
  }
  return highest;
}

function generatedContent(version) {
  return [
    '// Generated by services/marketplace/scripts/schema-changes.mjs from schema/changes/*.json.',
    '// Do not edit by hand: run npm run schema:assign in services/marketplace instead.',
    `export const SCHEMA_VERSION = '${version}';`,
    '',
  ].join('\n');
}

function checkGeneratedFile(version) {
  let actual;
  try {
    actual = readFileSync(generatedPath, 'utf8');
  } catch {
    fail(`${generatedPath} is missing. Run npm run schema:assign to generate it.`);
  }
  if (actual !== generatedContent(version)) {
    fail(`${generatedPath} does not match the ledger. The highest assigned version is ${version}. Run npm run schema:assign to regenerate it.`);
  }
}

function git(repoRoot, args, quiet = false) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'pipe'],
  });
}

function readContractFiles(dir) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  if (names.length === 0) return null;
  const contract = {};
  for (const name of names) contract[name] = readFileSync(join(dir, name), 'utf8');
  return contract;
}

function contractFilesEqual(left, right) {
  if (left === null || right === null) return left === right;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function loadBaseFromGit(ref) {
  let repoRoot;
  try {
    repoRoot = git(serviceRoot, ['rev-parse', '--show-toplevel']).trim();
  } catch (error) {
    fail(`could not locate the repository root from ${serviceRoot} (${describe(error)})`);
  }
  const serviceRelative = relative(repoRoot, serviceRoot).replaceAll('\\', '/');
  const schemaPrefix = serviceRelative === '' ? 'schema/' : `${serviceRelative}/schema/`;
  let listing;
  try {
    listing = git(repoRoot, ['ls-tree', '-r', '--name-only', ref, '--', schemaPrefix]);
  } catch (error) {
    fail(`could not read ${schemaPrefix} from ${ref} (${describe(error)})`);
  }
  const files = [];
  const contract = {};
  for (const path of listing.split('\n')) {
    if (path === '') continue;
    if (path.startsWith(`${schemaPrefix}changes/`) && path.endsWith('.json')) {
      let text;
      try {
        text = git(repoRoot, ['show', `${ref}:${path}`]);
      } catch (error) {
        fail(`could not read ${path} from ${ref} (${describe(error)})`);
      }
      files.push({ name: path.slice(`${schemaPrefix}changes/`.length), text });
    } else if (path.startsWith(`${schemaPrefix}contracts/`) && path.endsWith('.json')) {
      let text;
      try {
        text = git(repoRoot, ['show', `${ref}:${path}`]);
      } catch (error) {
        fail(`could not read ${path} from ${ref} (${describe(error)})`);
      }
      contract[path.slice(`${schemaPrefix}contracts/`.length)] = text;
    }
  }
  return { files, contract: Object.keys(contract).length === 0 ? null : contract, label: ref };
}

function loadBaseFromDir(dir) {
  const root = resolve(dir);
  const baseChangesDir = join(root, 'schema', 'changes');
  if (!existsSync(baseChangesDir)) fail(`the base directory ${root} has no schema/changes directory`);
  const files = readdirSync(baseChangesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(baseChangesDir, name), 'utf8') }));
  const contract = readContractFiles(join(root, 'schema', 'contracts'));
  return { files, contract, label: root };
}

function loadBase(options) {
  return options.base !== null ? loadBaseFromGit(options.base) : loadBaseFromDir(options.baseDir);
}

function baseEntries(base) {
  const entries = parseEntries(base.files);
  const errors = [...entries.flatMap(validateEntry), ...checkUniqueness(entries)];
  if (errors.length > 0) fail(`the base ledger is invalid:\n${errors.join('\n')}`);
  return entries;
}

function assertPublishedEntriesPreserved(entries, baseLedger) {
  const baseAssigned = assignedEntries(baseLedger);
  for (const baseEntry of baseAssigned) {
    const change = JSON.stringify(baseEntry.raw.change);
    const current = entries.find((entry) => entry.raw.change === baseEntry.raw.change);
    if (current === undefined) {
      fail(`the released change ${change} is missing from the change ledger. Rebase onto the base before checking or assigning.`);
    }
    if (current.raw.version !== baseEntry.raw.version) {
      fail(`the released change ${change} changed version from ${baseEntry.raw.version} to ${current.raw.version}. A published version is immutable.`);
    }
    if (current.raw.kind !== baseEntry.raw.kind
      || current.raw.summary !== baseEntry.raw.summary
      || (current.raw.migration ?? null) !== (baseEntry.raw.migration ?? null)) {
      fail(`the released change ${change} changed after publication. Rebase onto the base and restore the published entry.`);
    }
  }
  return baseAssigned;
}

function compareWithBase(entries, options) {
  const base = loadBase(options);
  const baseLedger = baseEntries(base);
  const baseAssigned = assertPublishedEntriesPreserved(entries, baseLedger);
  if (baseAssigned.length === 0) {
    if (options.baseDir !== null) {
      fail(`the base ledger ${base.label} holds no assigned change, so there is no published version to continue from`);
    }
    // A base without a ledger predates the contract history, so there is nothing to compare.
  } else {
    const baseByChange = new Map(baseLedger.map((entry) => [entry.raw.change, entry]));
    const baseMax = highestVersion(baseLedger);
    const newEntries = entries.filter((entry) => !baseByChange.has(entry.raw.change)).sort(byChangeId);
    let expected = baseMax;
    for (const entry of newEntries) {
      const wanted = nextVersion(expected, entry.raw.kind);
      if (entry.raw.version !== undefined) {
        const actual = parseVersion(entry.raw.version);
        if (compareVersions(actual, baseMax) <= 0) {
          fail(`the change ${JSON.stringify(entry.raw.change)} claims the version ${entry.raw.version}, which is not newer than the released maximum ${formatVersion(baseMax)}. A published version is never reused.`);
        }
        if (compareVersions(actual, wanted) !== 0) {
          fail(`the change ${JSON.stringify(entry.raw.change)} claims the version ${entry.raw.version}, but the assignment from ${formatVersion(baseMax)} is ${formatVersion(wanted)}. Run npm run schema:assign -- --base ${base.label} to rewrite it.`);
        }
      }
      expected = wanted;
    }
  }
  const contract = readContractFiles(contractsDir);
  if (!contractFilesEqual(contract, base.contract)) {
    const recorded = entries.some((entry) => {
      const baseEntry = baseLedger.find((candidate) => candidate.raw.change === entry.raw.change);
      if (baseEntry === undefined) return true;
      return baseEntry.raw.kind !== entry.raw.kind
        || baseEntry.raw.summary !== entry.raw.summary
        || (baseEntry.raw.migration ?? null) !== (entry.raw.migration ?? null);
    });
    if (!recorded) {
      fail('the public contract snapshots differ from the base but no change entry records it. Add one entry under schema/changes.');
    }
  }
  return base;
}

function serializeEntry(raw) {
  const ordered = { change: raw.change, kind: raw.kind };
  if (raw.version !== undefined) ordered.version = raw.version;
  ordered.summary = raw.summary;
  if (raw.migration !== undefined) ordered.migration = raw.migration;
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

function writeEntries(entries, names) {
  const wanted = new Set(names);
  const written = [];
  for (const entry of entries) {
    if (!wanted.has(entry.name)) continue;
    const path = join(changesDir, entry.name);
    const content = serializeEntry(entry.raw);
    if (existsSync(path) && readFileSync(path, 'utf8') === content) continue;
    writeFileSync(path, content);
    written.push(entry.name);
  }
  return written;
}

function runCheck(options) {
  const entries = loadCurrentEntries();
  const highest = highestVersion(entries);
  if (highest === null) fail('the ledger holds no assigned change, so there is no version to publish');
  // The base comparison runs first: it names the published version a branch conflicts with,
  // which is more precise than the ledger-wide uniqueness report.
  if (options.base !== null || options.baseDir !== null) compareWithBase(entries, options);
  const duplicates = checkUniqueness(entries);
  if (duplicates.length > 0) fail(`the change ledger is invalid:\n${duplicates.join('\n')}`);
  if (options.requireAssigned) {
    const pending = entries.filter((entry) => entry.raw.version === undefined);
    if (pending.length > 0) {
      fail(`the change ${JSON.stringify(pending[0].raw.change)} has no version yet. Run npm run schema:assign to assign it.`);
    }
  }
  checkGeneratedFile(formatVersion(highest));
  console.log(`the change ledger is consistent (${entries.length} changes, version ${formatVersion(highest)})`);
}

function runAssign(options) {
  const entries = loadCurrentEntries();
  const highest = highestVersion(entries);
  if (highest === null && (options.base === null && options.baseDir === null)) {
    fail('the ledger holds no assigned change, so there is no version to continue from');
  }
  let next = highest;
  let changed = [];
  if (options.base !== null || options.baseDir !== null) {
    const base = loadBase(options);
    const baseLedger = baseEntries(base);
    const baseByChange = new Map(baseLedger.map((entry) => [entry.raw.change, entry]));
    const baseAssigned = assertPublishedEntriesPreserved(entries, baseLedger);
    if (baseAssigned.length === 0) {
      fail(`the base ledger ${base.label} holds no assigned change, so there is no published version to continue from`);
    }
    const baseMax = highestVersion(baseLedger);
    next = baseMax;
    for (const entry of entries.filter((candidate) => !baseByChange.has(candidate.raw.change)).sort(byChangeId)) {
      const version = nextVersion(next, entry.raw.kind);
      const versionText = formatVersion(version);
      if (entry.raw.version !== versionText) {
        entry.raw.version = versionText;
        changed.push(entry.name);
      }
      next = version;
    }
  } else {
    const pending = entries.filter((entry) => entry.raw.version === undefined).sort(byChangeId);
    for (const entry of pending) {
      if (next === null) fail('the ledger holds no assigned change, so there is no version to continue from');
      const version = nextVersion(next, entry.raw.kind);
      entry.raw.version = formatVersion(version);
      next = version;
      changed.push(entry.name);
    }
  }
  const errors = checkUniqueness(entries);
  if (errors.length > 0) fail(`the change ledger is invalid:\n${errors.join('\n')}`);
  const assignedHighest = highestVersion(entries);
  if (assignedHighest === null) fail('the ledger holds no assigned change, so there is no version to publish');
  const target = formatVersion(assignedHighest);
  const generated = generatedContent(target);
  const generatedCurrent = existsSync(generatedPath) && readFileSync(generatedPath, 'utf8') === generated;
  if (changed.length === 0 && generatedCurrent) {
    console.log(`every change already carries a version and ${generatedPath} is current. Nothing to assign.`);
    return;
  }
  const written = writeEntries(entries, changed);
  writeFileSync(generatedPath, generated);
  console.log(`assigned ${changed.length} change(s), wrote ${written.length} entry file(s), and set the version to ${target}`);
}

function runHistory() {
  const entries = loadCurrentEntries();
  const lines = [];
  const assigned = assignedEntries(entries).sort((left, right) => compareVersions(parseVersion(left.raw.version), parseVersion(right.raw.version)));
  for (const entry of assigned) {
    lines.push(`## ${entry.raw.version} (${entry.raw.kind})`);
    lines.push('');
    lines.push(`- change: \`${entry.raw.change}\``);
    lines.push(`- summary: ${entry.raw.summary}`);
    if (entry.raw.migration !== undefined) lines.push(`- migration: ${entry.raw.migration}`);
    lines.push('');
  }
  const pending = entries.filter((entry) => entry.raw.version === undefined).sort(byChangeId);
  if (pending.length > 0) {
    lines.push('## Pending');
    lines.push('');
    for (const entry of pending) {
      lines.push(`- \`${entry.raw.change}\` (${entry.raw.kind}): ${entry.raw.summary}`);
    }
    lines.push('');
  }
  console.log(lines.join('\n'));
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value`);
  return value;
}

function parseArgs(argv) {
  const options = { mode: null, requireAssigned: false, base: null, baseDir: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.mode = 'check';
    else if (arg === '--assign') options.mode = 'assign';
    else if (arg === '--history') options.mode = 'history';
    else if (arg === '--require-assigned') options.requireAssigned = true;
    else if (arg === '--base') options.base = requireValue(argv, ++index, '--base');
    else if (arg === '--base-dir') options.baseDir = requireValue(argv, ++index, '--base-dir');
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.mode === null) fail('one of --check, --assign, or --history is required');
  if (options.base !== null && options.baseDir !== null) fail('--base and --base-dir cannot be combined');
  if (options.mode === 'history' && (options.base !== null || options.baseDir !== null || options.requireAssigned)) {
    fail('--history takes no other option');
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === 'check') runCheck(options);
  else if (options.mode === 'assign') runAssign(options);
  else runHistory();
}

try {
  main();
} catch (error) {
  if (error instanceof LedgerError) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
  console.error(`error: ${describe(error)}`);
  process.exit(1);
}
