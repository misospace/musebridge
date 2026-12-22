import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const testDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(testDir, '..');
const repositoryDir = join(serviceDir, '..', '..');
const scriptsDir = join(serviceDir, 'scripts');
const distributionDir = join(serviceDir, 'distribution');

const closurePath = join(distributionDir, 'npm-closure.json');
const componentsPath = join(distributionDir, 'image-components.json');
const osPackageInventoryPath = join(distributionDir, 'os-packages.json');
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

interface ExcludedComponent {
  id: string;
  title: string;
  license: string;
  installPathPattern: string;
  reason: string;
}

interface RuntimeComponent {
  id: string;
  title: string;
  version: string;
  license: string;
  installPath: string;
  sourceUrl: string;
  noticeFile: string;
  versionEvidence?: { file: string; contains: string[] };
  redistributionObligation: string;
}

interface Components {
  baseImage: { reference: string; baseOs: string; notices: string };
  runtime: RuntimeComponent[];
  osPackages: OsPackage[];
  browsers: Browser[];
  excludedComponents: ExcludedComponent[];
}

interface OsPackageInventoryEntry {
  name: string;
  version: string;
  copyright: string;
}

interface OsPackageInventory {
  packages: OsPackageInventoryEntry[];
}

interface SyntheticOsPackage {
  name: string;
  version: string;
}

const syntheticOsPackage: SyntheticOsPackage = { name: 'synthetic-library', version: '1.2.3-1' };

function readClosure(): Closure {
  return JSON.parse(readFileSync(closurePath, 'utf8')) as Closure;
}

function readComponents(): Components {
  return JSON.parse(readFileSync(componentsPath, 'utf8')) as Components;
}

function readOsPackageInventory(): OsPackageInventory {
  return JSON.parse(readFileSync(osPackageInventoryPath, 'utf8')) as OsPackageInventory;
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
  writeFileSync(
    join(directory, 'package.json'),
    `${JSON.stringify({ name: entry.name, version: entry.version, license: entry.license }, null, 2)}\n`,
  );
  writeFileSync(join(directory, 'LICENSE'), `Synthetic licence text for ${entry.name}@${entry.version}.\n`);
}

function syntheticOsPackages(): SyntheticOsPackage[] {
  const components = readComponents();
  return [
    ...components.osPackages.map((osPackage) => ({ name: osPackage.name, version: osPackage.debianVersion })),
    syntheticOsPackage,
  ];
}

function writeSyntheticStatus(root: string, packages: SyntheticOsPackage[]): void {
  const statusPath = join(root, 'var/lib/dpkg/status');
  mkdirSync(dirname(statusPath), { recursive: true });
  const stanzas = packages.map(
    (osPackage) =>
      `Package: ${osPackage.name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${osPackage.version}\nDescription: ${osPackage.name}\n`,
  );
  writeFileSync(statusPath, `${stanzas.join('\n')}\n`);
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

  // The verifier reads the Debian inventory from the image, so the synthetic tree ships one.
  const inventory = syntheticOsPackages().map((osPackage) => ({
    name: osPackage.name,
    version: osPackage.version,
    copyright: `/usr/share/doc/${osPackage.name}/copyright`,
  }));
  writeFileSync(join(docs, 'distribution', 'os-packages.json'), `${JSON.stringify({ packages: inventory }, null, 2)}\n`);

  // The verifier compares installs path by path, so the synthetic tree mirrors the exact
  // lockfile paths the inventory records, including nested duplicate copies.
  for (const entry of closure.packages) {
    for (const lockPath of entry.paths ?? []) {
      writeManifest(join(root, 'app', lockPath), entry);
    }
  }

  writeSyntheticStatus(root, syntheticOsPackages());

  for (const osPackage of components.osPackages) {
    const copyrightDir = join(root, 'usr/share/doc', osPackage.name);
    mkdirSync(copyrightDir, { recursive: true });
    writeFileSync(join(copyrightDir, 'copyright'), `${osPackage.license}\n${osPackage.copyrightMarkers.join('\n')}\n`);
  }
  const syntheticCopyrightDir = join(root, 'usr/share/doc', syntheticOsPackage.name);
  mkdirSync(syntheticCopyrightDir, { recursive: true });
  writeFileSync(join(syntheticCopyrightDir, 'copyright'), 'Synthetic package copyright notice.\n');

  for (const browser of components.browsers) {
    mkdirSync(join(root, browser.installPath), { recursive: true });
    for (const notice of browser.bundledNotices) {
      const noticePath = join(root, browser.installPath, notice);
      mkdirSync(dirname(noticePath), { recursive: true });
      writeFileSync(noticePath, `Synthetic ${browser.id} notice ${notice}.\n`);
    }
    if (browser.versionEvidence) {
      const evidencePath = join(root, browser.installPath, browser.versionEvidence.file);
      mkdirSync(dirname(evidencePath), { recursive: true });
      writeFileSync(evidencePath, `${browser.versionEvidence.contains.join(' ')}\n`);
    }
  }

  for (const runtime of components.runtime) {
    if (runtime.versionEvidence) {
      const evidencePath = join(root, runtime.versionEvidence.file);
      mkdirSync(dirname(evidencePath), { recursive: true });
      writeFileSync(evidencePath, `${runtime.versionEvidence.contains.join('\n')}\n`);
    }
    const noticePath = join(root, runtime.noticeFile);
    mkdirSync(dirname(noticePath), { recursive: true });
    writeFileSync(noticePath, `Synthetic ${runtime.title} licence.\n`);
    const installPath = join(root, runtime.installPath);
    if (!existsSync(installPath)) {
      mkdirSync(dirname(installPath), { recursive: true });
      writeFileSync(installPath, `Synthetic ${runtime.title} install.\n`);
    }
  }
}

function verifyImage(root: string, env: NodeJS.ProcessEnv = {}) {
  return runScript('verify-image-distribution.mjs', ['--root', root], {
    SOURCE_REVISION: 'a'.repeat(40),
    SOURCE_REPOSITORY_URL: 'https://github.com/misospace/musebridge',
    ...env
  });
}

interface SourceArchiveModule {
  sourceArchiveTarget: (env: NodeJS.ProcessEnv) => { repository: string; revision: string };
  revisionArchiveUrl: (repository: string, revision: string) => string;
  assertRevisionArchiveIsPublic: (url: string, options?: { fetchImpl?: typeof fetch; timeoutMs?: number }) => Promise<void>;
}

interface ArchiveServer {
  url: string;
  close: () => Promise<void>;
}

const sourceArchiveModuleUrl = pathToFileURL(join(scriptsDir, 'source-archive.mjs')).href;

async function loadSourceArchive(): Promise<SourceArchiveModule> {
  return (await import(sourceArchiveModuleUrl)) as SourceArchiveModule;
}

// The archive check is exercised against a loopback server, so the test never reaches the public
// internet and never depends on a repository that happens to be reachable.
async function startArchiveServer(respond: (response: ServerResponse) => void): Promise<ArchiveServer> {
  const server = createServer((_request, response) => respond(response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the archive server did not bind a port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

function findDuplicatedPackage() {
  const closure = readClosure();
  const entry = closure.packages.find((candidate) => (candidate.paths?.length ?? 0) > 1);
  if (entry === undefined) throw new Error('the closure carries no duplicated package to test with');
  return entry;
}

function findExcludedComponent(): ExcludedComponent {
  const excluded = readComponents().excludedComponents[0];
  if (excluded === undefined) throw new Error('the inventory records no excluded component to test with');
  return excluded;
}

// The inventory names the excluded paths as a wildcard, so the test ships one concrete bundle.
function excludedInstallPath(excluded: ExcludedComponent, revision: string): string {
  return excluded.installPathPattern.replace('*', revision);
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
    for (const runtime of components.runtime) {
      expect(headings.has(`### ${runtime.id}`), runtime.id).toBe(true);
    }
  });

  it('carries the verbatim Chromium licence text', () => {
    const notices = readFileSync(noticesPath, 'utf8');

    expect(notices).toContain(readFileSync(join(licenseTextsDir, 'chromium.txt'), 'utf8'));
  });

  it('names every excluded component', () => {
    const components = readComponents();
    const notices = readFileSync(noticesPath, 'utf8');
    const headings = new Set(notices.split('\n').filter((line) => line.startsWith('### ')));

    for (const excluded of components.excludedComponents) {
      expect(headings.has(`### ${excluded.id}`), excluded.id).toBe(true);
    }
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
      expect(result.stdout).toContain('PASS npm-license-files');
      expect(result.stdout).toContain('PASS os-package-licensing');
      expect(result.stdout).toContain('PASS runtime-components');
      expect(result.stdout).toContain('PASS third-party-notices-content');
      expect(result.stdout).toContain('PASS excluded-components');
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

  it('fails when one installed copy of a duplicated package has no licence file', () => {
    const entry = findDuplicatedPackage();
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const installedPath = entry.paths![0]!;
      rmSync(join(root, 'app', installedPath, 'LICENSE'));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-license-files');
      expect(result.stderr).toContain(`${entry.name}@${entry.version} at ${installedPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a scoped installed package has no licence file', () => {
    const entry = readClosure().packages.find((candidate) => candidate.name.startsWith('@'));
    if (entry === undefined) throw new Error('the closure carries no scoped package to test with');
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const installedPath = entry.paths![0]!;
      rmSync(join(root, 'app', installedPath, 'LICENSE'));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-license-files');
      expect(result.stderr).toContain(`${entry.name}@${entry.version} at ${installedPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when an installed package licence file is empty', () => {
    const entry = findDuplicatedPackage();
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const installedPath = entry.paths![0]!;
      writeFileSync(join(root, 'app', installedPath, 'LICENSE'), '');
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-license-files');
      expect(result.stderr).toContain(`${entry.name}@${entry.version} at ${installedPath}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the installed manifest states a different licence', () => {
    const entry = readClosure().packages.find((candidate) => candidate.name === 'accepts');
    if (entry === undefined) throw new Error('the closure carries no accepts package to test with');
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeFileSync(
        join(root, 'app', 'node_modules', 'accepts', 'package.json'),
        `${JSON.stringify({ name: entry.name, version: entry.version, license: 'Apache-2.0' }, null, 2)}\n`,
      );
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL npm-license-files');
      expect(result.stderr).toContain(`node_modules/accepts: inventory ${entry.license}, manifest Apache-2.0`);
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

  it('fails when the image drops a base-image runtime notice file', () => {
    const components = readComponents();
    const runtime = components.runtime[0];
    if (runtime === undefined) throw new Error('the inventory records no runtime component to test with');
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      rmSync(join(root, runtime.noticeFile));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL runtime-components');
      expect(result.stderr).toContain(runtime.noticeFile);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a recorded runtime version does not match the evidence the image ships', () => {
    const components = readComponents();
    const withEvidence = components.runtime.filter((candidate) => candidate.versionEvidence !== undefined);
    if (withEvidence.length === 0) throw new Error('the inventory records no runtime version evidence to test with');
    for (const runtime of withEvidence) {
      const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
      try {
        buildSyntheticImage(root);
        writeFileSync(join(root, runtime.versionEvidence!.file), 'a runtime that reports nothing\n');
        const result = verifyImage(root);

        expect(result.status, runtime.id).not.toBe(0);
        expect(result.stderr, runtime.id).toContain('FAIL runtime-components');
        expect(result.stderr, runtime.id).toContain(JSON.stringify(runtime.versionEvidence!.contains[0]!));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('fails when the image component inventory records no base-image runtime components', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const inventoryPath = join(root, 'usr/share/doc/musebridge/distribution/image-components.json');
      const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Record<string, unknown>;
      delete inventory.runtime;
      writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`);
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL runtime-components');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image ships an excluded component', () => {
    const excluded = findExcludedComponent();
    const installPath = excludedInstallPath(excluded, '1013');
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const bundlePath = join(root, installPath);
      mkdirSync(bundlePath, { recursive: true });
      writeFileSync(join(bundlePath, 'ffmpeg-linux'), 'synthetic excluded bundle\n');
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL excluded-components');
      expect(result.stderr).toContain(installPath);
      expect(result.stderr).toContain(excluded.id);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('compares the full installed OS inventory instead of reporting it', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      const result = verifyImage(root);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('PASS os-package-inventory');
      expect(result.stdout).not.toContain('REPORT installed-os-inventory');
      expect(result.stdout).not.toContain('REPORT dpkg-copyright-coverage');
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

  it('fails when the image drops an inventoried Debian package', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeSyntheticStatus(
        root,
        syntheticOsPackages().filter((osPackage) => osPackage.name !== syntheticOsPackage.name),
      );
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-inventory');
      expect(result.stderr).toContain(`${syntheticOsPackage.name}@${syntheticOsPackage.version}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image installs a Debian package the inventory does not record', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeSyntheticStatus(root, [...syntheticOsPackages(), { name: 'synthetic-unrecorded', version: '9.9.9-1' }]);
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-inventory');
      expect(result.stderr).toContain('synthetic-unrecorded@9.9.9-1');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when an inventoried Debian package changed version', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      writeSyntheticStatus(
        root,
        syntheticOsPackages().map((osPackage) =>
          osPackage.name === syntheticOsPackage.name ? { ...osPackage, version: '2.0.0-1' } : osPackage,
        ),
      );
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-inventory');
      expect(result.stderr).toContain(`recorded ${syntheticOsPackage.version}, installed 2.0.0-1`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image drops a required copyright notice', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      rmSync(join(root, 'usr/share/doc', syntheticOsPackage.name, 'copyright'));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-inventory');
      expect(result.stderr).toContain(`/usr/share/doc/${syntheticOsPackage.name}/copyright`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the image ships no Debian package inventory', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-distribution-'));
    try {
      buildSyntheticImage(root);
      rmSync(join(root, 'usr/share/doc/musebridge/distribution/os-packages.json'));
      const result = verifyImage(root);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('FAIL os-package-inventory');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const SYNTHETIC_ARCHIVE_FILE = Buffer.from('synthetic source content\n');

function tarHeader(name: string, typeflag: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8');
  header.write('0000000\0', 116, 8, 'utf8');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
  header.write('00000000000\0', 136, 12, 'utf8');
  header.write('        ', 148, 8, 'utf8');
  header.write(typeflag, 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return header;
}

function buildSyntheticTar(): Buffer {
  const padding = Buffer.alloc((512 - (SYNTHETIC_ARCHIVE_FILE.length % 512)) % 512);
  return Buffer.concat([
    tarHeader('synthetic-archive/', '5', 0),
    tarHeader('synthetic-archive/README', '0', SYNTHETIC_ARCHIVE_FILE.length),
    SYNTHETIC_ARCHIVE_FILE,
    padding,
    Buffer.alloc(1024),
  ]);
}

// A minimal but real tar archive — one directory entry, one file entry, and the end-of-archive
// marker — gzipped the way a commit archive arrives, so the check sees a complete extractable
// tarball and not just a gzip prefix.
function buildSyntheticTarGz(): Buffer {
  return gzipSync(buildSyntheticTar());
}

describe('source archive availability', () => {
  it('accepts an archive that answers with a complete gzip tar archive', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'application/x-gzip' });
      response.end(buildSyntheticTarGz());
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).resolves.toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it('rejects an archive whose tar is missing the second zero block of the end-of-archive marker', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const tar = buildSyntheticTar();
    const truncatedTar = tar.subarray(0, tar.length - 512);
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'application/x-gzip' });
      response.end(gzipSync(truncatedTar));
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /did not answer with a tar archive/,
      );
    } finally {
      await server.close();
    }
  });

  it('rejects an archive whose tar carries a zero block that is not part of the end-of-archive marker', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const tar = buildSyntheticTar();
    const loneZeroMarker = Buffer.concat([
      tar.subarray(0, tar.length - 512),
      tarHeader('synthetic-archive/EXTRA', '0', 0),
    ]);
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'application/x-gzip' });
      response.end(gzipSync(loneZeroMarker));
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /did not answer with a tar archive/,
      );
    } finally {
      await server.close();
    }
  });

  it('rejects an archive the repository serves only partially', async () => {
    // A response that stops after the gzip magic proves only that something answered; the
    // check reads the whole stream so a truncated download fails the publication gate.
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'application/x-gzip' });
      response.end(Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /did not answer with a complete gzip archive/,
      );
    } finally {
      await server.close();
    }
  });

  it('rejects a gzip archive that is not a tar archive', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'application/x-gzip' });
      response.end(gzipSync(Buffer.from('not a tar archive')));
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /did not answer with a tar archive/,
      );
    } finally {
      await server.close();
    }
  });

  it('rejects an archive the repository does not serve', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const server = await startArchiveServer((response) => {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /answered with status 404/,
      );
    } finally {
      await server.close();
    }
  });

  it('rejects an archive that is not a gzip archive', async () => {
    const { assertRevisionArchiveIsPublic } = await loadSourceArchive();
    const server = await startArchiveServer((response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html>not an archive</html>');
    });
    try {
      await expect(assertRevisionArchiveIsPublic(`${server.url}/archive/revision.tar.gz`)).rejects.toThrow(
        /did not answer with a gzip archive/,
      );
    } finally {
      await server.close();
    }
  });

  it('names the commit archive of the offered revision', async () => {
    const { revisionArchiveUrl, sourceArchiveTarget } = await loadSourceArchive();

    const target = sourceArchiveTarget({
      SOURCE_REPOSITORY_URL: 'https://github.com/misospace/musebridge',
      SOURCE_REVISION: 'a'.repeat(40),
    });

    expect(target).toEqual({ repository: 'https://github.com/misospace/musebridge', revision: 'a'.repeat(40) });
    expect(revisionArchiveUrl(target.repository, target.revision)).toBe(
      `https://github.com/misospace/musebridge/archive/${'a'.repeat(40)}.tar.gz`,
    );
  });

  it('rejects a source repository URL that is not a GitHub repository', async () => {
    const { sourceArchiveTarget } = await loadSourceArchive();
    const revision = 'a'.repeat(40);

    expect(() => sourceArchiveTarget({ SOURCE_REPOSITORY_URL: '', SOURCE_REVISION: revision })).toThrow(
      /SOURCE_REPOSITORY_URL/,
    );
    expect(() =>
      sourceArchiveTarget({ SOURCE_REPOSITORY_URL: 'https://gitlab.com/misospace/musebridge', SOURCE_REVISION: revision }),
    ).toThrow(/SOURCE_REPOSITORY_URL/);
  });

  it('rejects a source revision that is not a commit hash', async () => {
    const { sourceArchiveTarget } = await loadSourceArchive();
    const repository = 'https://github.com/misospace/musebridge';

    expect(() => sourceArchiveTarget({ SOURCE_REPOSITORY_URL: repository, SOURCE_REVISION: 'not-a-revision' })).toThrow(
      /SOURCE_REVISION/,
    );
    expect(() =>
      sourceArchiveTarget({ SOURCE_REPOSITORY_URL: repository, SOURCE_REVISION: 'A'.repeat(40) }),
    ).toThrow(/SOURCE_REVISION/);
  });

  it('fails the verification script when the source repository URL is empty', () => {
    const result = runScript('verify-source-archive.mjs', [], {
      SOURCE_REPOSITORY_URL: '',
      SOURCE_REVISION: 'a'.repeat(40),
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('FAIL source-archive-availability');
    expect(result.stderr).toContain('SOURCE_REPOSITORY_URL');
  });
});

describe('Debian package inventory', () => {
  it('records every curated Debian package at the curated version', () => {
    const inventory = readOsPackageInventory();
    const components = readComponents();

    for (const osPackage of components.osPackages) {
      const entry = inventory.packages.find((candidate) => candidate.name === osPackage.name);
      expect(entry, osPackage.name).toBeDefined();
      expect(entry?.version, osPackage.name).toBe(osPackage.debianVersion);
    }
  });

  it('records a notice path for every inventoried package', () => {
    const inventory = readOsPackageInventory();

    for (const entry of inventory.packages) {
      expect(entry.copyright, entry.name).toMatch(/^\/usr\/share\/doc\/.+\/copyright$/);
    }
  });

  it('refuses to record a package that ships no copyright notice', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-os-inventory-'));
    try {
      const statusPath = join(root, 'var/lib/dpkg/status');
      mkdirSync(dirname(statusPath), { recursive: true });
      writeFileSync(
        statusPath,
        'Package: synthetic-unnoticed\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1.0\nDescription: synthetic-unnoticed\n',
      );
      const result = runScript('generate-os-package-inventory.mjs', ['--root', root, '--check']);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('synthetic-unnoticed ships no copyright file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
