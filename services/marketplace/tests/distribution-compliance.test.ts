import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(testDir, '..');
const repositoryDir = join(serviceDir, '..', '..');
const scriptsDir = join(serviceDir, 'scripts');
const distributionDir = join(serviceDir, 'distribution');

const closurePath = join(distributionDir, 'npm-closure.json');
const componentsPath = join(distributionDir, 'image-components.json');
const licenseTextsDir = join(distributionDir, 'license-texts');
const noticesPath = join(serviceDir, 'THIRD-PARTY-NOTICES.md');
const lockfilePath = join(repositoryDir, 'package-lock.json');

interface ClosurePackage {
  name: string;
  version: string;
  license: string | null;
  paths?: string[];
}

interface Closure {
  lockfileVersion: number;
  generatedFrom: string;
  packages: ClosurePackage[];
}

interface OsPackage {
  name: string;
  debianVersion: string;
  license: string;
  copyrightFile: string;
  copyrightMarkers: string[];
  redistributionObligation: string;
}

interface Browser {
  id: string;
  playwrightRevision: number;
  browserVersion: string | null;
  title: string;
  license: string;
  installPath: string;
  sourceUrl: string;
  sourceRef?: string;
  bundledNotices: string[];
  licenseTextFiles: string[];
  versionEvidence?: { file: string; contains: string[] };
  redistributionObligation: string;
}

interface Components {
  baseImage: { reference: string; baseOs: string; notices: string };
  osPackages: OsPackage[];
  browsers: Browser[];
}

function readClosure(): Closure {
  return JSON.parse(readFileSync(closurePath, 'utf8')) as Closure;
}

function readComponents(): Components {
  return JSON.parse(readFileSync(componentsPath, 'utf8')) as Components;
}

function runScript(script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [join(scriptsDir, script), ...args], {
    cwd: repositoryDir,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function packageNameFromPath(lockPath: string): string | null {
  const marker = 'node_modules/';
  const index = lockPath.lastIndexOf(marker);
  if (index === -1) return null;
  const segments = lockPath.slice(index + marker.length).split('/');
  const first = segments[0];
  if (first === undefined) return null;
  if (!first.startsWith('@')) return first;
  const second = segments[1];
  return second === undefined ? first : `${first}/${second}`;
}

function lockfileProductionPackages(): ClosurePackage[] {
  const lock = JSON.parse(readFileSync(lockfilePath, 'utf8')) as {
    packages: Record<string, { name?: string; version?: string; license?: string; dev?: boolean; link?: boolean }>;
  };
  const packages: ClosurePackage[] = [];
  for (const [lockPath, entry] of Object.entries(lock.packages)) {
    if (lockPath === '' || lockPath === 'services/marketplace') continue;
    if (entry.link === true || entry.dev === true) continue;
    if (entry.name === 'marketplace-mcp') continue;
    if (typeof entry.version !== 'string') continue;
    const name = entry.name ?? packageNameFromPath(lockPath);
    if (typeof name !== 'string') continue;
    packages.push({ name, version: entry.version, license: entry.license ?? null });
  }
  return packages;
}

function writeManifest(directory: string, entry: ClosurePackage): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), `${JSON.stringify({ name: entry.name, version: entry.version }, null, 2)}\n`);
}

function buildSyntheticImage(root: string): void {
  const closure = readClosure();
  const components = readComponents();
  const docs = join(root, 'usr/share/doc/musebridge');
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, 'LICENSE'), 'Musebridge synthetic image licence text.\n');
  writeFileSync(join(docs, 'NOTICE'), 'Musebridge synthetic image notice.\n');
  cpSync(noticesPath, join(docs, 'THIRD-PARTY-NOTICES.md'));
  mkdirSync(join(docs, 'distribution'), { recursive: true });
  cpSync(closurePath, join(docs, 'distribution', 'npm-closure.json'));
  cpSync(componentsPath, join(docs, 'distribution', 'image-components.json'));
  cpSync(licenseTextsDir, join(docs, 'distribution', 'license-texts'), { recursive: true });

  // The verifier compares installs path by path, so the synthetic tree mirrors the exact
  // lockfile paths the inventory records, including nested duplicate copies.
  for (const entry of closure.packages) {
    for (const lockPath of entry.paths ?? []) {
      writeManifest(join(root, 'app', lockPath), entry);
    }
  }

  const statusPath = join(root, 'var/lib/dpkg/status');
  mkdirSync(dirname(statusPath), { recursive: true });
  const stanzas = components.osPackages.map(
    (osPackage) =>
      `Package: ${osPackage.name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${osPackage.debianVersion}\nDescription: ${osPackage.name}\n`,
  );
  writeFileSync(statusPath, `${stanzas.join('\n')}\n`);

  for (const osPackage of components.osPackages) {
    const copyrightDir = join(root, 'usr/share/doc', osPackage.name);
    mkdirSync(copyrightDir, { recursive: true });
    writeFileSync(join(copyrightDir, 'copyright'), `${osPackage.license}\n${osPackage.copyrightMarkers.join('\n')}\n`);
  }

  for (const browser of components.browsers) {
    mkdirSync(join(root, browser.installPath), { recursive: true });
    for (const notice of browser.bundledNotices) {
      const noticePath = join(root, browser.installPath, notice);
      mkdirSync(dirname(noticePath), { recursive: true });
      writeFileSync(noticePath, `Synthetic ${browser.id} notice ${notice}.\n`);
    }
    if (browser.versionEvidence) {
      writeFileSync(join(root, browser.installPath, browser.versionEvidence.file), `${browser.versionEvidence.contains.join(' ')}\n`);
    }
  }
}

function verifyImage(root: string, env: NodeJS.ProcessEnv = {}) {
  return runScript('verify-image-distribution.mjs', ['--root', root], {
    SOURCE_REVISION: 'a'.repeat(40),
    SOURCE_VERSION: '0.1.0',
    SOURCE_REPOSITORY_URL: 'https://github.com/misospace/musebridge',
    ...env
  });
}

function findDuplicatedPackage() {
  const closure = readClosure();
  const entry = closure.packages.find((candidate) => (candidate.paths?.length ?? 0) > 1);
  if (entry === undefined) throw new Error('the closure carries no duplicated package to test with');
  return entry;
}

describe('npm production closure inventory', () => {
  it('reports the committed closure as up to date', () => {
    const result = runScript('generate-npm-closure.mjs', ['--check']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('up to date');
  });

  it('lists exactly the production packages the lockfile pins', () => {
    const closure = readClosure();
    const expected = lockfileProductionPackages();

    expect(closure.lockfileVersion).toBe(3);
    expect(closure.generatedFrom).toBe('package-lock.json');
    expect(closure.packages.map((entry) => `${entry.name}@${entry.version}`).sort()).toEqual(
      [...new Set(expected.map((entry) => `${entry.name}@${entry.version}`))].sort(),
    );
  });

  it('lists each shipped package once with the paths it is installed at', () => {
    const closure = readClosure();
    const pairs = closure.packages.map((entry) => `${entry.name}@${entry.version}`);

    expect(new Set(pairs).size).toBe(pairs.length);
    for (const entry of closure.packages) {
      expect(entry.paths?.length ?? 0, `${entry.name}@${entry.version}`).toBeGreaterThan(0);
    }
  });

  it('sorts the closure by name and version', () => {
    const closure = readClosure();
    let previous: ClosurePackage | undefined;

    for (const entry of closure.packages) {
      if (previous) {
        const ordered =
          previous.name < entry.name || (previous.name === entry.name && previous.version <= entry.version);
        expect(ordered, `${previous.name}@${previous.version} before ${entry.name}@${entry.version}`).toBe(true);
      }
      previous = entry;
    }
  });

  it('excludes this repository own workspace package', () => {
    const closure = readClosure();

    expect(closure.packages.some((entry) => entry.name === 'marketplace-mcp')).toBe(false);
  });

  it('states a licence for every package', () => {
    const closure = readClosure();

    for (const entry of closure.packages) {
      expect(typeof entry.license, `${entry.name}@${entry.version}`).toBe('string');
      expect(entry.license).not.toBe('');
    }
  });

  it('states one licence per distinct package and version', () => {
    const closure = readClosure();
    const licencesByPair = new Map<string, Set<string | null>>();

    for (const entry of closure.packages) {
      const key = `${entry.name}@${entry.version}`;
      const licences = licencesByPair.get(key) ?? new Set<string | null>();
      licences.add(entry.license);
      licencesByPair.set(key, licences);
    }

    for (const [key, licences] of licencesByPair) {
      expect([...licences], key).toHaveLength(1);
    }
  });
});

describe('third-party notices document', () => {
  it('reports the committed notices as up to date', () => {
    const result = runScript('generate-third-party-notices.mjs', ['--check']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('up to date');
  });

  it('has a section for every pinned package and component', () => {
    const closure = readClosure();
    const components = readComponents();
    const notices = readFileSync(noticesPath, 'utf8');
    const headings = new Set(notices.split('\n').filter((line) => line.startsWith('### ')));

    for (const entry of closure.packages) {
      expect(headings.has(`### npm:${entry.name}@${entry.version}`), `${entry.name}@${entry.version}`).toBe(true);
    }
    for (const osPackage of components.osPackages) {
      expect(headings.has(`### ${osPackage.name}`)).toBe(true);
    }
    for (const browser of components.browsers) {
      expect(headings.has(`### ${browser.id}`)).toBe(true);
    }
  });

  it('carries the verbatim Chromium licence text', () => {
    const notices = readFileSync(noticesPath, 'utf8');

    expect(notices).toContain(readFileSync(join(licenseTextsDir, 'chromium.txt'), 'utf8'));
  });
});

describe('image distribution verifier', () => {
  it('passes against a synthetic image that carries the pinned inventories', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const result = verifyImage(root);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('PASS npm-production-closure');
      expect(result.stdout).toContain('PASS os-package-licensing');
      expect(result.stdout).toContain('PASS third-party-notices-content');
      expect(result.stdout).toContain('PASS source-offer-metadata');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image does not ship the third-party notices', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      rmSync(join(root, 'usr/share/doc/musebridge/THIRD-PARTY-NOTICES.md'));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL third-party-notices-file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image drops a pinned npm package', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      rmSync(join(root, 'app/node_modules/accepts'), { recursive: true, force: true });
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-production-closure');
      expect(result.stderr).toContain('accepts@2.0.0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image drops one nested copy of a duplicated package', () => {
    const entry = findDuplicatedPackage();
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const droppedPath = entry.paths![0]!;
      rmSync(join(root, 'app', droppedPath), { recursive: true, force: true });
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-production-closure');
      expect(result.stderr).toContain(`${entry.name}@${entry.version} at ${droppedPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when an installed package differs from the version pinned at its path', () => {
    const entry = findDuplicatedPackage();
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeManifest(join(root, 'app', entry.paths![0]!), { ...entry, version: '9.9.9' });
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-production-closure');
      expect(result.stderr).toContain(`${entry.paths![0]}: pinned ${entry.name}@${entry.version}, installed ${entry.name}@9.9.9`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when an installed Debian package drifted from the recorded version', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const statusPath = join(root, 'var/lib/dpkg/status');
      const drifted = readFileSync(statusPath, 'utf8').replace(/Version: ([^\n]+)\n/, 'Version: 0.0.0-drifted\n');
      writeFileSync(statusPath, drifted);
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-licensing');
      expect(result.stderr).toContain('0.0.0-drifted');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the shipped browser binary stops reporting the recorded version evidence', () => {
    const components = readComponents();
    const browser = components.browsers.find((candidate) => candidate.versionEvidence !== undefined);
    if (browser?.versionEvidence === undefined) throw new Error('the inventory carries no version evidence to test with');
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeFileSync(join(root, browser.installPath, browser.versionEvidence.file), 'a build that reports nothing\n');
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL browser-install-paths');
      expect(result.stderr).toContain(browser.versionEvidence.contains[0]!);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports the full installed OS inventory', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const result = verifyImage(root);

      expect(result.status).toBe(0);
      const components = readComponents();
      for (const osPackage of components.osPackages) {
        expect(result.stdout).toContain(`${osPackage.name}@${osPackage.debianVersion}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image omits the source-offer metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const result = verifyImage(root, { SOURCE_REVISION: 'not-a-revision' });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL source-offer-metadata');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image carries no resolvable source repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const result = verifyImage(root, { SOURCE_REPOSITORY_URL: '' });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL source-offer-metadata');
      expect(result.stderr).toContain('SOURCE_REPOSITORY_URL');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
