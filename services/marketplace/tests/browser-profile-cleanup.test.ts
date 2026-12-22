import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupBrowserProfiles, removeBrowserProfileTree } from './helpers/browser-profile-cleanup.js';

/**
 * A stand-in for the browser process that writes into the profile directory it owns: it recreates
 * that directory whenever the removal took it away and writes a file into it again, the way a
 * terminating Chromium keeps writing its last state while it dies. When given an owner-exit marker,
 * it answers SIGTERM by writing that marker as its last action before exiting, so an observer can
 * prove the process was gone before the profile tree was removed.
 */
const WRITER_SCRIPT = `
import { mkdirSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const [profileDir, lifetimeMs] = argv;
const markerArg = argv.find((arg) => arg.startsWith('--owner-exit-marker='));
if (markerArg) {
  const marker = markerArg.slice('--owner-exit-marker='.length);
  process.on('SIGTERM', () => {
    try {
      writeFileSync(marker, 'exited');
    } catch {
      // The observation directory is gone; the removal boundary cannot be ordered, which the test detects.
    }
    process.exit(0);
  });
}
const deadline = Date.now() + Number(lifetimeMs);
let stopping = false;
const write = () => {
  if (stopping) return;
  try {
    mkdirSync(profileDir);
  } catch {
    // The profile directory is still there, so there is nothing to recreate.
  }
  try {
    writeFileSync(profileDir + '/live', 'x');
  } catch {
    // The profile directory is gone for now; the next tick recreates it.
  }
  if (Date.now() >= deadline) {
    stopping = true;
    return;
  }
  setImmediate(write);
};
write();
`;

// The removal pass reads the profile directory before it deletes it, so the writer has to land a
// file inside that window for the race to happen. A thousand files keep the pass open for
// milliseconds, which is long enough for the writer's next tick.
const SEEDED_FILE_COUNT = 1_000;

describe('browser profile cleanup', () => {
  // The terminator proves ownership through /proc, so it only signals on Linux; elsewhere it
  // returns without touching the writer and the ordering below could never hold.
  it.skipIf(process.platform !== 'linux')(
    'stops the browser process that owns the profile before the profile tree is removed',
    async () => {
      const base = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
      const root = join(base, 'root');
      const profileDir = join(root, 'profile');
      mkdirSync(profileDir, { recursive: true });
      seedProfileFiles(profileDir);
      // The marker lives outside the tree so removing the tree cannot erase the ordering evidence.
      const ownerExitMarker = join(base, 'owner-exit');
      const writer = spawnProfileWriter(root, profileDir, {
        ownsProfile: true,
        lifetimeMs: 60_000,
        ownerExitMarker
      });
      try {
        await waitForWriterStart(profileDir);
        let removalSawOwnerExit: boolean | undefined;
        let removalSawOwnerAlive: boolean | undefined;
        await cleanupBrowserProfiles([{ root, profileDir }], {
          removeOnce: (target) => {
            // Sample the owner exactly at the removal boundary. The marker proves the exit handler
            // ran; the /proc liveness read proves the process stopped executing (a zombie can no
            // longer write) before the first removal pass. A removal that started while the owner
            // still ran fails here, not only in final state.
            if (removalSawOwnerExit === undefined) {
              removalSawOwnerExit = existsSync(ownerExitMarker);
              removalSawOwnerAlive = isProfileOwnerAlive(writer.pid);
            }
            rmSync(target, { recursive: true, force: true });
          }
        });
        expect(removalSawOwnerExit).toBe(true);
        expect(removalSawOwnerAlive).toBe(false);
        await waitForExit(writer);
        expect(writer.exitCode !== null || writer.signalCode !== null).toBe(true);
        expect(existsSync(root)).toBe(false);
      } finally {
        writer.kill('SIGKILL');
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  );

  // The writer makes a concurrent write likely but does not establish one; the deterministic
  // retry test below is what proves a non-empty first pass is retried.
  it('removes a profile directory that a browser process still writes to', async () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir);
    seedProfileFiles(profileDir);
    // The writer does not own the profile, so the cleanup cannot stop it: the removal budget is
    // the only thing that keeps the race from failing the test file.
    const writer = spawnProfileWriter(root, profileDir, { ownsProfile: false, lifetimeMs: 200 });
    try {
      await waitForWriterStart(profileDir);
      expect(() => removeBrowserProfileTree(root)).not.toThrow();
      expect(existsSync(root)).toBe(false);
    } finally {
      writer.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('retries the removal when a pass finds the profile directory non-empty again', () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir);
    writeFileSync(join(profileDir, 'live'), 'x');
    let passes = 0;
    try {
      expect(() =>
        removeBrowserProfileTree(root, {
          retryDelayMs: 0,
          removeOnce: (target) => {
            passes += 1;
            if (passes === 1) {
              // The pass takes the tree away and the dying browser writes into it again, so the
              // pass fails exactly the way a real concurrent removal does.
              rmSync(target, { recursive: true, force: true });
              mkdirSync(profileDir, { recursive: true });
              writeFileSync(join(profileDir, 'live'), 'x');
              throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' });
            }
            rmSync(target, { recursive: true, force: true });
          }
        })
      ).not.toThrow();
      expect(passes).toBe(2);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['EBUSY', 'EPERM'])('retries the removal when a pass fails with %s', (code) => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir);
    writeFileSync(join(profileDir, 'live'), 'x');
    let passes = 0;
    try {
      expect(() =>
        removeBrowserProfileTree(root, {
          retryDelayMs: 0,
          removeOnce: (target) => {
            passes += 1;
            if (passes === 1) {
              // Windows holds a profile file open during shutdown, so the first pass fails with
              // EBUSY or EPERM; the retry after the handle closes removes the tree.
              throw Object.assign(new Error('Resource busy or permission denied'), { code });
            }
            rmSync(target, { recursive: true, force: true });
          }
        })
      ).not.toThrow();
      expect(passes).toBe(2);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves the profile tree in place when its owner survives the bounded shutdown', async () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir);
    writeFileSync(join(profileDir, 'live'), 'x');
    try {
      await cleanupBrowserProfiles([{ root, profileDir }], {
        terminate: async () => ({ platformSupported: true, terminatedPids: [], failedPids: [424_242] })
      });
      // A survivor that ignored every signal keeps writing, so the tree is reported, not removed.
      expect(existsSync(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the profile tree once its owner is confirmed gone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'marketplace-profile-cleanup-'));
    const profileDir = join(root, 'profile');
    mkdirSync(profileDir);
    writeFileSync(join(profileDir, 'live'), 'x');
    try {
      await cleanupBrowserProfiles([{ root, profileDir }], {
        terminate: async () => ({ platformSupported: true, terminatedPids: [424_242], failedPids: [] })
      });
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface WriterOptions {
  /** Declare the profile as the process's `--user-data-dir`, the way Chromium does. */
  ownsProfile: boolean;
  /** How long the writer keeps writing before it exits on its own. */
  lifetimeMs: number;
  /** When set, the writer writes this path as its last action when terminated with SIGTERM. */
  ownerExitMarker?: string;
}

function spawnProfileWriter(root: string, profileDir: string, options: WriterOptions): ChildProcess {
  const scriptPath = join(root, 'writer.mjs');
  writeFileSync(scriptPath, WRITER_SCRIPT);
  const args = [scriptPath, profileDir, String(options.lifetimeMs)];
  if (options.ownsProfile) args.push(`--user-data-dir=${profileDir}`);
  if (options.ownerExitMarker) args.push(`--owner-exit-marker=${options.ownerExitMarker}`);
  return spawn(process.execPath, args, { stdio: 'ignore' });
}

function seedProfileFiles(profileDir: string): void {
  for (let index = 0; index < SEEDED_FILE_COUNT; index += 1) {
    writeFileSync(join(profileDir, `seed-${index}`), 'x');
  }
}

/** Zombie-aware liveness read of the writer, mirroring the terminator's own /proc accounting. */
function isProfileOwnerAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    // The state field starts after the last ')' of the parenthesized comm; 'Z' can no longer write.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.charAt(stat.lastIndexOf(')') + 2).trim() !== 'Z';
  } catch {
    return false;
  }
}

async function waitForExit(child: ChildProcess, timeoutMs = 1_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The profile writer did not exit in time')), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Wait until the writer process is running and writing into the profile directory. */
async function waitForWriterStart(profileDir: string, timeoutMs = 5_000): Promise<void> {
  const marker = join(profileDir, 'live');
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(marker)) {
    if (Date.now() >= deadline) throw new Error('The profile writer did not start in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
