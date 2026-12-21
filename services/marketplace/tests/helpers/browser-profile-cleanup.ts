import { rmSync } from 'node:fs';
import { terminateOwnedBrowserProcesses } from '../../src/browser-process-terminator.js';

/** A browser profile tree, with the profile directory a browser process owns. */
export interface BrowserProfileTree {
  /** The directory removed once the browser process that owned the profile has exited. */
  root: string;
  /** The directory the browser process owns as its `--user-data-dir`, when a browser ran with it. */
  profileDir?: string;
}

const REMOVAL_MAX_RETRIES = 5;
const REMOVAL_RETRY_DELAY_MS = 50;
const NOT_EMPTY_ERROR_CODES = new Set(['ENOTEMPTY', 'EEXIST']);

export interface ProfileTreeRemovalOptions {
  /** One removal pass; replaceable so a test can force a first-attempt `ENOTEMPTY`. */
  removeOnce?: (root: string) => void;
  /** Delay between retry passes. */
  retryDelayMs?: number;
}

/**
 * Remove a browser profile tree, tolerating a profile directory that a browser process on its
 * way out still writes to.
 *
 * A pass that finds the tree non-empty is retried with a fixed delay, so the last write of a
 * dying browser is absorbed. A directory that stays non-empty after the whole budget is reported
 * instead of failing the test file: a cleanup race must never fail a test run.
 */
export function removeBrowserProfileTree(root: string, options: ProfileTreeRemovalOptions = {}): void {
  const removeOnce = options.removeOnce ?? defaultRemoveOnce;
  const retryDelayMs = options.retryDelayMs ?? REMOVAL_RETRY_DELAY_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt <= REMOVAL_MAX_RETRIES; attempt += 1) {
    try {
      removeOnce(root);
      return;
    } catch (error) {
      if (!isNotEmptyError(error)) throw error;
      lastError = error;
      if (attempt < REMOVAL_MAX_RETRIES) sleepSync(retryDelayMs);
    }
  }
  process.stderr.write(`[marketplace-tests] Left a browser profile tree behind: ${root} (${errorCode(lastError)})\n`);
}

function defaultRemoveOnce(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

// Atomics.wait treats a timeout of 0 as "no timeout", so a zero delay must skip the wait.
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Stop the browser processes that own the tracked profiles and remove the profile trees.
 *
 * The removal runs after the owned processes have exited: a browser that was terminated while
 * it was still writing to its profile recreates files in that directory while it dies, and a
 * removal that starts too early only fails later. Ownership is proven by the process itself, so
 * only a process whose own command line declares the profile is signalled. The sweep is
 * Linux-only because that proof reads `/proc`; elsewhere the removal budget is the protection.
 */
export async function cleanupBrowserProfiles(trees: BrowserProfileTree[]): Promise<void> {
  for (const tree of trees) {
    if (tree.profileDir) await terminateOwnedBrowserProcesses(tree.profileDir);
    removeBrowserProfileTree(tree.root);
  }
}

function isNotEmptyError(error: unknown): boolean {
  return NOT_EMPTY_ERROR_CODES.has(errorCode(error));
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
}
