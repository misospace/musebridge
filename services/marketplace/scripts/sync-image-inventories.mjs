#!/usr/bin/env node
// Syncs the distribution records with what a built image actually ships.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDpkgStatus } from './generate-os-package-inventory.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(scriptDir, '..');
const distributionDir = join(serviceDir, 'distribution');
const componentsPath = join(distributionDir, 'image-components.json');
const dockerfilePath = join(serviceDir, 'Dockerfile');

const dpkgStatusPath = 'var/lib/dpkg/status';

class SyncFailure extends Error {}

function fail(detail) {
  throw new SyncFailure(detail);
}

function parseRoot(argv) {
  const index = argv.indexOf('--root');
  if (index === -1) return '/';
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) fail('--root needs a directory argument');
  return value;
}

function readText(path) {
  if (!existsSync(path)) fail(`${path} is missing`);
  const text = readFileSync(path, 'utf8');
  if (text.trim() === '') fail(`${path} is empty`);
  return text;
}

// The base record must name the one digest-pinned image every stage builds on, so a
// Dockerfile whose base moved or lost its pin fails here instead of recording a guess.
export function baseImageReference() {
  const matches = [...readText(dockerfilePath).matchAll(/^FROM\s+(\S+@sha256:[0-9a-f]{64})\s+AS\s+base\s*$/gm)];
  if (matches.length !== 1) {
    fail(`the Dockerfile must record exactly one digest-pinned "AS base" image, found ${matches.length}`);
  }
  return matches[0][1];
}

// A recorded marker must be a line the shipped file itself carries, so markers come
// from the file's own lines rather than being reconstructed from the parsed version.
function nodeVersionEvidence(root) {
  const headerPath = join(root, 'usr/local/include/node/node_version.h');
  const lines = readText(headerPath).split('\n');
  const names = ['NODE_MAJOR_VERSION', 'NODE_MINOR_VERSION', 'NODE_PATCH_VERSION'];
  const markers = [];
  const numbers = [];
  for (const name of names) {
    const line = lines.find((candidate) => new RegExp(`^\\s*#define\\s+${name}\\s`).test(candidate));
    if (line === undefined) fail(`${headerPath} does not report ${name}`);
    const number = line.match(new RegExp(`${name}\\s+(\\d+)`))?.[1];
    if (number === undefined) fail(`${headerPath} reports ${name} without a number`);
    markers.push(line.trim());
    numbers.push(number);
  }
  return { version: numbers.join('.'), contains: markers };
}

function npmVersionEvidence(root) {
  const packagePath = join(root, 'usr/local/lib/node_modules/npm/package.json');
  const raw = readText(packagePath);
  let version;
  try {
    version = JSON.parse(raw).version;
  } catch {
    fail(`${packagePath} is not valid JSON`);
  }
  if (typeof version !== 'string' || version === '') fail(`${packagePath} records no version`);
  const line = raw.split('\n').find((candidate) => /^\s*"version"\s*:/.test(candidate));
  if (line === undefined) fail(`${packagePath} carries no version line to record as evidence`);
  if (!line.includes(version)) fail(`${packagePath} carries no version line for ${version}`);
  return { version, contains: [line.trim().replace(/,$/, '')] };
}

// Records whose meaning a script cannot derive stay behind a curation gate: the sync
// refuses to write at all when one no longer matches the image, because guessing a
// licence marker or a browser record would be exactly the drift the inventories exist
// to prevent.
function assertCuration(root, components) {
  for (const osPackage of components.osPackages ?? []) {
    const copyrightPath = join(root, osPackage.copyrightFile ?? fail(`${osPackage.name} records no copyright file`));
    if (!existsSync(copyrightPath)) fail(`manual curation needed: ${osPackage.name} ships no ${osPackage.copyrightFile}`);
    const text = readFileSync(copyrightPath, 'latin1');
    for (const marker of osPackage.copyrightMarkers ?? []) {
      if (!text.includes(marker)) {
        fail(`manual curation needed: ${osPackage.copyrightFile} no longer carries the recorded marker ${JSON.stringify(marker)}`);
      }
    }
  }
  for (const browser of components.browsers ?? []) {
    if (!existsSync(join(root, browser.installPath))) {
      fail(`manual curation needed: browser ${browser.id} is not installed at ${browser.installPath}`);
    }
    for (const notice of browser.bundledNotices ?? []) {
      if (!existsSync(join(root, browser.installPath, notice))) {
        fail(`manual curation needed: browser ${browser.id} no longer ships ${notice}`);
      }
    }
    const evidence = browser.versionEvidence;
    if (evidence === undefined) continue;
    const evidencePath = join(root, browser.installPath, evidence.file ?? fail(`browser ${browser.id} has version evidence without a file`));
    if (!existsSync(evidencePath)) fail(`manual curation needed: ${evidencePath} is missing`);
    const content = readFileSync(evidencePath, 'latin1');
    for (const marker of evidence.contains ?? []) {
      if (!content.includes(marker)) {
        fail(`manual curation needed: browser ${browser.id} evidence ${evidencePath} does not report ${JSON.stringify(marker)}`);
      }
    }
  }
}

function sameMarkers(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((marker, index) => marker === right[index]);
}

function scriptExitCode(script, args) {
  try {
    execFileSync(process.execPath, [join(scriptDir, script), ...args], { stdio: 'inherit' });
    return 0;
  } catch (error) {
    if (typeof error?.status === 'number') return error.status;
    throw error;
  }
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
  const check = process.argv.includes('--check');
  const statusPath = join(root, dpkgStatusPath);
  if (!existsSync(statusPath)) fail(`${statusPath} is missing`);
  const installed = parseDpkgStatus(readFileSync(statusPath, 'utf8'));

  let components;
  try {
    components = JSON.parse(readFileSync(componentsPath, 'utf8'));
  } catch {
    fail(`${componentsPath} is not valid JSON`);
  }

  assertCuration(root, components);

  const changes = [];
  const baseReference = baseImageReference();
  if (components.baseImage?.reference !== baseReference) {
    changes.push(`base image reference -> ${baseReference}`);
    components.baseImage = { ...components.baseImage, reference: baseReference };
  }
  for (const entry of components.runtime ?? []) {
    if (entry.id !== 'node' && entry.id !== 'npm') continue;
    const evidence = entry.id === 'node' ? nodeVersionEvidence(root) : npmVersionEvidence(root);
    if (entry.version === evidence.version && sameMarkers(entry.versionEvidence?.contains, evidence.contains)) continue;
    changes.push(`${entry.id} runtime record -> ${evidence.version}`);
    entry.version = evidence.version;
    entry.versionEvidence = { ...entry.versionEvidence, contains: evidence.contains };
  }
  for (const osPackage of components.osPackages ?? []) {
    const version = installed.get(osPackage.name);
    if (version === undefined) fail(`the image does not ship the curated package ${osPackage.name}`);
    if (osPackage.debianVersion !== version) {
      changes.push(`${osPackage.name} -> ${version}`);
      osPackage.debianVersion = version;
    }
  }

  if (check) {
    const osStatus = scriptExitCode('generate-os-package-inventory.mjs', ['--root', root, '--check']);
    const noticesStatus = scriptExitCode('generate-third-party-notices.mjs', ['--check']);
    for (const change of changes) console.log(`image-components.json: ${change}`);
    console.log(`os-packages.json is ${osStatus === 0 ? 'up to date' : 'out of date (see the generator report above)'}`);
    console.log(`THIRD-PARTY-NOTICES.md is ${noticesStatus === 0 ? 'up to date' : 'out of date (see the generator report above)'}`);
    if (changes.length === 0 && osStatus === 0 && noticesStatus === 0) {
      console.log(`all distribution records match the image (${installed.size} Debian packages)`);
      return;
    }
    process.exit(1);
  }

  const osStatus = scriptExitCode('generate-os-package-inventory.mjs', ['--root', root]);
  if (osStatus !== 0) {
    fail(`the package inventory generator exited with status ${osStatus}; no records were written`);
  }
  writeFileSync(componentsPath, `${JSON.stringify(components, null, 2)}\n`);
  const noticesStatus = scriptExitCode('generate-third-party-notices.mjs', []);
  if (noticesStatus !== 0) {
    fail(`the notices generator exited with status ${noticesStatus}; image-components.json and os-packages.json were written, but THIRD-PARTY-NOTICES.md was not`);
  }
  for (const change of changes) console.log(`image-components.json: ${change}`);
  if (changes.length === 0) {
    console.log(`all distribution records match the image (${installed.size} Debian packages)`);
    return;
  }
  console.log(`synced ${changes.length} record${changes.length === 1 ? '' : 's'} and regenerated the derived files`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
