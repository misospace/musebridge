import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BrowserSessionManager } from '../src/browser.js';
import { ProviderError } from '../src/backend.js';
import { FacebookSessionProbe } from '../src/facebook.js';
import { FacebookCredentialLogin } from '../src/facebook-login.js';
import { FacebookMarketplaceBackend } from '../src/facebook-marketplace-backend.js';
import { fetchInputSchema, listingSchema } from '../src/domain.js';
import { startSyntheticServer, waitForRequest, type SyntheticServer } from './helpers/synthetic-facebook-server.js';
import { browserAvailable } from './helpers/browser-availability.js';
import type { FacebookMarket } from '../src/facebook-marketplace-url.js';

let synthetic: SyntheticServer;
const managers: BrowserSessionManager[] = [];
const profileDirs: string[] = [];

beforeAll(async () => {
  synthetic = await startSyntheticServer();
});

afterAll(async () => {
  await synthetic?.close();
});

afterEach(async () => {
  expect(synthetic.requests.every((request) => /^\/marketplace\/(?:item\/\d+\/)?(?:\?.*)?$/.test(request))).toBe(true);
  await Promise.allSettled(managers.splice(0).map((manager) => manager.close()));
  for (const profileDir of profileDirs.splice(0)) rmSync(profileDir, { recursive: true, force: true });
  synthetic.requests.length = 0;
});

function createBackend(options: { navigationTimeoutMs?: number; settleTimeoutMs?: number; markets?: readonly FacebookMarket[] } = {}): {
  backend: FacebookMarketplaceBackend;
  browser: BrowserSessionManager;
} {
  const parent = mkdtempSync(join(tmpdir(), 'marketplace-facebook-fetch-test-'));
  profileDirs.push(parent);
  const browser = new BrowserSessionManager({
    profileDir: join(parent, 'profile'),
    launchArgs: ['--host-resolver-rules=MAP * 127.0.0.1', '--disable-background-networking'],
    launchTimeoutMs: 10_000,
    settleTimeoutMs: 1_000,
    logger: { error: () => undefined }
  });
  managers.push(browser);
  const probe = new FacebookSessionProbe({ browser, baseUrl: synthetic.origin, navigationTimeoutMs: 5_000, settleTimeoutMs: 100 });
  return {
    browser,
    backend: new FacebookMarketplaceBackend({
      browser,
      probe,
      navigationTimeoutMs: options.navigationTimeoutMs ?? 5_000,
      settleTimeoutMs: options.settleTimeoutMs ?? 50,
      ...(options.markets ? { markets: options.markets } : {}),
      logger: { error: () => undefined }
    })
  };
}

function fetchInput(input: { id: string } | { url: string }) {
  return fetchInputSchema.parse(input);
}

function expectProviderError(promise: Promise<unknown>, code: ProviderError['code']) {
  return expect(promise).rejects.toMatchObject({ name: 'ProviderError', code });
}

const itemId = '123456789012345';
const canonicalUrl = (): string => `${synthetic.origin}/marketplace/item/${itemId}/`;
const signal = (): AbortSignal => new AbortController().signal;

describe.skipIf(!browserAvailable)('Facebook Marketplace fetch', () => {
  it('returns the same normalized listing for an id and its equivalent URL', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend } = createBackend();

    const byId = await backend.fetch(fetchInput({ id: itemId }), signal());
    const byUrl = await backend.fetch(fetchInput({ url: canonicalUrl() }), signal());

    expect(byId).not.toBeNull();
    expect(byUrl).toEqual(byId);
    expect(listingSchema.parse(byId)).toEqual(byId);
  });

  it('canonicalizes a queried URL to the bare item route and listing URL', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend } = createBackend();
    const queriedUrl = `${synthetic.origin}/marketplace/item/${itemId}?ref=share`;

    const listing = await backend.fetch(fetchInput({ url: queriedUrl }), signal());

    expect(synthetic.requests).toEqual(['/marketplace/', `/marketplace/item/${itemId}/`]);
    expect(listing).toMatchObject({ id: itemId, url: canonicalUrl() });
    expect(listingSchema.parse(listing)).toEqual(listing);
  });

  it('returns the complete normalized active listing shape', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listing).not.toBeNull();
    expect(listingSchema.parse(listing)).toMatchObject({
      id: itemId,
      url: canonicalUrl(),
      title: 'Vintage oak writing desk',
      price: 180,
      currency: 'USD',
      location: 'Portland, OR',
      description: 'Solid wood desk with a smooth finish. Pickup near the park.',
      // The full observed detail region, no cap clip and no collapse affordance on the fixture page.
      description_coverage: 'observed_full',
      seller: {
        name: 'Sample Seller',
        url: `${synthetic.origin}/marketplace/profile/100000000000901/`
      },
      images: [
        'https://scontent.example.invalid/items/desk-front.jpg',
        'https://scontent.example.invalid/items/desk-side.jpg'
      ],
      state: 'active',
      condition: 'used_good'
    });
  });

  it.each([
    ['item-condition-new.html', 'new'],
    ['item-condition-like-new.html', 'used_like_new'],
    ['item-condition-refurbished.html', 'refurbished'],
    ['item-condition-for-parts.html', 'unknown']
  ] as const)('fetches %s with condition %s', async (fixture, condition) => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem(fixture);
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, condition });
  });

  it('fetches a page without a condition row and carries no condition key', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-condition-missing.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listing).not.toBeNull();
    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, state: 'active', description: '' });
    expect(listing !== null && Object.hasOwn(listing, 'condition')).toBe(false);
  });

  it('fetches a value-less condition row as unknown, never absent', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-condition-label-no-value.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    // A rendered Condition label is an observed row with no readable value, so the listing reports 'unknown', never absence.
    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, state: 'active', condition: 'unknown' });
  });

  it('fetches a condition row whose only value is hidden as unknown, never the hidden label', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-condition-value-hidden.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    // The value sits in display:none markup that was never rendered, so it is not observed evidence; the row stays 'unknown'.
    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, state: 'active', condition: 'unknown' });
  });

  it('never normalizes recognized-label prose below a value-less condition row into a condition', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-condition-label-no-value-recognized-prose.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    // The description happens to read exactly like a recognized label, but it sits outside the row, so the row stays 'unknown'.
    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, state: 'active', condition: 'unknown', description: 'New' });
  });

  it('keeps the structural condition row over conflicting seller prose', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-condition-conflicting.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    // The row label maps to 'new' while the contradictory prose is returned untouched.
    expect(listing).toMatchObject({ condition: 'new', description: 'Heavily used, several scratches and a cracked leg.' });
    expect(listingSchema.parse(listing)).toEqual(listing);
  });

  it('preserves the sold state from the item page', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-sold.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listingSchema.parse(listing)).toMatchObject({ state: 'sold', condition: 'used_good' });
  });

  it('returns null for an unavailable shell that cannot satisfy the listing schema', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-unavailable.html');
    const { backend } = createBackend();

    await expect(backend.fetch(fetchInput({ id: itemId }), signal())).resolves.toBeNull();
  });

  it('returns a complete removed listing instead of treating it as not found', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-removed-complete.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listing).toMatchObject({
      id: itemId,
      title: 'Vintage oak writing desk',
      price: 180,
      currency: 'USD',
      location: 'Portland, OR',
      state: 'removed',
      condition: 'used_good'
    });
    expect(listingSchema.parse(listing)).toEqual(listing);
  });

  it('fetches a listing whose description mentions a rate-limit phrase as a normal listing (#285)', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-description-rate-phrase.html');
    const { backend } = createBackend();

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listingSchema.parse(listing)).toMatchObject({ id: itemId, price: 180, condition: 'used_good' });
    expect(listing?.description).toContain('try again later');
  });

  it('maps a 200-rendered item rate-limit interstitial to RATE_LIMITED (#285)', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-rate-limited.html');
    const { backend } = createBackend();

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), 'RATE_LIMITED');
  });

  it('uses an explicit USD price instead of the first configured CAD market', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-usd-marker.html');
    const { backend } = createBackend({ markets: [
      { slug: 'calgary', label: 'Calgary, AB', currency: 'CAD' }
    ] });

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listing).toMatchObject({ price: 500, currency: 'USD', location: 'Seattle, WA' });
  });

  it('fails closed on a bare dollar price when the listing location resolves to no market', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-bare-dollar-unknown-location.html');
    const { backend } = createBackend({ markets: [
      { slug: 'calgary', label: 'Calgary, AB', currency: 'CAD' },
      { slug: 'seattle', label: 'Seattle, WA', currency: 'USD' }
    ] });

    // "$500" is ambiguous across the dollar currencies. Bowness is not a configured market, so
    // there is no evidence for CAD over USD and the fetch must not guess one.
    await expect(backend.fetch(fetchInput({ id: itemId }), signal())).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'UPSTREAM_ERROR',
      message: expect.stringContaining('currency')
    });
  });

  it('uses a resolved listing location currency when the price has no marker', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-markerless-calgary.html');
    const { backend } = createBackend({ markets: [
      { slug: 'calgary', label: 'Calgary, AB', currency: 'CAD' },
      { slug: 'seattle', label: 'Seattle, WA', currency: 'USD' }
    ] });

    const listing = await backend.fetch(fetchInput({ id: itemId }), signal());

    expect(listing).toMatchObject({ price: null, currency: 'CAD', location: 'Calgary, AB' });
  });

  it('fails closed when neither the price marker nor listing location determines currency', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-markerless-unknown-location.html');
    const { backend } = createBackend({ markets: [
      { slug: 'calgary', label: 'Calgary, AB', currency: 'CAD' },
      { slug: 'seattle', label: 'Seattle, WA', currency: 'USD' }
    ] });

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), 'UPSTREAM_ERROR');
  });

  it.each([
    ['login.html', 'LOGIN_REQUIRED'],
    ['captcha.html', 'CAPTCHA_REQUIRED'],
    ['checkpoint.html', 'SESSION_INVALID']
  ] as const)('fails closed when the session probe sees %s', async (fixture, code) => {
    synthetic.configure(fixture, 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend } = createBackend();

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), code);
    expect(synthetic.requests).toEqual(['/marketplace/']);
  });

  it('fails closed when login appears after a usable session probe and downgrades the cached assessment', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-login.html');
    const { backend, browser } = createBackend();

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), 'LOGIN_REQUIRED');
    expect(synthetic.requests).toEqual(['/marketplace/', `/marketplace/item/${itemId}/`]);
    // The usable probe verdict must not survive an observed auth-class failure on the item page (#147).
    expect(browser.getInfo().status).toBe('session_needs_reauth');
  });

  it('rejects an item page whose location cannot be parsed without returning a partial listing', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-unknown-layout.html');
    const { backend } = createBackend({ settleTimeoutMs: 20 });

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), 'UPSTREAM_ERROR');
  });

  it.each([
    [{ url: 'https://evil.example/marketplace/item/123456789/' }],
    [{ url: 'https://www.facebook.com/marketplace/item/123456789/' }],
    [{ id: 'abc' }]
  ])('rejects caller-controlled identifiers without navigating', async (input) => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend } = createBackend();

    await expect(backend.fetch(input as ReturnType<typeof fetchInput>, signal())).resolves.toBeNull();
    expect(synthetic.requests).toEqual([]);
  });

  it('maps a hanging item navigation to TIMEOUT', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html', true);
    const { backend } = createBackend({ navigationTimeoutMs: 300 });

    const operation = backend.fetch(fetchInput({ id: itemId }), signal());
    await waitForRequest(`/marketplace/item/${itemId}/`);
    await expectProviderError(operation, 'TIMEOUT');
  });

  it.each([
    ['an empty body', ''],
    ['a localized body', '<!doctype html><html><body><main><p>Acceso temporalmente bloqueado. Inténtalo más tarde.</p></main></body></html>'],
    // A complete listing body must still short-circuit on the navigation status before extraction.
    ['a complete listing body', readFileSync(new URL('./fixtures/facebook-marketplace/item-normal.html', import.meta.url), 'utf8')]
  ] as const)('maps a main-navigation item 429 with %s to RATE_LIMITED before extraction, with no retry', async (_label, body) => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.serveItemStatus(429, { body });
    const { backend } = createBackend();

    await expectProviderError(backend.fetch(fetchInput({ id: itemId }), signal()), 'RATE_LIMITED');
    expect(synthetic.requests).toEqual(['/marketplace/', `/marketplace/item/${itemId}/`]);
  });

  it('carries a valid normalized Retry-After and drops an invalid one on an item navigation 429', async () => {
    synthetic.configure('results-normal.html', 'results-normal.html');
    synthetic.serveItemStatus(429, { retryAfter: '12' });
    const { backend } = createBackend();
    await expect(backend.fetch(fetchInput({ id: itemId }), signal())).rejects.toMatchObject({
      name: 'ProviderError', code: 'RATE_LIMITED', metadata: { retry_after: 12 }
    });

    synthetic.serveItemStatus(429, { retryAfter: '1e21' });
    const { backend: invalidBackend } = createBackend();
    const error = await invalidBackend.fetch(fetchInput({ id: itemId }), signal()).catch((caught) => caught);
    expect(error).toMatchObject({ name: 'ProviderError', code: 'RATE_LIMITED' });
    expect('retry_after' in error.metadata).toBe(false);
  });

  it('uses the shared credential recovery path after a login probe', async () => {
    synthetic.configure('login.html', 'results-normal.html');
    synthetic.configureItem('item-normal.html');
    const { backend, browser } = createBackend();
    let probeCount = 0;
    backend['probe'].probeSession = async (_probeSignal) => {
      probeCount += 1;
      if (probeCount === 1) return { status: 'session_needs_reauth', outcome: 'login_required', code: 'LOGIN_REQUIRED' };
      return { status: 'session_usable', outcome: 'marketplace_authenticated' };
    };
    const login = new FacebookCredentialLogin({ browser, username: 'synthetic-user', password: 'synthetic-password' });
    const attempt = vi.spyOn(login, 'attempt').mockResolvedValue({ outcome: 'authenticated' });
    const credentialBackend = new FacebookMarketplaceBackend({
      browser,
      probe: backend['probe'],
      login,
      logger: { error: () => undefined }
    });

    const listing = await credentialBackend.fetch(fetchInput({ id: itemId }), signal());

    expect(listingSchema.parse(listing).id).toBe(itemId);
    expect(probeCount).toBe(2);
    expect(login).toBeInstanceOf(FacebookCredentialLogin);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(synthetic.requests).toEqual([`/marketplace/item/${itemId}/`]);
  });
});
