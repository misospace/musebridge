#!/usr/bin/env node
// Verifies a built Marketplace MCP image against the committed distribution inventories.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE_REPOSITORY_URL_PATTERN, SOURCE_REVISION_PATTERN } from './source-archive.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(scriptDir, '..');
const repositoryLicenseTextsDir = join(serviceDir, 'distribution', 'license-texts');

const workspacePackageName = 'marketplace-mcp';
const docsDir = 'usr/share/doc/musebridge';
const nodeModulesDir = 'app/node_modules';

class CheckFailure extends Error {}

function fail(detail) {
  throw new CheckFailure(detail);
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

function readJson(path) {
  if (!existsSync(path)) fail(`${path} is missing`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${path} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isDirectory(path, entry) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const LICENSE_OR_NOTICE_PATTERN = /^(?:licen[cs]e|copying|notice|copyright|patent)(?:\.[^.]+)*$/i;

// Installs are keyed by their lockfile-style path, not just name@version: a duplicated nested
// copy removed from one parent changes what that parent resolves even when the version survives.
function collectInstalledPackages(root) {
  const installed = new Map();
  const visited = new Set();
  const record = (packageDirectory, installedPath) => {
    const manifestPath = join(packageDirectory, 'package.json');
    if (!existsSync(manifestPath)) return;
    let manifest = null;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      manifest = null;
    }
    if (manifest && typeof manifest.name === 'string' && typeof manifest.version === 'string') {
      if (manifest.name !== workspacePackageName) {
        installed.set(installedPath, {
          pair: `${manifest.name}@${manifest.version}`,
          license: typeof manifest.license === 'string' ? manifest.license : null,
          directory: packageDirectory,
        });
      }
    }
  };
  const scan = (nodeModulesPath, lockStylePath) => {
    let real;
    try {
      real = realpathSync(nodeModulesPath);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try {
      entries = readdirSync(nodeModulesPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(nodeModulesPath, entry.name);
      if (!isDirectory(child, entry)) continue;
      if (entry.name.startsWith('@')) {
        let scopedEntries;
        try {
          scopedEntries = readdirSync(child, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scopedEntry of scopedEntries) {
          const packageDirectory = join(child, scopedEntry.name);
          if (!isDirectory(packageDirectory, scopedEntry)) continue;
          const installedPath = `${lockStylePath}/${entry.name}/${scopedEntry.name}`;
          record(packageDirectory, installedPath);
          scan(join(packageDirectory, 'node_modules'), `${installedPath}/node_modules`);
        }
        continue;
      }
      const installedPath = `${lockStylePath}/${entry.name}`;
      record(child, installedPath);
      scan(join(child, 'node_modules'), `${installedPath}/node_modules`);
    }
  };
  scan(join(root, nodeModulesDir), 'node_modules');
  return installed;
}

function hasLicenseOrNoticeFile(packageDirectory) {
  let entries;
  try {
    entries = readdirSync(packageDirectory, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => {
    if (!LICENSE_OR_NOTICE_PATTERN.test(entry.name)) return false;
    try {
      const stats = statSync(join(packageDirectory, entry.name));
      return stats.isFile() && stats.size > 0;
    } catch {
      return false;
    }
  });
}

// dpkg keeps removed packages in the status file, and a removed package ships no code.
const removedPackageStates = new Set(['not-installed', 'config-files', 'half-installed']);

function isInstalledPackage(status) {
  if (status === null) return true;
  const state = status.trim().split(/\s+/).pop();
  return !removedPackageStates.has(state);
}

function parseInstalledPackages(text) {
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
    if (!name || !isInstalledPackage(status)) continue;
    if (version === null) fail(`${name} is installed without a version`);
    const known = installed.get(name);
    if (known !== undefined && known !== version) {
      fail(`${name} is installed at two versions: ${known} and ${version}`);
    }
    installed.set(name, version);
  }
  return installed;
}

function licenseTextFor(root, fileName) {
  const shipped = join(root, docsDir, 'distribution', 'license-texts', fileName);
  if (existsSync(shipped)) return readFileSync(shipped, 'utf8');
  // An image that does not ship the licence texts is still checked against the repository copy.
  return readFileSync(join(repositoryLicenseTextsDir, fileName), 'utf8');
}

// An excluded component names the paths the image must not contain as an absolute path whose last
// segment carries a wildcard, so another upstream revision is caught as well.
function globMatcher(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

// A recorded version is only honest when the files that ship carry it: the evidence marker must
// be present in the shipped file itself, so an inventory that drifts from the binaries fails.
function assertVersionEvidence(root, basePath, componentId, evidence) {
  if (evidence === undefined) return;
  const evidencePath = join(root, basePath, evidence.file ?? fail(`${componentId} has version evidence without a file`));
  if (!existsSync(evidencePath)) fail(`${evidencePath} is missing`);
  const content = readFileSync(evidencePath, 'latin1');
  for (const marker of evidence.contains ?? []) {
    if (!content.includes(marker)) fail(`${evidencePath} does not report ${JSON.stringify(marker)}`);
  }
}

function main() {
  let root;
  try {
    root = parseRoot(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL root: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const failures = [];
  const run = (name, check) => {
    try {
      check();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const docsPath = (relativePath) => join(root, docsDir, relativePath);
  let closure = null;
  let components = null;
  let closureByPath = null;
  let installedPackages = null;

  run('license-file', () => {
    readText(docsPath('LICENSE'));
  });

  run('notice-file', () => {
    readText(docsPath('NOTICE'));
  });

  run('third-party-notices-file', () => {
    readText(docsPath('THIRD-PARTY-NOTICES.md'));
  });

  run('distribution-inventories', () => {
    closure = readJson(docsPath(join('distribution', 'npm-closure.json')));
    components = readJson(docsPath(join('distribution', 'image-components.json')));
  });

  run('npm-production-closure', () => {
    if (!closure) fail('the npm closure inventory could not be read');
    const pinned = new Map();
    for (const entry of closure.packages ?? []) {
      if (entry.name === workspacePackageName) continue;
      for (const lockPath of entry.paths ?? []) {
        pinned.set(lockPath, entry);
      }
    }
    const installed = collectInstalledPackages(root);
    closureByPath = pinned;
    installedPackages = installed;
    const missing = [...pinned]
      .filter(([path]) => !installed.has(path))
      .map(([path, entry]) => `${entry.name}@${entry.version} at ${path}`)
      .sort();
    const unexpected = [...installed]
      .filter(([path]) => !pinned.has(path))
      .map(([path, record]) => `${record.pair} at ${path}`)
      .sort();
    const mismatched = [...pinned]
      .filter(([path, entry]) => installed.has(path) && installed.get(path).pair !== `${entry.name}@${entry.version}`)
      .map(([path, entry]) => `${path}: pinned ${entry.name}@${entry.version}, installed ${installed.get(path).pair}`)
      .sort();
    if (missing.length > 0 || unexpected.length > 0 || mismatched.length > 0) {
      const details = [];
      if (missing.length > 0) details.push(`missing ${missing.join(', ')}`);
      if (unexpected.length > 0) details.push(`unexpected ${unexpected.join(', ')}`);
      if (mismatched.length > 0) details.push(`pinned at a different version ${mismatched.join(', ')}`);
      fail(details.join('; '));
    }
  });

  run('npm-license-files', () => {
    if (!closureByPath || !installedPackages) fail('the npm closure inventory could not be read');
    const mismatchedLicences = [];
    const missingFiles = [];
    for (const [path, record] of installedPackages) {
      const entry = closureByPath.get(path);
      if (entry === undefined) continue;
      if (record.license !== entry.license) {
        mismatchedLicences.push(`${path}: inventory ${entry.license ?? 'none'}, manifest ${record.license ?? 'none'}`);
      }
      if (!hasLicenseOrNoticeFile(record.directory)) {
        missingFiles.push(`${record.pair} at ${path}`);
      }
    }
    const details = [];
    if (mismatchedLicences.length > 0) {
      details.push(`installed manifest states a different licence ${mismatchedLicences.sort().join(', ')}`);
    }
    if (missingFiles.length > 0) details.push(`no non-empty licence or notice file ${missingFiles.sort().join(', ')}`);
    if (details.length > 0) fail(details.join('; '));
  });

  run('os-package-licensing', () => {
    if (!components) fail('the image component inventory could not be read');
    const statusPath = join(root, 'var/lib/dpkg/status');
    if (!existsSync(statusPath)) fail(`${statusPath} is missing`);
    const installed = parseInstalledPackages(readFileSync(statusPath, 'utf8'));
    for (const osPackage of components.osPackages ?? []) {
      const installedVersion = installed.get(osPackage.name);
      if (installedVersion === undefined) fail(`${osPackage.name} is not installed`);
      // Notices and source references must stay tied to the binaries that ship: an apt refresh
      // that changes a recorded version must fail here until the inventory and notices follow.
      if (installedVersion !== osPackage.debianVersion) {
        fail(
          `${osPackage.name} is installed at version ${installedVersion}, but the inventory records ${osPackage.debianVersion}`,
        );
      }
      const copyrightPath = join(root, 'usr/share/doc', osPackage.name, 'copyright');
      if (!existsSync(copyrightPath)) fail(`${copyrightPath} is missing`);
      const copyrightText = readFileSync(copyrightPath, 'utf8');
      for (const marker of osPackage.copyrightMarkers ?? []) {
        if (!copyrightText.includes(marker)) {
          fail(`${copyrightPath} does not carry the licence marker ${JSON.stringify(marker)}`);
        }
      }
    }
  });

  run('os-package-inventory', () => {
    const inventoryPath = docsPath(join('distribution', 'os-packages.json'));
    const inventory = readJson(inventoryPath);
    const entries = Array.isArray(inventory?.packages) ? inventory.packages : [];
    if (entries.length === 0) fail(`${inventoryPath} records no packages`);
    const recorded = new Map();
    for (const entry of entries) {
      if (typeof entry?.name !== 'string' || typeof entry?.version !== 'string' || typeof entry?.copyright !== 'string') {
        fail(`${inventoryPath} records a malformed package entry`);
      }
      if (recorded.has(entry.name)) fail(`${inventoryPath} records ${entry.name} twice`);
      recorded.set(entry.name, entry);
    }
    const statusPath = join(root, 'var/lib/dpkg/status');
    if (!existsSync(statusPath)) fail(`${statusPath} is missing`);
    const installed = parseInstalledPackages(readFileSync(statusPath, 'utf8'));
    const missing = [];
    const mismatched = [];
    const missingNotices = [];
    for (const [name, entry] of recorded) {
      const installedVersion = installed.get(name);
      if (installedVersion === undefined) {
        missing.push(`${name}@${entry.version}`);
        continue;
      }
      if (installedVersion !== entry.version) {
        mismatched.push(`${name}: recorded ${entry.version}, installed ${installedVersion}`);
      }
      const noticePath = join(root, entry.copyright);
      if (!existsSync(noticePath)) missingNotices.push(entry.copyright);
    }
    const unexpected = [...installed.entries()]
      .filter(([name]) => !recorded.has(name))
      .map(([name, version]) => `${name}@${version}`)
      .sort();
    const details = [];
    if (missing.length > 0) details.push(`missing ${missing.join(', ')}`);
    if (unexpected.length > 0) details.push(`unexpected ${unexpected.join(', ')}`);
    if (mismatched.length > 0) details.push(`installed at a different version ${mismatched.join(', ')}`);
    if (missingNotices.length > 0) details.push(`missing copyright file ${missingNotices.join(', ')}`);
    if (details.length > 0) fail(details.join('; '));
  });

  run('browser-install-paths', () => {
    if (!components) fail('the image component inventory could not be read');
    for (const browser of components.browsers ?? []) {
      if (!existsSync(join(root, browser.installPath))) fail(`${browser.installPath} is missing`);
      for (const notice of browser.bundledNotices ?? []) {
        const noticePath = join(root, browser.installPath, notice);
        if (!existsSync(noticePath)) fail(`${noticePath} is missing`);
      }
      // A source reference is only honest about the binary that reports it, so a recorded
      // evidence marker must be present in the shipped file itself.
      assertVersionEvidence(root, browser.installPath, browser.id, browser.versionEvidence);
    }
  });

  // The base image inherits the Node.js runtime and the npm CLI; they are not Debian packages,
  // so their records live here and a base-image bump must fail until the records follow.
  run('runtime-components', () => {
    if (!components) fail('the image component inventory could not be read');
    const runtime = components.runtime;
    if (!Array.isArray(runtime) || runtime.length === 0) {
      fail('the image component inventory records no base-image runtime components');
    }
    for (const entry of runtime) {
      if (typeof entry?.id !== 'string' || entry.id === '') fail('the inventory records a runtime entry without an id');
      if (typeof entry.installPath !== 'string' || entry.installPath === '') fail(`${entry.id} records no install path`);
      if (typeof entry.noticeFile !== 'string' || entry.noticeFile === '') fail(`${entry.id} records no notice file`);
      if (!existsSync(join(root, entry.installPath))) fail(`${entry.id} is not installed at ${entry.installPath}`);
      if (!existsSync(join(root, entry.noticeFile))) fail(`${entry.id} notice file ${entry.noticeFile} is missing`);
      assertVersionEvidence(root, '', entry.id, entry.versionEvidence);
    }
  });

  run('excluded-components', () => {
    if (!components) fail('the image component inventory could not be read');
    for (const excluded of components.excludedComponents ?? []) {
      const pattern = excluded.installPathPattern;
      if (typeof pattern !== 'string' || !pattern.startsWith('/')) {
        fail(`${excluded.id} has no absolute install path pattern`);
      }
      const segments = pattern.split('/').slice(1);
      const lastSegment = segments.pop();
      if (!lastSegment || !lastSegment.includes('*')) {
        fail(`${excluded.id} has an install path pattern without a wildcard last segment`);
      }
      const directory = `/${segments.join('/')}`;
      const matches = globMatcher(lastSegment);
      let entries;
      try {
        entries = readdirSync(join(root, directory));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!matches.test(entry)) continue;
        fail(`the image ships ${join(directory, entry)}, but the inventory excludes ${excluded.id}`);
      }
    }
  });

  run('third-party-notices-content', () => {
    if (!closure || !components) fail('the distribution inventories could not be read');
    const notices = readText(docsPath('THIRD-PARTY-NOTICES.md'));
    const headings = new Set(notices.split('\n').filter((line) => line.startsWith('### ')));
    for (const entry of closure.packages ?? []) {
      const heading = `### npm:${entry.name}@${entry.version}`;
      if (!headings.has(heading)) fail(`the notices file has no ${heading} section`);
    }
    for (const osPackage of components.osPackages ?? []) {
      if (!headings.has(`### ${osPackage.name}`)) fail(`the notices file has no ### ${osPackage.name} section`);
    }
    for (const browser of components.browsers ?? []) {
      if (!headings.has(`### ${browser.id}`)) fail(`the notices file has no ### ${browser.id} section`);
      for (const fileName of browser.licenseTextFiles ?? []) {
        if (!notices.includes(licenseTextFor(root, fileName))) {
          fail(`the notices file does not carry the verbatim text of ${fileName}`);
        }
      }
    }
    for (const runtime of components.runtime ?? []) {
      if (!headings.has(`### ${runtime.id}`)) fail(`the notices file has no ### ${runtime.id} section`);
    }
    for (const excluded of components.excludedComponents ?? []) {
      if (!headings.has(`### ${excluded.id}`)) fail(`the notices file has no ### ${excluded.id} section`);
    }
  });

  run('source-offer-metadata', () => {
    const revision = process.env.SOURCE_REVISION ?? '';
    if (!SOURCE_REVISION_PATTERN.test(revision)) {
      fail('SOURCE_REVISION must be 40 lowercase hexadecimal characters');
    }
    const repository = process.env.SOURCE_REPOSITORY_URL ?? '';
    if (!SOURCE_REPOSITORY_URL_PATTERN.test(repository.trim())) {
      fail('SOURCE_REPOSITORY_URL must be an https://github.com/<owner>/<repo> URL so the source offer resolves');
    }
  });

  if (failures.length > 0) {
    console.error(`image distribution verification failed: ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log('image distribution verification passed');
}

main();
