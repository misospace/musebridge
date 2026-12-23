import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(testDir, '..');
const distributionDir = join(serviceDir, 'distribution');

interface OsPackageInventoryEntry {
  name: string;
  version: string;
  copyright: string;
}

interface RuntimeRecord {
  id: string;
  version: string;
  versionEvidence?: { file: string; contains: string[] };
}

interface CuratedOsPackage {
  name: string;
  debianVersion: string;
  copyrightFile: string;
  copyrightMarkers: string[];
}

interface BrowserRecord {
  id: string;
  installPath: string;
  bundledNotices: string[];
  versionEvidence?: { file: string; contains: string[] };
}

interface Components {
  baseImage: { reference: string };
  runtime: RuntimeRecord[];
  osPackages: CuratedOsPackage[];
  browsers: BrowserRecord[];
}

interface Sandbox {
  dir: string;
  root: string;
  run: (args: string[]) => { status: number; stdout: string; stderr: string };
}

function readOsPackageInventory(): { packages: OsPackageInventoryEntry[] } {
  return JSON.parse(readFileSync(join(distributionDir, 'os-packages.json'), 'utf8')) as { packages: OsPackageInventoryEntry[] };
}

function readComponents(): Components {
  return JSON.parse(readFileSync(join(distributionDir, 'image-components.json'), 'utf8')) as Components;
}

// The image root mirrors every committed record exactly, so a pristine sync finds
// nothing and any change the tests make to the root is the drift under test.
function buildReferenceImage(root: string): void {
  const inventory = readOsPackageInventory();
  const components = readComponents();

  const stanzas = inventory.packages.map(
    (entry) =>
      `Package: ${entry.name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${entry.version}\nDescription: ${entry.name}\n`,
  );
  const dpkgDir = join(root, 'var/lib/dpkg');
  mkdirSync(dpkgDir, { recursive: true });
  writeFileSync(join(dpkgDir, 'status'), `${stanzas.join('\n')}\n`);

  for (const entry of inventory.packages) {
    const copyrightPath = join(root, entry.copyright);
    mkdirSync(dirname(copyrightPath), { recursive: true });
    writeFileSync(copyrightPath, `Copyright notice for ${entry.name}.\n`);
  }
  for (const osPackage of components.osPackages) {
    const copyrightPath = join(root, osPackage.copyrightFile);
    mkdirSync(dirname(copyrightPath), { recursive: true });
    writeFileSync(copyrightPath, `${osPackage.copyrightMarkers.join('\n')}\n`);
  }

  for (const entry of components.runtime) {
    if (entry.versionEvidence === undefined) continue;
    const evidencePath = join(root, entry.versionEvidence.file);
    mkdirSync(dirname(evidencePath), { recursive: true });
    if (entry.id === 'npm') {
      writeFileSync(evidencePath, `{\n  "name": "npm",\n  ${entry.versionEvidence.contains[0]}\n}\n`);
    } else {
      writeFileSync(evidencePath, `${entry.versionEvidence.contains.join('\n')}\n`);
    }
  }

  for (const browser of components.browsers) {
    mkdirSync(join(root, browser.installPath), { recursive: true });
    for (const notice of browser.bundledNotices) {
      const noticePath = join(root, browser.installPath, notice);
      mkdirSync(dirname(noticePath), { recursive: true });
      writeFileSync(noticePath, `Synthetic notice for ${browser.id}.\n`);
    }
    if (browser.versionEvidence !== undefined) {
      const evidencePath = join(root, browser.installPath, browser.versionEvidence.file);
      mkdirSync(dirname(evidencePath), { recursive: true });
      writeFileSync(evidencePath, `${browser.versionEvidence.contains.join(' ')}\n`);
    }
  }
}

function createSandbox(): Sandbox {
  // Node resolves import.meta.url to the realpath while argv keeps the given path,
  // so a symlinked sandbox (macOS /var -> /private/var) would make the script's
  // direct-invocation guard miss and main() would be skipped silently.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'marketplace-inventory-sync-')));
  cpSync(join(serviceDir, 'scripts'), join(dir, 'scripts'), { recursive: true });
  cpSync(distributionDir, join(dir, 'distribution'), { recursive: true });
  cpSync(join(serviceDir, 'Dockerfile'), join(dir, 'Dockerfile'));
  cpSync(join(serviceDir, 'THIRD-PARTY-NOTICES.md'), join(dir, 'THIRD-PARTY-NOTICES.md'));
  const root = join(dir, 'image-fs');
  buildReferenceImage(root);
  const run = (args: string[]) => {
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'sync-image-inventories.mjs'), '--root', root, ...args], {
      encoding: 'utf8',
    });
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  return { dir, root, run };
}

function withSandbox(test: (sandbox: Sandbox) => void): void {
  const sandbox = createSandbox();
  try {
    test(sandbox);
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
}

interface CheckSandbox {
  dir: string;
  runCheck: (args?: string[]) => { status: number; stdout: string; stderr: string };
}

// The base-image check reads only the Dockerfile and the record, never the image filesystem, so this
// sandbox skips the reference-image build the sync tests need and stays well inside the test timeout.
function createCheckSandbox(): CheckSandbox {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'marketplace-base-image-check-')));
  cpSync(join(serviceDir, 'scripts'), join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'distribution'), { recursive: true });
  cpSync(join(distributionDir, 'image-components.json'), join(dir, 'distribution', 'image-components.json'));
  cpSync(join(serviceDir, 'Dockerfile'), join(dir, 'Dockerfile'));
  const runCheck = (args: string[] = []) => {
    const result = spawnSync(process.execPath, [join(dir, 'scripts', 'check-base-image-reference.mjs'), ...args], {
      encoding: 'utf8',
    });
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  return { dir, runCheck };
}

function withCheckSandbox(test: (sandbox: CheckSandbox) => void): void {
  const sandbox = createCheckSandbox();
  try {
    test(sandbox);
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
}

describe('image inventory sync', () => {
  it('reports no drift for an image that matches the committed inventories', () => {
    withSandbox((sandbox) => {
      const result = sandbox.run(['--check']);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('all distribution records match the image');
    });
  });

  it('updates every record the image proves different', () => {
    withSandbox((sandbox) => {
      const inventory = readOsPackageInventory();
      const components = readComponents();
      const libc6 = inventory.packages.find((entry) => entry.name === 'libc6');
      const xvfb = components.osPackages.find((entry) => entry.name === 'xvfb');
      const node = components.runtime.find((entry) => entry.id === 'node');
      expect(libc6).toBeDefined();
      expect(xvfb).toBeDefined();
      expect(node).toBeDefined();

      const statusPath = join(sandbox.root, 'var/lib/dpkg/status');
      const status = readFileSync(statusPath, 'utf8');
      // Anchor each replacement on its own stanza: several packages share a version.
      const bump = (text: string, name: string, version: string) =>
        text.replace(
          `Package: ${name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${version}\n`,
          `Package: ${name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: ${version}+sync-test\n`,
        );
      writeFileSync(statusPath, bump(bump(status, 'libc6', libc6?.version ?? ''), 'xvfb', xvfb?.debianVersion ?? ''));

      const patchMatch = node?.versionEvidence?.contains.find((marker) => marker.includes('NODE_PATCH_VERSION'))?.match(/(\d+)$/);
      expect(patchMatch).not.toBeNull();
      const headerPath = join(sandbox.root, 'usr/local/include/node/node_version.h');
      writeFileSync(
        headerPath,
        readFileSync(headerPath, 'utf8').replace(
          /NODE_PATCH_VERSION (\d+)/,
          `NODE_PATCH_VERSION ${Number(patchMatch?.[1]) + 1}`,
        ),
      );

      const digest = 'a'.repeat(64);
      writeFileSync(
        join(sandbox.dir, 'Dockerfile'),
        readFileSync(join(sandbox.dir, 'Dockerfile'), 'utf8').replace(/sha256:[0-9a-f]{64}/, `sha256:${digest}`),
      );

      const result = sandbox.run([]);
      expect(result.status).toBe(0);

      const updatedInventory = JSON.parse(
        readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8'),
      ) as { packages: OsPackageInventoryEntry[] };
      expect(updatedInventory.packages.find((entry) => entry.name === 'libc6')?.version).toBe(`${libc6?.version}+sync-test`);

      const updated = JSON.parse(readFileSync(join(sandbox.dir, 'distribution', 'image-components.json'), 'utf8')) as Components;
      expect(updated.baseImage.reference).toContain(`sha256:${digest}`);
      const updatedNode = updated.runtime.find((entry) => entry.id === 'node');
      expect(updatedNode?.version).not.toBe(node?.version);
      expect(updatedNode?.versionEvidence?.contains.at(-1)).toContain(`NODE_PATCH_VERSION ${Number(patchMatch?.[1]) + 1}`);
      // The sync must not widen the evidence record beyond its committed {file, contains} shape.
      expect(Object.keys(updatedNode?.versionEvidence ?? {}).sort()).toEqual(['contains', 'file']);
      expect(updated.osPackages.find((entry) => entry.name === 'xvfb')?.debianVersion).toBe(`${xvfb?.debianVersion}+sync-test`);

      const notices = readFileSync(join(sandbox.dir, 'THIRD-PARTY-NOTICES.md'), 'utf8');
      expect(notices).toContain(`sha256:${digest}`);
      expect(notices).toContain(updatedNode?.version ?? '');
    });
  });

  it('records a base-image digest bump even when no version moves', () => {
    withSandbox((sandbox) => {
      const digest = 'b'.repeat(64);
      writeFileSync(
        join(sandbox.dir, 'Dockerfile'),
        readFileSync(join(sandbox.dir, 'Dockerfile'), 'utf8').replace(/sha256:[0-9a-f]{64}/, `sha256:${digest}`),
      );

      const result = sandbox.run([]);
      expect(result.status).toBe(0);

      const before = readComponents();
      const updated = JSON.parse(
        readFileSync(join(sandbox.dir, 'distribution', 'image-components.json'), 'utf8'),
      ) as Components;
      expect(updated.baseImage.reference).toContain(`sha256:${digest}`);
      expect(updated.runtime.map((entry) => entry.version)).toEqual(before.runtime.map((entry) => entry.version));
      expect(readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8')).toBe(
        readFileSync(join(distributionDir, 'os-packages.json'), 'utf8'),
      );
    });
  });

  it('refuses to write when a curated copyright file loses a recorded marker', () => {
    withSandbox((sandbox) => {
      const osPackage = readComponents().osPackages[0];
      if (osPackage === undefined) throw new Error('the inventory curates no Debian package');
      writeFileSync(join(sandbox.root, osPackage.copyrightFile), 'a copyright file with no recorded markers\n');

      const check = sandbox.run(['--check']);
      expect(check.status).toBe(1);
      expect(check.stderr).toContain('manual curation needed');

      const inventoryBefore = readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8');
      const result = sandbox.run([]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('manual curation needed');
      expect(readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8')).toBe(inventoryBefore);
    });
  });

  it('refuses when a browser no longer carries its version evidence', () => {
    withSandbox((sandbox) => {
      const browser = readComponents().browsers[0];
      if (browser === undefined) throw new Error('the inventory records no browser');
      if (browser.versionEvidence === undefined) throw new Error(`browser ${browser.id} records no version evidence`);
      writeFileSync(join(sandbox.root, browser.installPath, browser.versionEvidence.file), 'no markers here\n');

      const result = sandbox.run(['--check']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('manual curation needed');
    });
  });

  it('refuses to write when the package inventory generator fails', () => {
    withSandbox((sandbox) => {
      const statusPath = join(sandbox.root, 'var/lib/dpkg', 'status');
      writeFileSync(
        statusPath,
        `${readFileSync(statusPath, 'utf8')}Package: no-copyright-pkg\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1.0\nDescription: a package with no copyright file\n\n`,
      );

      const componentsBefore = readFileSync(join(sandbox.dir, 'distribution', 'image-components.json'), 'utf8');
      const inventoryBefore = readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8');

      const result = sandbox.run([]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('package inventory generator');
      expect(readFileSync(join(sandbox.dir, 'distribution', 'image-components.json'), 'utf8')).toBe(componentsBefore);
      expect(readFileSync(join(sandbox.dir, 'distribution', 'os-packages.json'), 'utf8')).toBe(inventoryBefore);
    });
  });

  it('refuses a Dockerfile without a single digest-pinned base', () => {
    withSandbox((sandbox) => {
      writeFileSync(join(sandbox.dir, 'Dockerfile'), 'FROM node:26-bookworm-slim AS base\n');

      const result = sandbox.run(['--check']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('digest-pinned');
    });
  });
});

describe('base image reference check', () => {
  it('passes when the record names the Dockerfile base', () => {
    withCheckSandbox((sandbox) => {
      const result = sandbox.runCheck();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('matches the Dockerfile');
    });
  });

  it('fails when the Dockerfile base moves and the record does not follow', () => {
    withCheckSandbox((sandbox) => {
      const dockerfile = readFileSync(join(sandbox.dir, 'Dockerfile'), 'utf8');
      writeFileSync(
        join(sandbox.dir, 'Dockerfile'),
        dockerfile.replace(/sha256:[0-9a-f]{64}/, `sha256:${'a'.repeat(64)}`),
      );
      const result = sandbox.runCheck();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('records the base image');
    });
  });
});
