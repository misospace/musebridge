import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import {
  terminateOwnedBrowserProcesses,
  type OwnedBrowserTerminationResult
} from './browser-process-terminator.js';

type TargetCreatedDiagnosticEvent = { targetInfo: { targetId: string; type: string } };
type TargetDestroyedDiagnosticEvent = { targetId: string };
type TargetCrashedDiagnosticEvent = { targetId: string; status: string; errorCode: number };

export const BROWSER_SESSION_STATUSES = [
  'browser_unavailable',
  'profile_missing',
  'session_unknown',
  'session_usable',
  'session_needs_reauth'
] as const;

export type BrowserSessionStatus = typeof BROWSER_SESSION_STATUSES[number];
export const PROVIDER_SESSION_ASSESSMENTS = ['session_unknown', 'session_usable', 'session_needs_reauth'] as const;
export type ProviderSessionAssessment = typeof PROVIDER_SESSION_ASSESSMENTS[number];

export interface BrowserSessionInfo {
  status: BrowserSessionStatus;
  profileDir: string;
  profileExisted: boolean;
  browserStarted: boolean;
  interactive?: boolean;
  reason?: string;
}

export interface InteractiveBrowserOptions {
  display?: string;
  headless?: boolean;
  signal?: AbortSignal;
}

export interface BrowserSessionOptions {
  profileDir?: string;
  headless?: boolean;
  launchTimeoutMs?: number;
  settleTimeoutMs?: number;
  launchArgs?: string[];
  logger?: Pick<Console, 'error'>;
  /**
   * Last-resort seam: terminates the browser processes this session's own profile directory
   * can prove it owns, after both graceful close paths time out or fail. The default scans
   * `/proc` for command lines carrying `--user-data-dir=<profile>`; it never signals a process
   * that does not declare this profile. The manager awaits this under its settle deadline and
   * abandons a late-settling implementation without waiting for it: a custom implementation
   * must therefore reach its own final signal-or-report decision before that deadline, since
   * signals it issues afterwards can race a subsequent launch on the same profile.
   */
  terminateOwnedProcesses?: (profileDir: string) => Promise<OwnedBrowserTerminationResult>;
}

export class BrowserUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'BrowserUnavailableError';
    this.reason = reason;
  }
}

interface InteractiveRendererDiagnostics {
  context: BrowserContext;
  session: CDPSession;
  iframeTargets: Set<string>;
  pages: Set<Page>;
  onTargetCreated: (event: TargetCreatedDiagnosticEvent) => void;
  onTargetDestroyed: (event: TargetDestroyedDiagnosticEvent) => void;
  onTargetCrashed: (event: TargetCrashedDiagnosticEvent) => void;
  onPage: (page: Page) => void;
  onPageCrash: () => void;
}

const providerSessionAssessmentSet = new Set<ProviderSessionAssessment>(PROVIDER_SESSION_ASSESSMENTS);

export class BrowserSessionManager {
  readonly profileDir: string;
  private profileExisted: boolean;
  private readonly headless: boolean;
  private readonly launchTimeoutMs: number;
  private readonly settleTimeoutMs: number;
  private readonly launchArgs: string[];
  private readonly logger: Pick<Console, 'error'>;
  private readonly terminateOwnedProcesses: (profileDir: string) => Promise<OwnedBrowserTerminationResult>;
  private context: BrowserContext | undefined;
  private interactiveBrowserContext: BrowserContext | undefined;
  private interactiveRendererDiagnostics: InteractiveRendererDiagnostics | undefined;
  private interactive = false;
  private interactiveLaunchInvalidated = false;
  private interactiveBegin: Promise<void> | undefined;
  private interactiveBeginGeneration = 0;
  private interactiveLaunch: Promise<BrowserContext> | undefined;
  private interactiveLaunchGeneration = 0;
  private headlessLaunch: Promise<BrowserContext> | undefined;
  private headlessLaunchGeneration = 0;
  private lastAssessment: ProviderSessionAssessment = 'session_unknown';
  private lastFailure: string | undefined;
  /**
   * The takeover channel of the browser profile. A manual re-auth lease aborts it the moment it
   * takes the profile over, so an in-flight credential attempt stops before it submits a
   * credential into the profile the human now owns.
   */
  private takeoverController: AbortController;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private pendingTeardown: Promise<void> | undefined;

  constructor(options: BrowserSessionOptions = {}) {
    const configuredProfileDir = options.profileDir ?? process.env.BROWSER_PROFILE_DIR;
    this.profileDir = resolveProfileDir(configuredProfileDir);
    this.profileExisted = existsSync(this.profileDir);
    this.headless = options.headless ?? true;
    this.launchTimeoutMs = options.launchTimeoutMs ?? 30_000;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 5_000;
    this.launchArgs = [...(options.launchArgs ?? [])];
    this.logger = options.logger ?? console;
    this.terminateOwnedProcesses = options.terminateOwnedProcesses ?? terminateOwnedBrowserProcesses;
    this.takeoverController = new AbortController();
    if (!Number.isSafeInteger(this.launchTimeoutMs) || this.launchTimeoutMs <= 0) {
      throw new RangeError('launchTimeoutMs must be a positive integer');
    }
    if (!Number.isSafeInteger(this.settleTimeoutMs) || this.settleTimeoutMs <= 0) {
      throw new RangeError('settleTimeoutMs must be a positive integer');
    }
    if (!Array.isArray(this.launchArgs) || this.launchArgs.some((argument) => typeof argument !== 'string')) {
      throw new TypeError('launchArgs must be an array of strings');
    }
    if (this.launchArgs.some((argument) => /^--?remote-(?:debugging|allow-origins)/i.test(argument))) {
      throw new TypeError('launchArgs must not expose remote debugging');
    }
  }

  getInfo(): BrowserSessionInfo {
    if (this.interactive) {
      return {
        status: 'session_unknown',
        profileDir: this.profileDir,
        profileExisted: this.profileExisted,
        browserStarted: this.interactiveBrowserContext !== undefined,
        interactive: true
      };
    }
    if (this.closed) {
      return {
        status: 'browser_unavailable',
        profileDir: this.profileDir,
        profileExisted: this.profileExisted,
        browserStarted: false,
        reason: 'Browser session is closed'
      };
    }
    if (this.context) {
      return {
        status: this.lastAssessment,
        profileDir: this.profileDir,
        profileExisted: this.profileExisted,
        browserStarted: true
      };
    }
    if (this.lastFailure) {
      return {
        status: 'browser_unavailable',
        profileDir: this.profileDir,
        profileExisted: this.profileExisted,
        browserStarted: false,
        reason: this.lastFailure
      };
    }
    return {
      status: this.profileExisted ? 'session_unknown' : 'profile_missing',
      profileDir: this.profileDir,
      profileExisted: this.profileExisted,
      browserStarted: false
    };
  }

  assessSession(status: ProviderSessionAssessment): void {
    if (!providerSessionAssessmentSet.has(status)) {
      throw new RangeError('Invalid provider session assessment');
    }
    this.lastAssessment = status;
  }

  /**
   * The signal that reports the browser profile being taken over by a manual re-auth lease. A
   * credential attempt composes it, so the lease ends the attempt instead of letting it submit
   * credentials into the profile the human now owns. The signal is live again once the lease
   * ends, so an attempt started after the lease may run.
   */
  get profileTakeoverSignal(): AbortSignal {
    return this.takeoverController.signal;
  }

  runExclusive<T>(signal: AbortSignal, task: (page: Page, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.interactive) return Promise.reject(new BrowserUnavailableError('Interactive reauth session owns the browser profile'));
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Browser operation aborted'));
    return this.enqueue(async () => {
      if (this.interactive) throw new BrowserUnavailableError('Interactive reauth session owns the browser profile');
      if (this.closed) throw new BrowserUnavailableError('Browser session is closed');
      if (signal.aborted) throw signal.reason ?? new Error('Browser operation aborted');
      const context = await this.ensureContext(signal);
      if (signal.aborted) throw signal.reason ?? new Error('Browser operation aborted');
      const pagePromise = context.newPage();
      const acquired = await this.settle(pagePromise);
      if (!acquired.settled) {
        void pagePromise.then(
          (latePage) => this.settleIgnoring(latePage.close().catch(() => undefined)),
          () => undefined
        );
        this.discardContext('Browser did not provide a page in time');
        throw new BrowserUnavailableError('Browser did not provide a page in time');
      }
      const page = acquired.value;
      if (signal.aborted) {
        await this.settleIgnoring(page.close().catch(() => undefined));
        throw signal.reason ?? new Error('Browser operation aborted');
      }
      let rejectAbort!: (reason: unknown) => void;
      const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
      let abortClose: Promise<void> | undefined;
      const onAbort = (): void => {
        abortClose = page.close().catch(() => undefined);
        rejectAbort(signal.reason ?? new Error('Browser operation aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      try {
        return await Promise.race([Promise.resolve().then(() => {
          if (signal.aborted) throw signal.reason ?? new Error('Browser operation aborted');
          return task(page, signal);
        }), aborted]);
      } finally {
        signal.removeEventListener('abort', onAbort);
        const closed = await this.settle(abortClose ?? page.close().catch(() => undefined));
        if (!closed.settled) this.discardContext('Browser did not close a page in time');
      }
    });
  }

  beginInteractive(): Promise<void> {
    if (this.closed) return Promise.reject(new BrowserUnavailableError('Browser session is closed'));
    // The interactive ownership, not the begin promise, decides whether a lease is already in
    // place: a begin that outlived its lease is stale and must never be adopted by the next one.
    if (this.interactive) return this.interactiveBegin ?? Promise.resolve();
    this.interactive = true;
    this.interactiveBeginGeneration += 1;
    const generation = this.interactiveBeginGeneration;
    // The lease owns the profile from this moment on, so an in-flight credential attempt must
    // stop before it submits any credential into it. The takeover is signalled synchronously,
    // before the queued headless work is awaited, so the lease never waits for that attempt.
    try {
      this.takeoverController.abort(new BrowserUnavailableError('Interactive reauth session owns the browser profile'));
    } catch {
      // The takeover has already taken effect, so a synchronous abort failure must not escape
      // into the lease startup.
    }
    this.interactiveLaunchInvalidated = false;
    this.headlessLaunchGeneration += 1;
    this.lastAssessment = 'session_unknown';
    this.lastFailure = undefined;
    const headlessLaunch = this.headlessLaunch;
    const queuedWork = this.queue;
    const begin = (async (): Promise<void> => {
      await queuedWork;
      if (headlessLaunch) await headlessLaunch.catch(() => undefined);
      // A superseded begin must not close the shared headless context: the attempt that owns
      // the profile now owns that decision.
      if (generation !== this.interactiveBeginGeneration) return;
      if (this.pendingTeardown) {
        const teardown = this.pendingTeardown;
        this.pendingTeardown = undefined;
        await teardown;
      }
      const context = this.context;
      this.context = undefined;
      if (context) await this.closePersistentContext(context, 'Headless browser context');
    })();
    this.interactiveBegin = begin;
    void begin.finally(() => {
      if (this.interactiveBegin === begin) this.interactiveBegin = undefined;
    }).catch(() => undefined);
    return begin;
  }

  async openInteractive(options: InteractiveBrowserOptions = {}): Promise<BrowserContext> {
    if (!this.interactive || this.closed) {
      throw new BrowserUnavailableError('Interactive browser ownership is not active');
    }
    if (this.interactiveBegin) await this.interactiveBegin;
    if (!this.interactive || this.closed) {
      throw new BrowserUnavailableError('Interactive browser ownership is not active');
    }
    if (this.interactiveLaunchInvalidated) {
      throw new BrowserUnavailableError('Interactive browser launch was superseded');
    }
    if (this.interactiveBrowserContext) return this.interactiveBrowserContext;
    const generation = this.interactiveLaunchGeneration;
    if (this.interactiveLaunch) return this.interactiveLaunch;

    const launch = (async () => {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('Browser operation aborted');
      if (!this.interactive || this.closed || generation !== this.interactiveLaunchGeneration) {
        throw new BrowserUnavailableError('Interactive browser ownership is no longer active');
      }
      mkdirSync(this.profileDir, { recursive: true });
      this.profileExisted = true;
      const { chromium } = await this.loadPlaywright();
      if (options.signal?.aborted) throw options.signal.reason ?? new Error('Browser operation aborted');
      if (!this.interactive || this.closed || generation !== this.interactiveLaunchGeneration) {
        throw new BrowserUnavailableError('Interactive browser ownership is no longer active');
      }
      const context = await chromium.launchPersistentContext(this.profileDir, {
        headless: options.headless ?? false,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        timeout: this.launchTimeoutMs,
        args: [
          ...this.launchArgs,
          '--enable-webgl',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-sync',
          '--disable-default-apps',
          '--no-first-run',
          '--no-default-browser-check'
        ],
        env: interactiveBrowserEnvironment(options.display)
      });
      if (!this.interactive || this.closed || generation !== this.interactiveLaunchGeneration || options.signal?.aborted) {
        await this.closePersistentContext(context, 'Superseded interactive browser context');
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('Browser operation aborted');
        throw new BrowserUnavailableError('Interactive browser ownership is no longer active');
      }
      this.interactiveBrowserContext = context;
      context.once('close', () => {
        if (this.interactiveBrowserContext === context) this.interactiveBrowserContext = undefined;
        void this.closeInteractiveRendererDiagnostics();
      });
      await this.watchInteractiveRenderer(context);
      return context;
    })();
    this.interactiveLaunch = launch;
    try {
      return await launch;
    } catch (error) {
      if (error instanceof BrowserUnavailableError) throw error;
      const reason = safeErrorMessage(error);
      this.logger.error('Interactive browser launch failed during reauth startup');
      throw new BrowserUnavailableError(reason);
    } finally {
      if (this.interactiveLaunch === launch) this.interactiveLaunch = undefined;
    }
  }

  interactiveContext(): BrowserContext | undefined {
    return this.interactiveBrowserContext;
  }

  // Pair this with endInteractive(); invalidation resets only on the next beginInteractive().
  async closeInteractive(): Promise<void> {
    this.interactiveLaunchGeneration += 1;
    this.interactiveLaunchInvalidated = true;
    const pendingLaunch = this.interactiveLaunch;
    if (this.interactiveLaunch === pendingLaunch) this.interactiveLaunch = undefined;
    const pendingBegin = this.interactiveBegin;
    if (pendingBegin) await this.settleIgnoring(pendingBegin.catch(() => undefined));
    if (pendingLaunch) await this.settleIgnoring(pendingLaunch.catch(() => undefined), this.launchTimeoutMs);
    const context = this.interactiveBrowserContext;
    if (context) {
      try {
        await this.closeInteractiveRendererDiagnostics();
        await this.closePersistentContext(context, 'Interactive browser context');
      } finally {
        if (this.interactiveBrowserContext === context) this.interactiveBrowserContext = undefined;
      }
    }
  }

  private async watchInteractiveRenderer(context: BrowserContext): Promise<void> {
    const browser = context.browser();
    if (!browser) return;

    let session: CDPSession;
    try {
      session = await browser.newBrowserCDPSession();
    } catch {
      this.logInteractiveRendererDiagnostic('Reauth renderer diagnostics unavailable');
      return;
    }

    const iframeTargets = new Set<string>();
    const pages = new Set<Page>();
    const onTargetCreated = ({ targetInfo }: TargetCreatedDiagnosticEvent): void => {
      if (targetInfo.type === 'iframe') iframeTargets.add(targetInfo.targetId);
    };
    const onTargetDestroyed = ({ targetId }: TargetDestroyedDiagnosticEvent): void => {
      iframeTargets.delete(targetId);
    };
    const onTargetCrashed = ({ targetId, status, errorCode }: TargetCrashedDiagnosticEvent): void => {
      if (!iframeTargets.delete(targetId)) return;
      const safeStatus = status === 'crashed' || status === 'oom' || status === 'killed' ? status : 'unknown';
      const safeCode = Number.isSafeInteger(errorCode) && Math.abs(errorCode) <= 65_535 ? String(errorCode) : 'unknown';
      this.logInteractiveRendererDiagnostic(`Reauth iframe renderer exited; status ${safeStatus}; code ${safeCode}`);
    };
    const onPageCrash = (): void => {
      this.logInteractiveRendererDiagnostic('Reauth page renderer crashed');
    };
    const onPage = (page: Page): void => {
      pages.add(page);
      page.on('crash', onPageCrash);
      page.once('close', () => pages.delete(page));
    };
    const diagnostics: InteractiveRendererDiagnostics = {
      context,
      session,
      iframeTargets,
      pages,
      onTargetCreated,
      onTargetDestroyed,
      onTargetCrashed,
      onPage,
      onPageCrash
    };
    this.interactiveRendererDiagnostics = diagnostics;
    session.on('Target.targetCreated', onTargetCreated);
    session.on('Target.targetDestroyed', onTargetDestroyed);
    session.on('Target.targetCrashed', onTargetCrashed);
    context.on('page', onPage);
    for (const page of context.pages()) onPage(page);

    try {
      await session.send('Target.setDiscoverTargets', { discover: true });
    } catch {
      this.logInteractiveRendererDiagnostic('Reauth renderer diagnostics unavailable');
      await this.closeInteractiveRendererDiagnostics();
    }
  }

  private async closeInteractiveRendererDiagnostics(): Promise<void> {
    const diagnostics = this.interactiveRendererDiagnostics;
    this.interactiveRendererDiagnostics = undefined;
    if (!diagnostics) return;

    diagnostics.context.off('page', diagnostics.onPage);
    for (const page of diagnostics.pages) page.off('crash', diagnostics.onPageCrash);
    diagnostics.session.off('Target.targetCreated', diagnostics.onTargetCreated);
    diagnostics.session.off('Target.targetDestroyed', diagnostics.onTargetDestroyed);
    diagnostics.session.off('Target.targetCrashed', diagnostics.onTargetCrashed);
    try {
      await diagnostics.session.send('Target.setDiscoverTargets', { discover: false });
    } catch {
      // The context may already be closing.
    }
    try {
      await diagnostics.session.detach();
    } catch {
      // The browser may already have detached the CDP session.
    }
  }

  private logInteractiveRendererDiagnostic(message: string): void {
    try {
      this.logger.error(message);
    } catch {
      // Renderer diagnostics must not interrupt a reauth lease.
    }
  }

  endInteractive(): void {
    this.interactive = false;
    this.lastAssessment = 'session_unknown';
    this.lastFailure = undefined;
    // The ended lease's begin must not touch the shared browser state any more: the next lease
    // owns the profile now, so the pending begin is dropped and invalidated.
    this.interactiveBegin = undefined;
    this.interactiveBeginGeneration += 1;
    // The profile is usable again, so the takeover channel is replaced by a live one: the ended
    // lease keeps its aborted signal, and the next lease signals its own takeover.
    this.takeoverController = new AbortController();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      if (this.pendingTeardown) {
        const teardown = this.pendingTeardown;
        this.pendingTeardown = undefined;
        await teardown;
      }
      const context = this.context;
      this.context = undefined;
      try {
        if (context) await this.closePersistentContext(context, 'Headless browser context');
        await this.closeInteractive();
      } finally {
        this.interactiveBrowserContext = undefined;
        this.interactive = false;
        this.lastAssessment = 'session_unknown';
      }
    })();
    return this.closePromise;
  }

  private async settle<T>(
    promise: Promise<T>,
    timeoutMs = this.settleTimeoutMs
  ): Promise<{ settled: true; value: T } | { settled: false }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then((value) => ({ settled: true as const, value })),
        new Promise<{ settled: false }>((resolve) => {
          timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async settleIgnoring(promise: Promise<unknown>, timeoutMs = this.settleTimeoutMs): Promise<void> {
    await this.settle(promise, timeoutMs);
  }

  private async closePersistentContext(context: BrowserContext, label: string): Promise<void> {
    let closeSettled = false;
    let closeFailed = false;
    const close = Promise.resolve().then(() => context.close()).then(
      () => { closeSettled = true; },
      () => { closeSettled = true; closeFailed = true; }
    );
    await this.settleIgnoring(close, this.settleTimeoutMs);
    if (closeSettled && !closeFailed) return;

    this.logCloseFailure(closeFailed ? `${label} failed to close` : `${label} did not close within the configured timeout`);
    // The close is diagnostic only; do not poison the reusable session assessment.
    let browser: ReturnType<BrowserContext['browser']>;
    try {
      browser = context.browser();
    } catch {
      this.logCloseFailure('Could not access the persistent browser for forced shutdown');
      await this.terminateOwnedBrowserProcesses();
      return;
    }
    if (!browser) {
      // The context close already failed to confirm a clean teardown, and the accessor reports
      // no browser to close, so the profile's own processes may still be alive and holding the
      // singleton lock. The bounded last resort is the only remaining cleanup; it is a no-op
      // scan when nothing survived. Only a clean close (context, or browser fallback) above
      // returns without it.
      await this.terminateOwnedBrowserProcesses();
      return;
    }

    let browserCloseSettled = false;
    let browserCloseFailed = false;
    const browserClose = Promise.resolve().then(() => browser.close()).then(
      () => { browserCloseSettled = true; },
      () => { browserCloseSettled = true; browserCloseFailed = true; }
    );
    const forceCloseTimeoutMs = Math.min(this.settleTimeoutMs, 1_000);
    await this.settleIgnoring(browserClose, forceCloseTimeoutMs);
    if (!browserCloseSettled || browserCloseFailed) {
      this.logCloseFailure('Persistent browser did not close within the configured timeout');
      await this.terminateOwnedBrowserProcesses();
    }
  }

  /**
   * Bounded last resort: the graceful context and browser closes both failed to confirm a
   * clean teardown, so an orphaned Chromium could keep holding the profile singleton lock and
   * strand every later launch. Only processes that declare this profile in their own command
   * line are signalled, the sequence is internally bounded, and no failure here escapes:
   * cleanup and shutdown must continue regardless. The termination seam is also awaited under
   * the configured settle deadline: the built-in terminator is internally bounded, but a
   * custom injected implementation is untrusted, so a never-settling promise cannot hang
   * close(). Abandoning that wait only stops the waiting, never the sweep: a terminator that
   * settles after the deadline still has its final outcome logged.
   */
  private async terminateOwnedBrowserProcesses(): Promise<void> {
    try {
      const ownedTermination = this.terminateOwnedProcesses(this.profileDir);
      const termination = await this.settle(ownedTermination, this.settleTimeoutMs);
      if (!termination.settled) {
        this.logCloseFailure(`Owned browser process termination did not settle within ${this.settleTimeoutMs} ms; abandoning it without waiting`);
        // Abandoning the wait must not abandon the accounting: the terminator keeps running,
        // and when it finally reports, its outcome is recorded under the same guards as a
        // timely one, so a sweep that only landed late still leaves its diagnostic trail.
        void ownedTermination.then(
          (result) => { this.reportTerminationResult(result); },
          () => undefined
        );
        return;
      }
      this.reportTerminationResult(termination.value);
    } catch {
      this.logCloseFailure('Owned browser process termination failed unexpectedly');
    }
  }

  private reportTerminationResult(result: OwnedBrowserTerminationResult): void {
    if (!result.platformSupported) {
      this.logCloseFailure('Could not terminate owned browser processes: process inspection is unavailable on this platform');
      return;
    }
    if (result.failedPids.length > 0) {
      this.logCloseFailure(`Owned browser processes survived termination for ${result.failedPids.length} process(es); the profile lock may persist`);
    } else if (result.terminatedPids.length > 0) {
      this.logCloseFailure(`Terminated ${result.terminatedPids.length} orphaned browser process(es) after graceful close failed`);
    }
  }

  private logCloseFailure(message: string): void {
    try {
      this.logger.error(message);
    } catch {
      // Cleanup must continue even if a custom logger fails.
    }
  }

  /**
   * Abandon a context the browser failed to hand a page to or failed to close a page on. The
   * teardown goes through the same escalation ladder as the normal close path: a context close
   * that confirms a clean close ends it there, and anything else escalates to the browser close
   * and then to the bounded owned-process termination, so a wedged context cannot survive with
   * the profile singleton lock and strand the next launch. The ladder is bounded end to end and
   * never rejects; assessments reset to `session_unknown` and never record `session_usable`.
   */
  private discardContext(reason: string): void {
    const context = this.context;
    if (!context) return;
    this.context = undefined;
    this.lastAssessment = 'session_unknown';
    this.lastFailure = reason;
    this.pendingTeardown = this.closePersistentContext(context, 'Abandoned headless browser context');
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  protected loadPlaywright(): Promise<typeof import('playwright')> {
    return import('playwright');
  }

  private async ensureContext(signal: AbortSignal): Promise<BrowserContext> {
    if (this.closed) throw new BrowserUnavailableError('Browser session is closed');
    if (this.pendingTeardown) {
      const teardown = this.pendingTeardown;
      this.pendingTeardown = undefined;
      await teardown;
      if (this.interactive) throw new BrowserUnavailableError('Interactive reauth session owns the browser profile');
      if (this.closed) throw new BrowserUnavailableError('Browser session is closed');
    }
    if (this.context) return this.context;
    if (signal.aborted) throw signal.reason ?? new Error('Browser operation aborted');

    try {
      const generation = this.headlessLaunchGeneration;
      const launch = (async (): Promise<BrowserContext> => {
        mkdirSync(this.profileDir, { recursive: true });
        this.profileExisted = true;
        const { chromium } = await this.loadPlaywright();
        if (this.interactive || generation !== this.headlessLaunchGeneration) {
          throw new BrowserUnavailableError('Interactive reauth session owns the browser profile');
        }
        if (signal.aborted) throw signal.reason ?? new Error('Browser operation aborted');
        // Playwright exposes no signal for launch, so an in-flight launch is only
        // bounded by launchTimeoutMs; the abort signal is re-checked after it.
        const context = await chromium.launchPersistentContext(this.profileDir, {
          headless: this.headless,
          timeout: this.launchTimeoutMs,
          ...(this.launchArgs.length ? { args: this.launchArgs } : {})
        });
        if (this.closed || this.interactive || generation !== this.headlessLaunchGeneration) {
          await this.closePersistentContext(context, 'Superseded headless browser context');
          if (this.interactive || generation !== this.headlessLaunchGeneration) {
            throw new BrowserUnavailableError('Interactive reauth session owns the browser profile');
          }
          throw new BrowserUnavailableError('Browser session is closed');
        }
        this.context = context;
        context.once('close', () => {
          if (this.context === context) {
            this.context = undefined;
            this.lastAssessment = 'session_unknown';
            if (!this.closed) this.lastFailure = 'Browser session closed unexpectedly';
          }
        });
        this.lastFailure = undefined;
        return context;
      })();
      this.headlessLaunch = launch;
      try {
        return await launch;
      } finally {
        if (this.headlessLaunch === launch) this.headlessLaunch = undefined;
      }
    } catch (error) {
      if (error instanceof BrowserUnavailableError && (this.closed || this.interactive)) throw error;
      if (signal.aborted && error === signal.reason) throw error;
      const reason = safeErrorMessage(error);
      this.lastFailure = reason;
      this.logger.error(`Browser launch failed: ${reason}`);
      throw new BrowserUnavailableError(reason);
    }
  }
}

function interactiveBrowserEnvironment(display: string | undefined): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH', 'HOME', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'
  ] as const) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  if (display !== undefined) environment.DISPLAY = display;
  return environment;
}

function resolveProfileDir(configured: string | undefined): string {
  if (configured !== undefined && (!configured || configured !== configured.trim())) {
    throw new TypeError('BROWSER_PROFILE_DIR must be a trimmed non-empty path');
  }
  return resolve(configured ?? join(homedir(), '.marketplace', 'browser-profile'));
}

const MAX_SYMLINK_SPLICES = 40;

/**
 * Canonical on-disk identity of a profile directory. Two differently spelled paths must compare
 * equal when they name the same directory, including through symlinks, so scope isolation cannot
 * be defeated by an alias. A directory may not exist yet — profiles are created lazily at first
 * launch — so identity falls back to the nearest existing ancestor: the real path of that
 * ancestor plus the not-yet-existing remainder. This keeps a race where both scopes later create
 * their directories inside the same aliased parent from slipping past the startup check, and a
 * dangling leaf symlink (the natural `ln -s` before first launch) is spliced to its target so
 * the alias is still recognized. The not-yet-existing remainder keeps its configured spelling,
 * so case-insensitive filesystems could still collapse differently cased spellings of a missing
 * leaf; resolving that portably needs knowledge of the filesystem's case behavior, which Node
 * does not expose. A dangling alias chain longer than the splice budget leaves identity unknown,
 * so it fails closed too. Failures other than a missing component (EACCES, ELOOP, EIO) propagate:
 * when identity cannot be established, startup fails rather than proceeding unverified.
 */
export function canonicalProfileDirIdentity(dir: string): string {
  const resolved = resolve(dir);
  let prefix = resolved;
  const missing: string[] = [];
  let symlinkSplices = 0;
  while (true) {
    try {
      return join(realpathSync(prefix), ...[...missing].reverse());
    } catch (error) {
      const prefixIsDanglingSymlink = isEnoent(error)
        && lstatSync(prefix, { throwIfNoEntry: false })?.isSymbolicLink();
      if (prefixIsDanglingSymlink && symlinkSplices >= MAX_SYMLINK_SPLICES) {
        // The remaining alias chain outlives the splice budget: its identity is unknown, so fail
        // closed rather than treat the unresolved link as an ordinary missing component.
        throw new Error(
          `unable to canonicalize profile directory '${resolved}': symlink resolution budget exhausted`
        );
      }
      if (prefixIsDanglingSymlink) {
        prefix = resolve(dirname(prefix), readlinkSync(prefix));
        symlinkSplices += 1;
        continue;
      }
      if (!isEnoent(error)) throw error;
      const parent = dirname(prefix);
      if (parent === prefix) return resolved;
      // Collect while walking upward; the single reverse at reconstruction restores
      // configured path order (deepest component first in `missing`, shallowest last).
      missing.push(basename(prefix));
      prefix = parent;
    }
  }
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * Abort-aware sleep. Resolves early when the signal fires so a cancelled caller is not held for
 * the remainder of the delay.
 */
export function sleepUntilAbort(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/** The fixed re-extraction cadence of the backend settle window. */
const SETTLE_POLL_INTERVAL_MS = 200;

/**
 * The bounded settle window a backend page read applies: take one extraction, then re-extract at
 * the fixed cadence until the result classifies as decided, the settle deadline passes, or the
 * task signal aborts. The deadline starts after the first read, so the initial navigation-bound
 * extraction spends no settle budget; an abort ends the window by throwing the caller's abort
 * reason, exactly as the inline loops this helper replaced did. Both Facebook backends poll the
 * same way, so the idiom is owned here once and cannot drift per call site.
 *
 * Playwright `page.evaluate` cannot be cancelled directly; each in-flight extraction is bounded by
 * the page work itself, so aborting or timing out the window stops polling but never cancels an
 * already-dispatched evaluation.
 */
export async function settleUntil<T>(input: {
  extract: () => Promise<T>;
  accepted: (result: T) => boolean;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<T> {
  let result = await input.extract();
  const deadline = Date.now() + input.timeoutMs;
  while (!input.accepted(result) && Date.now() < deadline && !input.signal.aborted) {
    await sleepUntilAbort(SETTLE_POLL_INTERVAL_MS, input.signal);
    if (!input.signal.aborted) result = await input.extract();
  }
  if (input.signal.aborted) throw input.signal.reason ?? new Error('Browser operation aborted');
  return result;
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name.replace(/[\r\n]/g, ' ');
    const message = error.message.replace(/[\r\n]/g, ' ');
    return `${name}: ${message}`;
  }
  return 'UnknownError: non-Error thrown';
}
