import { drainErrorBody } from './error-body.js';
import { readBoundedJson } from './bounded-body.js';
import { normalizeRetryAfterHeader } from './retry-after.js';
import { resolveCredentialBaseUrl } from './credential-url.js';
import { EBAY_MARKETPLACES, ebayMarketplace, DEFAULT_EBAY_MARKETPLACE_ID, type EbayMarketplace } from './ebay-market.js';

// An operator-configured buyer destination (#287). Deployment-scoped, never inferred from a listing
// or memory and never sent to any provider other than eBay. The postal code is PII: it is validated
// against a static grammar, encoded into the one documented Browse header, and never echoed in an
// error message, log, status, or public output.
export interface EbayDeliveryDestination {
  country: string;
  postalCode?: string;
}

// ISO 3166-1 alpha-2, uppercase (eBay treats the deliveryCountry filter and the contextualLocation
// country as case-sensitive). Postal-code input is never format-checked per country — national shapes
// differ — but accepts only characters national codes actually contain: digits, Latin letters, and the
// formatting separators space and hyphen (parentheses appear in none).
// The accepted value is canonicalized before storage, so the wire carries only the compact uppercase
// form every eBay example uses (`zip=19406`, `deliveryPostalCode:95125`) and never a separator whose
// acceptance the provider docs leave open.
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const POSTAL_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 -]{0,15}$/;
const MAX_POSTAL_CODE_LENGTH = 16;

// A static message per failure: never interpolate the country or postal code, which would leak a
// buyer's address into logs and error surfaces.
export function validateEbayDeliveryDestination(destination: EbayDeliveryDestination): Readonly<EbayDeliveryDestination> {
  if (!destination || typeof destination !== 'object') throw new TypeError('destination must be an object');
  if (typeof destination.country !== 'string' || !COUNTRY_PATTERN.test(destination.country)) {
    throw new TypeError('destination.country must be a two-letter ISO 3166-1 alpha-2 code');
  }
  const postalCode = destination.postalCode;
  if (postalCode !== undefined) {
    if (typeof postalCode !== 'string' || postalCode.length > MAX_POSTAL_CODE_LENGTH || !POSTAL_CODE_PATTERN.test(postalCode)) {
      throw new TypeError('destination.postalCode must be a 1-16 character alphanumeric postal code');
    }
    return Object.freeze({ country: destination.country, postalCode: normalizePostalCode(postalCode) });
  }
  return Object.freeze({ country: destination.country });
}

// The X-EBAY-C-ENDUSERCTX contextualLocation value. eBay's documented form is
// `contextualLocation=country=CA,zip=T2P1G9` where the inner `name=value` pairs must be URL-encoded,
// yielding `contextualLocation=country%3DCA%2Czip%3DT2P1G9`. eBay requires the country code plus the
// zip code whenever the country uses one, and no local table settles which countries do, so the
// header is emitted only when both are configured — an incomplete context is non-compliant and can
// never be confirmed. Country-only configuration still applies the delivery filters. Returns
// undefined otherwise so the header is omitted.
export function buildEndUserContextHeader(destination: EbayDeliveryDestination | undefined): string | undefined {
  if (!destination?.postalCode) return undefined;
  return `contextualLocation=${encodeURIComponent(`country=${destination.country},zip=${destination.postalCode}`)}`;
}

// Folds case and the accepted formatting separators (space, hyphen) so `T2P 1G9`, `t2p-1g9`, and
// `T2P1G9` settle to one value: canonical form for the configured code before the wire, and the fold
// comparing a provider `shipToLocationUsedForEstimate` echo against it. Deliberately not a full canonicalizer.
function normalizePostalCode(value: string): string {
  return value.toUpperCase().replace(/[ -]/g, '');
}

export interface EbayClientOptions {
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  tokenRequestTimeoutMs?: number;
  destination?: EbayDeliveryDestination;
  /** Deployment-scoped Browse marketplace; allowlisted ids only (#286). Defaults to EBAY_US. */
  marketplaceId?: EbayMarketplace['id'];
}

// The shared OAuth refresh runs on its own clock, independent of any caller's deadline, and
// shorter than the backend request deadline (15s default in EbayShoppingBackend) so a stalled
// token exchange fails with a real token error before callers give up — and the cached
// in-flight state is already cleared for the next call (#115). Keep it below that backend
// deadline: a longer token deadline would let a stalled refresh outlive every waiter.
const DEFAULT_TOKEN_REQUEST_TIMEOUT_MS = 10_000;

export interface EbaySearchOptions {
  limit: number;
  minPrice?: number;
  maxPrice?: number;
}

export class EbayHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number) {
    super(`eBay API returned HTTP ${status}`);
    this.name = 'EbayHttpError';
  }
}

export class EbayResponseTooLargeError extends Error {
  constructor() {
    super('eBay response exceeded the maximum size');
    this.name = 'EbayResponseTooLargeError';
  }
}

// Browse search/item pages are bounded listings, so a legitimate page stays well under this cap.
const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024;
// The OAuth token response is a small JSON object (access_token + expires_in).
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

interface TokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
}

export class EbayClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private token: string | undefined;
  private tokenExpiresAt = 0;
  private tokenRequest: Promise<string> | undefined;

  constructor(options: EbayClientOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
    if (typeof options.clientId !== 'string' || !options.clientId.trim()) throw new TypeError('clientId must not be empty');
    if (typeof options.clientSecret !== 'string' || !options.clientSecret.trim()) throw new TypeError('clientSecret must not be empty');
    // The token POST carries Basic-encoded application credentials; destination
    // restriction shared with the other provider clients (see credential-url.ts).
    const base = resolveCredentialBaseUrl(
      options.baseUrl ?? 'https://api.ebay.com',
      ['api.ebay.com', 'api.sandbox.ebay.com'],
      'baseUrl must be https://api.ebay.com, https://api.sandbox.ebay.com, or a loopback test address'
    );
    // Upper bound: setTimeout coerces delays above 2^31-1 to 1, which would fire instantly.
    if (options.tokenRequestTimeoutMs !== undefined
      && (!Number.isInteger(options.tokenRequestTimeoutMs)
        || options.tokenRequestTimeoutMs <= 0
        || options.tokenRequestTimeoutMs > 2_147_483_647)) {
      throw new TypeError('tokenRequestTimeoutMs must be a positive integer within setTimeout range');
    }
    this.baseUrl = base;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.tokenRequestTimeoutMs = options.tokenRequestTimeoutMs ?? DEFAULT_TOKEN_REQUEST_TIMEOUT_MS;
    const marketplaceId = options.marketplaceId ?? DEFAULT_EBAY_MARKETPLACE_ID;
    if (!Object.hasOwn(EBAY_MARKETPLACES, marketplaceId)) {
      throw new TypeError('marketplaceId must be an allowlisted eBay marketplace id');
    }
    this.marketplace = ebayMarketplace(marketplaceId);
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.destination = options.destination === undefined ? undefined : validateEbayDeliveryDestination(options.destination);
    this.endUserContext = buildEndUserContextHeader(this.destination);
  }

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tokenRequestTimeoutMs: number;
  readonly marketplace: EbayMarketplace;
  private readonly destination: Readonly<EbayDeliveryDestination> | undefined;
  private readonly endUserContext: string | undefined;

  /** True when a buyer destination is configured, so a mapped estimate can be classified as
   * destination-context-requested rather than an origin-side figure (#287). Exposes only the
   * boolean; the country and postal code stay private to the client. */
  get destinationRequested(): boolean {
    return this.destination !== undefined;
  }

  /** Whether one shipping option's own `shipToLocationUsedForEstimate` echo proves the provider
   * recomputed its rate for the configured destination (#287). A compliant contextualLocation
   * (country + zip) must have been sent, and the echo must carry that same country and a postal
   * code equal to the configured one after separator/case folding. The echo is untrusted provider
   * data: it is compared here and discarded, never stored, logged, or returned. */
  isEstimatedDestinationConfirmed(echo: unknown): boolean {
    const destination = this.destination;
    if (!this.endUserContext || !destination?.postalCode) return false;
    if (!echo || typeof echo !== 'object') return false;
    const value = echo as Record<string, unknown>;
    if (value.country !== destination.country) return false;
    return typeof value.postalCode === 'string'
      && normalizePostalCode(value.postalCode) === normalizePostalCode(destination.postalCode);
  }

  async searchItems(query: string, options: EbaySearchOptions, signal?: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ q: query, limit: String(options.limit) });
    // eBay takes all browse filters as one comma-separated `filter` expression; collect every
    // supported term and emit it once so price and delivery constraints never overwrite each other.
    const filters: string[] = [];
    if (options.minPrice !== undefined || options.maxPrice !== undefined) {
      // Browse accepts price constraints as one filter expression; the numeric bounds are
      // interpreted in the deployment's configured marketplace currency (#286).
      filters.push(`price:[${options.minPrice ?? ''}..${options.maxPrice ?? ''}],priceCurrency:${this.marketplace.currency}`);
    }
    // Delivery filters narrow results to items shippable to the configured destination
    // (docs/shopping-provider-research.md, #287). deliveryPostalCode requires deliveryCountry, which
    // the client guarantees whenever a postal code is configured.
    if (this.destination) {
      filters.push(`deliveryCountry:${this.destination.country}`);
      if (this.destination.postalCode !== undefined) filters.push(`deliveryPostalCode:${this.destination.postalCode}`);
    }
    if (filters.length > 0) params.set('filter', filters.join(','));
    return this.apiRequest(`/buy/browse/v1/item_summary/search?${params}`, signal);
  }

  async getItemByRestfulId(id: string, signal?: AbortSignal): Promise<unknown> {
    // Browse requires the RESTful item ID (v1|legacy|variation) passed through unchanged,
    // URL-encoded; it selects the exact variation. Legacy lookups cannot address variations.
    return this.apiRequest(`/buy/browse/v1/item/${encodeURIComponent(id)}`, signal);
  }

  async getItemByLegacyId(id: string, signal?: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ legacy_item_id: id });
    return this.apiRequest(`/buy/browse/v1/item/get_item_by_legacy_id?${params}`, signal);
  }

  private async apiRequest(path: string, signal?: AbortSignal): Promise<unknown> {
    let token = await this.getToken(signal);
    // The destination context rides only on Browse calls, never the token POST: it carries the
    // buyer's configured location and belongs solely to the fixed eBay API destination (#287).
    const contextHeaders: Record<string, string> = this.endUserContext ? { 'X-EBAY-C-ENDUSERCTX': this.endUserContext } : {};
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'X-EBAY-C-MARKETPLACE-ID': this.marketplace.id, ...contextHeaders }, signal
      });
      if (response.status === 401 && attempt === 0) {
        // The discarded 401 also gets its body consumed before the retry, or the dropped
        // response would pin its connection exactly like an undrained thrown one (#258).
        // The read has no client-internal timer of its own, exactly like the success-path
        // readBoundedJson below: it is bounded by the caller's signal and the backend deadline.
        await drainErrorBody(response);
        token = await this.getToken(signal, true);
        continue;
      }
      if (!response.ok) throw await responseError(response);
      return readBoundedJson(response, MAX_API_RESPONSE_BYTES, () => new EbayResponseTooLargeError());
    }
    throw new EbayHttpError(401);
  }

  private async getToken(signal?: AbortSignal, force = false): Promise<string> {
    // A forced refresh (after a 401) invalidates the cached token and then joins any
    // in-flight refresh rather than starting a second one: simultaneous 401s share a single
    // fetch. The shared refresh is deliberately NOT bound to the first caller's signal —
    // cancelling one request must not fail unrelated waiters — so each caller races its own
    // signal against the shared promise below. The refresh does carry its own deadline, bound
    // to no caller: it covers response headers and body consumption, aborts the underlying
    // request, and clears the cached in-flight promise on expiry so a permanently stalled
    // token response cannot poison every later caller (#115).
    if (force) { this.token = undefined; this.tokenExpiresAt = 0; }
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    if (!this.tokenRequest) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // One timer for the whole exchange. Racing the same rejection at each await covers a
      // stalled body even when a fetch implementation ignores its signal; the abort covers
      // real fetch (headers and body alike).
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const reason = new Error('eBay OAuth token request timed out');
          controller.abort(reason);
          reject(reason);
        }, this.tokenRequestTimeoutMs);
      });
      // The body runs in a microtask so `request` is assigned before anything inside it can
      // throw. A synchronous throw from `fetchImpl` would otherwise run the `finally` while
      // `request` is still undefined, leaving the rejected promise cached as the shared
      // in-flight refresh — poisoning every later caller exactly like a stalled response.
      let request: Promise<string> | undefined;
      request = Promise.resolve().then(async () => {
        try {
          const response = await Promise.race([this.fetchImpl(`${this.baseUrl}/identity/v2/oauth2/token`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json'
            },
            body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope',
            signal: controller.signal
          }), deadline]);
          // responseError now consumes the error body, so the same deadline races it here:
          // a stalled error body must not poison the shared refresh any more than a stalled
          // success body can — that is what the readBoundedJson await below already covers (#115).
          if (!response.ok) throw await Promise.race([responseError(response), deadline]);
          const payload = await Promise.race([readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES, () => new EbayResponseTooLargeError()) as Promise<TokenResponse>, deadline]);
          if (typeof payload.access_token !== 'string' || !payload.access_token || typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in)) {
            throw new Error('Invalid eBay OAuth token response');
          }
          this.token = payload.access_token;
          this.tokenExpiresAt = Date.now() + Math.max(0, payload.expires_in - 60) * 1000;
          return this.token;
        } finally {
          clearTimeout(timer);
          if (this.tokenRequest === request) this.tokenRequest = undefined;
        }
      });
      this.tokenRequest = request;
    }
    return raceWithAbort(this.tokenRequest, signal);  }
}

// Await a shared promise but reject on the caller's own abort, without cancelling the shared
// work for other waiters.
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {}); // nobody else may be attached yet; keep the rejection observed
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); }
    );
  });
}

async function responseError(response: Response): Promise<EbayHttpError> {
  // Consume the error body before throwing so the keep-alive connection is released and
  // reused instead of pinned until GC (#258).
  await drainErrorBody(response);
  return new EbayHttpError(response.status, normalizeRetryAfterHeader(response.headers.get('retry-after')));
}
