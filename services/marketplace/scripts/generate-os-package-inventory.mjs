#!/usr/bin/env node
// Generates the Debian package inventory the published container image ships.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(scriptDir, '..');
const outputPath = join(serviceDir, 'distribution', 'os-packages.json');

const dpkgStatusPath = 'var/lib/dpkg/status';
const copyrightRoot = 'usr/share/doc';

// dpkg keeps removed packages in the status file, and a removed package ships no code.
const removedStates = new Set(['not-installed', 'config-files', 'half-installed']);

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  if (index === -1) return '/';
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) throw new Error('--root needs a directory argument');
  return value;
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isInstalled(status) {
  if (status === null) return true;
  const state = status.trim().split(/\s+/).pop();
  return !removedStates.has(state);
}

export function parseDpkgStatus(text) {
  const installed = new Map();
  for (const stanza of text.split('\n\n')) {
    let name = null;
    let version = null;
    let status = null;
    for (const line of stanza.split('\n')) {
      if (line.startsWith('Package: ')) name = line.slice('Package: '.length).trim();
      else if (line.startsWith('Version: ')) version = line.slice('Version: '.length).trim();
      else if (line.startsWith('Status: ')) status = line.slice('Status: '.length).trim();
    }
    if (name === null || !isInstalled(status)) continue;
    if (version === null) throw new Error(`${name} is installed without a version`);
    const known = installed.get(name);
    if (known !== undefined && known !== version) {
      throw new Error(`${name} is installed at two versions: ${known} and ${version}`);
    }
    installed.set(name, version);
  }
  return installed;
}

function readCommittedCoverage() {
  const coverage = new Map();
  let document;
  try {
    document = JSON.parse(readFileSync(outputPath, 'utf8'));
  } catch {
    return coverage;
  }
  for (const entry of document.packages ?? []) {
    if (typeof entry?.name === 'string' && typeof entry?.copyright === 'string') {
      coverage.set(entry.name, entry.copyright);
    }
  }
  return coverage;
}

function copyrightPathFor(root, name, coverage) {
  const own = `/${copyrightRoot}/${name}/copyright`;
  if (existsSync(join(root, copyrightRoot, name, 'copyright'))) return own;
  const recorded = coverage.get(name);
  if (recorded === undefined) {
    throw new Error(`${name} ships no copyright file and the committed inventory records no notice for it`);
  }
  if (!existsSync(join(root, recorded))) {
    throw new Error(`${name} ships no copyright file and the recorded notice ${recorded} is missing from the image`);
  }
  return recorded;
}

function renderInventory(packages) {
  const lines = packages.map(
    (entry) =>
      `    { "name": ${JSON.stringify(entry.name)}, "version": ${JSON.stringify(entry.version)}, "copyright": ${JSON.stringify(entry.copyright)} }`,
  );
  return `{\n  "packages": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

function describeDifferences(expected, actual) {
  const lines = [];
  const actualByName = new Map(actual.map((entry) => [entry.name, entry]));
  for (const entry of expected) {
    const known = actualByName.get(entry.name);
    if (known === undefined) {
      lines.push(`missing ${entry.name}@${entry.version}`);
      continue;
    }
    if (known.version !== entry.version) {
      lines.push(`${entry.name}: recorded ${entry.version}, installed ${known.version}`);
    }
    if (known.copyright !== entry.copyright) {
      lines.push(`${entry.name}: recorded notice ${entry.copyright}, the image ships ${known.copyright}`);
    }
  }
  const expectedNames = new Set(expected.map((entry) => entry.name));
  for (const entry of actual) {
    if (!expectedNames.has(entry.name)) lines.push(`unexpected ${entry.name}@${entry.version}`);
  }
  return lines;
}

function main() {
  try {
    run();
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

function run() {
  const root = parseRoot(process.argv.slice(2));
  const statusPath = join(root, dpkgStatusPath);
  if (!existsSync(statusPath)) throw new Error(`${statusPath} is missing`);
  const installed = parseDpkgStatus(readFileSync(statusPath, 'utf8'));
  const coverage = readCommittedCoverage();
  const packages = [...installed.entries()]
    .sort((left, right) => compareText(left[0], right[0]))
    .map(([name, version]) => ({ name, version, copyright: copyrightPathFor(root, name, coverage) }));
  const rendered = renderInventory(packages);

  if (process.argv.includes('--check')) {
    let committed;
    try {
      committed = readFileSync(outputPath, 'utf8');
    } catch {
      console.error(`os-packages.json is missing at ${outputPath}; run this script without --check to write it`);
      process.exit(1);
    }
    if (committed === rendered) {
      console.log(`os-packages.json is up to date (${packages.length} packages)`);
      process.exit(0);
    }
    let committedPackages;
    try {
      committedPackages = JSON.parse(committed).packages ?? [];
    } catch {
      committedPackages = [];
    }
    console.error('os-packages.json is out of date with the image:');
    for (const line of describeDifferences(committedPackages, packages)) console.error(`  ${line}`);
    process.exit(1);
  }

  writeFileSync(outputPath, rendered);
  console.log(`wrote ${packages.length} packages to ${outputPath}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
