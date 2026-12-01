import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleUntil } from '../src/browser.js';

// Direct unit coverage for the shared settle window (review #293): the backend call sites depend
// on settleUntil transitively, so its three contract points — deadline anchoring after the first
// extraction, the fixed 200 ms re-extraction cadence, and the abort-reason throw — are asserted
// here rather than only through browser-backed integration tests. Clocks are pinned to t=0 so the
// recorded call times are absolute.
describe('settleUntil', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the first extraction when it is already accepted', async () => {
    vi.useFakeTimers({ now: 0 });
    const extract = vi.fn(async () => 'ready');
    const promise = settleUntil({
      extract,
      accepted: (value) => value === 'ready',
      timeoutMs: 1_000,
      signal: new AbortController().signal
    });
    await expect(promise).resolves.toBe('ready');
    expect(extract).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('re-extracts on the fixed 200 ms cadence until the result is accepted', async () => {
    vi.useFakeTimers({ now: 0 });
    const calls: number[] = [];
    const extract = vi.fn(async () => {
      calls.push(Date.now());
      return calls.length >= 3 ? 'ready' : 'unknown';
    });
    const promise = settleUntil({
      extract,
      accepted: (value) => value === 'ready',
      timeoutMs: 10_000,
      signal: new AbortController().signal
    });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe('ready');
    // Cadence: first read at t=0, then exactly one poll per 200 ms.
    expect(calls).toEqual([0, 200, 400]);
  });

  it('anchors the deadline after the first extraction, not before it', async () => {
    vi.useFakeTimers({ now: 0 });
    // A slow navigation-bound first read (10 s here) spends no settle budget: the deadline is
    // computed when that read returns, so the window still gets its polls. If the deadline were
    // anchored before the first extraction, the 200 ms budget would already be expired and the
    // loop would exit with a single call.
    let resolveFirst: (value: string) => void = () => undefined;
    const calls: number[] = [];
    const extract = vi.fn(() => {
      calls.push(Date.now());
      if (calls.length === 1) {
        return new Promise<string>((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve('late');
    });
    const promise = settleUntil({
      extract,
      accepted: () => false,
      timeoutMs: 200,
      signal: new AbortController().signal
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([0]);
    await vi.advanceTimersByTimeAsync(10_000);
    resolveFirst('unknown');
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe('late');
    // The single 10 s read was dispatched at t=0. Deadline = 10000 + 200 once it resolves, so
    // one poll runs at 10200 and its result is returned — impossible if the deadline had been
    // anchored before the first extraction.
    expect(calls).toEqual([0, 10_200]);
  });

  it('returns the last unaccepted result when the settle deadline passes', async () => {
    vi.useFakeTimers({ now: 0 });
    const calls: number[] = [];
    const extract = vi.fn(async () => {
      calls.push(Date.now());
      return 'unknown';
    });
    const promise = settleUntil({
      extract,
      accepted: () => false,
      timeoutMs: 450,
      signal: new AbortController().signal
    });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBe('unknown');
    // Polls run while t < deadline (450): reads at 0, 200, 400, and the 600 read that the loop
    // dispatches before its next check finds the deadline expired.
    expect(calls).toEqual([0, 200, 400, 600]);
  });

  it('throws the caller abort reason when the signal aborts mid-window', async () => {
    vi.useFakeTimers({ now: 0 });
    const controller = new AbortController();
    const reason = new Error('task cancelled');
    const extract = vi.fn(async () => 'unknown');
    const promise = settleUntil({
      extract,
      accepted: () => false,
      timeoutMs: 10_000,
      signal: controller.signal
    });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(reason);
    await expect(promise).rejects.toBe(reason);
    // The poll sleep ends early and no extraction is dispatched after the abort.
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('throws the abort reason when the signal aborts during the first read', async () => {
    vi.useFakeTimers({ now: 0 });
    const controller = new AbortController();
    const reason = new Error('already gone');
    const extract = vi.fn(async () => {
      controller.abort(reason);
      return 'unknown';
    });
    await expect(
      settleUntil({ extract, accepted: () => false, timeoutMs: 1_000, signal: controller.signal })
    ).rejects.toBe(reason);
    expect(extract).toHaveBeenCalledTimes(1);
  });
});
