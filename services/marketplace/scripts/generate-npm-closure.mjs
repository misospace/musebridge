#!/usr/bin/env node
// Generates the npm production-closure inventory the published container image ships.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(scriptDir, '..');
const lockfilePath = join(serviceDir, '..', '..', 'package-lock.json');
const outputPath = join(serviceDir, 'distribution', 'npm-closure.json');

const workspacePackageName = 'marketplace-mcp';
const workspacePackagePath = 'services/marketplace';

function packageNameFromPath(lockPath) {
  const marker = 'node_modules/';
  const index = lockPath.lastIndexOf(marker);
  if (index === -1) return null;
  const segments = lockPath.slice(index + marker.length).split('/');
  return segments[0].startsWith('@') ? `${segments[0]}/${segments[1]}` : segments[0];
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function productionClosure(lock) {
  const byPackage = new Map();
  for (const [lockPath, entry] of Object.entries(lock.packages ?? {})) {
    if (lockPath === '') continue;
    if (entry.link === true) continue;
    if (entry.dev === true) continue;
    if (lockPath === workspacePackagePath) continue;
    if (entry.name === workspacePackageName) continue;
    if (typeof entry.version !== 'string') continue;
    const name = typeof entry.name === 'string' ? entry.name : packageNameFromPath(lockPath);
    if (typeof name !== 'string' || name === '') continue;
    const license = typeof entry.license === 'string' ? entry.license : null;
    const key = `${name}@${entry.version}`;
    const known = byPackage.get(key);
    if (known) {
      if (known.license !== license) {
        throw new Error(`${key} is pinned with two licences in the lockfile: ${known.license} and ${license}`);
      }
      known.paths.push(lockPath);
      continue;
    }
    byPackage.set(key, { name, version: entry.version, license, paths: [lockPath] });
  }
  // npm installs a package at more than one path, so the inventory lists each shipped package
  // once and records every path it is installed at.
  return [...byPackage.values()].sort(
    (left, right) => compareText(left.name, right.name) || compareText(left.version, right.version)
  );
}

function renderClosure(lock, packages) {
  const document = {
    lockfileVersion: lock.lockfileVersion,
    generatedFrom: 'package-lock.json',
    packages,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

function countEntries(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const paths = Array.isArray(entry.paths) ? entry.paths.join(', ') : '';
    const key = `${entry.name}@${entry.version} (license: ${entry.license ?? 'none'}; paths: ${paths})`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function describeDifferences(expected, actual) {
  const expectedCounts = countEntries(expected);
  const actualCounts = countEntries(actual);
  const lines = [];
  for (const [key, count] of expectedCounts) {
    const actualCount = actualCounts.get(key) ?? 0;
    if (actualCount < count) lines.push(`missing ${count - actualCount} x ${key}`);
  }
  for (const [key, count] of actualCounts) {
    const expectedCount = expectedCounts.get(key) ?? 0;
    if (expectedCount < count) lines.push(`unexpected ${count - expectedCount} x ${key}`);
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
  const lock = JSON.parse(readFileSync(lockfilePath, 'utf8'));
  const packages = productionClosure(lock);
  const rendered = renderClosure(lock, packages);

  if (process.argv.includes('--check')) {
    let committed;
    try {
      committed = readFileSync(outputPath, 'utf8');
    } catch {
      console.error(`npm-closure.json is missing at ${outputPath}; run this script without --check to write it`);
      process.exit(1);
    }
    if (committed === rendered) {
      console.log(`npm-closure.json is up to date (${packages.length} packages)`);
      process.exit(0);
    }
    let committedPackages;
    try {
      committedPackages = JSON.parse(committed).packages ?? [];
    } catch {
      committedPackages = [];
    }
    console.error('npm-closure.json is out of date with the lockfile:');
    for (const line of describeDifferences(packages, committedPackages)) console.error(`  ${line}`);
    process.exit(1);
  }

  writeFileSync(outputPath, rendered);
  console.log(`wrote ${packages.length} packages to ${outputPath}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
