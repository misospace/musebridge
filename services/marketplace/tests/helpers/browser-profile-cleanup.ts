import { rmSync } from 'node:fs';
import {
  terminateOwnedBrowserProcesses,
  type OwnedBrowserTerminationResult
} from '../../src/browser-process-terminator.js';

/** A browser profile tree, with the profile directory a browser process owns. */
export interface BrowserProfileTree {
  /** The directory removed once the browser process that owned the profile has exited. */
  root: string;
  /** The directory the browser process owns as its `--user-data-dir`, when a browser ran with it. */
  profileDir?: string;
}

const REMOVAL_MAX_RETRIES = 5;
const REMOVAL_RETRY_DELAY_MS = 50;
// ENOTEMPTY/EEXIST: a dying browser recreated a file after the pass listed the tree.
// EBUSY/EPERM: Windows holds profile files open during shutdown, so rmSync transiently fails.
const RETRYABLE_REMOVAL_ERROR_CODES = new Set(['ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM']);

export interface ProfileTreeRemovalOptions {
  /** One removal pass; replaceable so a test can force a first-attempt `ENOTEMPTY`. */
  removeOnce?: (root: string) => void;
  /** Delay between retry passes. */
  retryDelayMs?: number;
}

/** Stops the processes that own a profile directory, reporting any survivor of the bounded shutdown. */
export type OwnedBrowserTerminator = (profileDir: string) => Promise<OwnedBrowserTerminationResult>;

export interface ProfileCleanupOptions extends ProfileTreeRemovalOptions {
  /** Process terminator; replaceable so a test can drive a survivor of the bounded shutdown. */
  terminate?: OwnedBrowserTerminator;
}

/**
 * Remove a browser profile tree, tolerating a profile directory that a browser process on its
 * way out still writes to.
 *
 * A pass that fails with a transient removal error — the tree non-empty because a dying browser
 * rewrote it, or a file still held open on Windows — is retried with a fixed delay. A tree that
 * still cannot be removed after the whole budget is reported instead of failing the test file:
 * a cleanup race must never fail a test run or abort the remaining sweep.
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
      if (!isRetryableRemovalError(error)) throw error;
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
 *
 * A process that ignored the whole bounded shutdown is reported as a survivor and its tree is
 * left in place: deleting under a live writer only races it and wastes the retry budget, so the
 * survivor is surfaced instead of silently outlasting the sweep.
 */
export async function cleanupBrowserProfiles(
  trees: BrowserProfileTree[],
  options: ProfileCleanupOptions = {}
): Promise<void> {
  const terminate = options.terminate ?? terminateOwnedBrowserProcesses;
  for (const tree of trees) {
    if (tree.profileDir) {
      const { failedPids } = await terminate(tree.profileDir);
      if (failedPids.length > 0) {
        process.stderr.write(
          `[marketplace-tests] Left a browser profile tree behind: ${tree.root} (profile owner still alive)\n`
        );
        continue;
      }
    }
    removeBrowserProfileTree(tree.root, options);
  }
}

function isRetryableRemovalError(error: unknown): boolean {
  return RETRYABLE_REMOVAL_ERROR_CODES.has(errorCode(error));
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
}
