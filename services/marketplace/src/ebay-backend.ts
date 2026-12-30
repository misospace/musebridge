import { ProviderError, type ShoppingBackend } from './backend.js';
import { productOfferSchema, shippingEvidenceSchema, type ProductOffer } from './domain.js';
import { EbayClient, EbayHttpError, EbayResponseTooLargeError, type EbayClientOptions } from './ebay.js';
import type { EbayMarketplace } from './ebay-market.js';
import { runWithDeadline, validateTimeout } from './timeout.js';

export class EbayShoppingBackend implements ShoppingBackend {
  readonly name = 'ebay';
  private readonly client: EbayClient;
  private readonly requestTimeoutMs: number;

  /** The deployment's configured Browse marketplace; its currency is what price bounds mean. */
  get marketplace(): EbayMarketplace { return this.client.marketplace; }

  constructor(client: EbayClient | EbayClientOptions, options: { requestTimeoutMs?: number } = {}) {
    this.client = client instanceof EbayClient ? client : new EbayClient(client);
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    validateTimeout(this.requestTimeoutMs, 'requestTimeoutMs');
  }

  async search(input: Parameters<ShoppingBackend['search']>[0], signal: AbortSignal): Promise<ProductOffer[]> {
    return runWithDeadline(signal, this.requestTimeoutMs, 'eBay', async (requestSignal) => {
      try {
        const payload = await this.client.searchItems(input.query, { limit: input.limit, minPrice: input.min_price, maxPrice: input.max_price }, requestSignal) as { itemSummaries?: unknown; total?: unknown };
        if (Array.isArray(payload?.itemSummaries) && payload.itemSummaries.length > 0) {
          const offers: ProductOffer[] = [];
          for (const item of payload.itemSummaries) {
            const offer = mapOffer(item, false, this.client);
            // An unmappable row is schema drift, not a result to skip: silently dropping rows
            // turns a nonempty provider page into a partial or empty success indistinguishable
            // from a genuine zero-result search, hiding provider drift from shopping
            // decisions (#236). Mirror the fetch path, which rejects an unmappable item.
            if (!offer) throw new ProviderError('UPSTREAM_ERROR', 'The eBay search response contained an unmappable item row.');
            offers.push(offer);
            if (offers.length >= input.limit) break;
          }
          return offers;
        }
        // eBay omits itemSummaries, or serves it empty, on legitimate zero-result responses
        // (total: 0). An empty array carrying a non-zero or absent total is the same
        // zero-item-success trap as a dropped row, so it falls through here too. An absent
        // array with no zero total is schema drift — a typed error, never a silent empty page.
        if (payload?.total === 0) return [];
        throw new ProviderError('UPSTREAM_ERROR', 'The eBay search response was not recognized.');
      } catch (error) { throw mapError(error); }
    });
  }

  async fetch(input: Parameters<ShoppingBackend['fetch']>[0], signal: AbortSignal): Promise<ProductOffer | null> {
    return runWithDeadline(signal, this.requestTimeoutMs, 'eBay', async (requestSignal) => {
      try {
        // A RESTful id addresses the exact variation via GET /item/{id}; a legacy numeric id
        // or an /itm/ URL can only address the parent listing — variation ambiguity is honest
        // and documented there (docs/shopping-provider-research.md).
        const restful = input.id !== undefined && /^v1\|[^|]+\|[^|]+$/.test(input.id);
        const id = input.id ?? legacyIdFromUrl(input.url!);
        if (!id) throw new ProviderError('UPSTREAM_ERROR', 'The eBay item URL does not contain a legacy item id.');
        const item = restful
          ? await this.client.getItemByRestfulId(id, requestSignal)
          : await this.client.getItemByLegacyId(id, requestSignal);
        const offer = mapOffer(item, true, this.client);
        if (!offer) throw new ProviderError('UPSTREAM_ERROR', 'The eBay item could not be mapped to a product offer.');
        return offer;
      } catch (error) {
        // A missing item is the house "no result" case: return null and let the tool layer
        // report NOT_FOUND, mirroring the other backends.
        if (error instanceof EbayHttpError && error.status === 404) return null;
        throw mapError(error);
      }
    });
  }

}

function mapError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof EbayResponseTooLargeError) {
    return new ProviderError('UPSTREAM_ERROR', 'The eBay response exceeded the maximum allowed size.');
  }
  if (error instanceof EbayHttpError) {
    if (error.status === 401) return new ProviderError('AUTH_EXPIRED', 'eBay authentication has expired.');
    if (error.status === 404) return new ProviderError('UPSTREAM_ERROR', 'The eBay item was not found.');
    if (error.status === 429) return new ProviderError('RATE_LIMITED', 'eBay rate limit was reached.', error.retryAfter === undefined ? {} : { retry_after: error.retryAfter });
    return new ProviderError('UPSTREAM_ERROR', 'The eBay request failed.');
  }
  return new ProviderError('UPSTREAM_ERROR', 'The eBay request failed.');
}

// eBay states an offer price as the decimal string `Amount.value`, so a supplied value is
// validated before it is converted. Number() coerces almost anything into a figure — " " and
// [] to 0, true to 1, "0x10" to 16 — and a malformed value that survives coercion publishes a
// free or wrong-price offer instead of exposing provider drift (#362). The grammar is a plain
// decimal: digits with an optional fractional part, and no sign, exponent, or padding.
const DECIMAL_PRICE = /^\d+(?:\.\d+)?$/;

function parseProviderPrice(value: unknown): number | null {
  // An absent, null, or empty price is the unknown-price case and stays null; only a
  // supplied value that states no decimal amount is refused.
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DECIMAL_PRICE.test(value)) throw malformedPrice();
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw malformedPrice();
  // A decimal string that states a positive amount but converts to zero has underflowed
  // (e.g., "0.000...0001" with enough zeros); reject it rather than publish a false zero.
  // Any all-zero decimal is a legitimate literal zero and stays, including padded forms like "00.00".
  if (amount === 0 && !/^0+(?:\.0+)?$/.test(value)) throw malformedPrice();
  return amount;
}

function malformedPrice(): ProviderError {
  return new ProviderError('UPSTREAM_ERROR', 'The eBay item carried a malformed price value.');
}

function mapOffer(value: unknown, detail: boolean, client: Pick<EbayClient, 'destinationRequested' | 'isEstimatedDestinationConfirmed' | 'marketplace'>): ProductOffer | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, any>;
  const rawId = typeof item.itemId === 'string' ? item.itemId : '';
  // The RESTful item ID (v1|legacy|variation) is the canonical identity: stripping the
  // variation suffix would collapse distinct variants of one listing into one id and make
  // search→fetch round-trips resolve to a different variant or none. It is preserved whole.
  const id = rawId;
  const url = item.itemWebUrl;
  const title = item.title;
  if (!id || typeof url !== 'string' || typeof title !== 'string') return null;
  const price = parseProviderPrice(item.price?.value);
  const priceCurrency = item.price?.currency;
  // A numeric price without a currency marker cannot be attributed — drop the row rather
  // than default it to the configured marketplace currency; a numeric price with no
  // currency is unattributable in any marketplace (#286).
  if (price !== null && typeof priceCurrency !== 'string') return null;
  const options = Array.isArray(item.shippingOptions) ? item.shippingOptions : [];
  const option = options[0];
  const shipping = option?.shippingCost;
  // eBay marks free shipping with shippingCostType on the option, not a field on the cost: the
  // marker states the amount, so the cost value behind it is never read.
  const freeShipping = option?.shippingCostType === 'FREE';
  const shippingCost = shipping === undefined || shipping === null
    ? null
    : freeShipping
      ? 0
      : parseShippingCost(shipping?.value);
  // Bounded shipping provenance (#287). `service` says how many options the response carried — the
  // first is reported as the figure but is never claimed to be the cheapest or a guaranteed option.
  // `destination` classifies the cost against a configured destination. CALCULATED alone only names
  // the cost type; confirmation additionally requires a usable (finite) figure and the selected
  // option's own `shipToLocationUsedForEstimate` echo matching the configured destination, so a
  // rate computed for a different — or unstated — destination stays requested_unverified.
  // Taxes, duties, and checkout totals stay out.
  const service = options.length === 0 ? 'none' : options.length === 1 ? 'single' : 'ambiguous';
  const calculated = option?.shippingCostType === 'CALCULATED' && Number.isFinite(shippingCost);
  const destination = !client.destinationRequested
    ? 'none'
    : calculated && client.isEstimatedDestinationConfirmed(option?.shipToLocationUsedForEstimate)
      ? 'provider_confirmed' : 'requested_unverified';
  const city = item.itemLocation?.city;
  const country = item.itemLocation?.country;
  const location = typeof city === 'string' && city ? `${city}${typeof country === 'string' && country ? `, ${country}` : ''}` : typeof country === 'string' && country ? country : null;
  const end = typeof item.itemEndDate === 'string' ? Date.parse(item.itemEndDate) : NaN;
  const expired = Number.isFinite(end) && end <= Date.now();
  const offer = {
    provider: 'ebay', id, product_id: typeof item.epid === 'string' ? item.epid : null, url, title,
    // A provider-returned currency is always kept as-is; only an offer with no price at all
    // takes the deployment's configured marketplace currency, where there is no amount to misread (#286).
    price: price === null ? null : price, currency: typeof priceCurrency === 'string' ? priceCurrency : client.marketplace.currency,
    condition: condition(item.condition),
    availability: detail ? availabilityFromDetail(item, expired) : 'unknown',
    shipping_cost: shipping === undefined ? null : shippingCost,
    // Currency is only meaningful paired with a numeric cost — a currency without a cost
    // (unspecified value, free shipping) is not interpretable.
    shipping_currency: typeof shippingCost === 'number' ? typeof shipping.currency === 'string' ? shipping.currency : null : null,
    shipping_evidence: shippingEvidenceSchema.parse({ destination, service }),
    location, seller: typeof item.seller?.username === 'string' && item.seller.username ? { name: item.seller.username } : null,
    posted_at: null, updated_at: null,
    images: [item.image?.imageUrl, ...(Array.isArray(item.additionalImages) ? item.additionalImages.map((image: any) => image?.imageUrl) : [])].filter((image): image is string => typeof image === 'string').slice(0, 6),
    state: expired ? 'unknown' : 'active'
  };
  const parsed = productOfferSchema.safeParse(offer);
  return parsed.success ? parsed.data : null;
}

// eBay states a shipping cost as the decimal string `shippingCost.value`, so a supplied value is
// validated before it is converted. Number() coerces almost anything into a figure — "0x10" to
// 16, "1e3" to 1000 — and a malformed value that survives coercion publishes a cost the provider
// never stated. The grammar is a plain decimal: digits with an optional fractional part, and no
// sign, exponent, or padding.
const DECIMAL_SHIPPING_COST = /^\d+(?:\.\d+)?$/;

function parseShippingCost(value: unknown): number | null {
  // An absent, null, or empty cost is the no-cost-stated case and stays null; only a supplied
  // value that states no decimal amount is refused.
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DECIMAL_SHIPPING_COST.test(value)) throw malformedShippingCost();
  const amount = Number(value);
  if (!Number.isFinite(amount)) throw malformedShippingCost();
  // A decimal string that states a positive amount but converts to zero has underflowed
  // (e.g., "0.000...0001" with enough zeros); reject it rather than publish a false zero.
  // Any all-zero decimal is a legitimate literal zero and stays, including padded forms like "00.00".
  if (amount === 0 && !/^0+(?:\.0+)?$/.test(value)) throw malformedShippingCost();
  return amount;
}

function malformedShippingCost(): ProviderError {
  return new ProviderError('UPSTREAM_ERROR', 'The eBay item carried a malformed shipping cost value.');
}

// eBay Browse stock evidence (#351): each `estimatedAvailabilities` entry carries an
// `estimatedAvailabilityStatus` of IN_STOCK, LIMITED_STOCK, or OUT_OF_STOCK. LIMITED_STOCK
// still states stock exists, so it folds to in_stock. Missing, unrecognized, or conflicting
// evidence stays unknown — never a guessed stock state — and an expired listing (itemEndDate
// in the past) never claims in_stock: its snapshot is stale. Search summaries carry no
// stock evidence and never reach this path.
const AVAILABILITY_STATUS = new Map<string, ProductOffer['availability']>([
  ['IN_STOCK', 'in_stock'],
  ['LIMITED_STOCK', 'in_stock'],
  ['OUT_OF_STOCK', 'out_of_stock']
]);

function availabilityFromDetail(item: Record<string, any>, expired: boolean): ProductOffer['availability'] {
  if (expired) return 'unknown';
  const collections = item.estimatedAvailabilities;
  if (!Array.isArray(collections)) return 'unknown';
  let settled: ProductOffer['availability'] | undefined;
  for (const entry of collections) {
    // A Map lookup, not a plain-object index: inherited keys answer undefined (#248).
    const raw = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).estimatedAvailabilityStatus : undefined;
    const status = typeof raw === 'string' ? AVAILABILITY_STATUS.get(raw) : undefined;
    if (status === undefined) continue;
    if (settled !== undefined && settled !== status) return 'unknown';
    settled = status;
  }
  return settled ?? 'unknown';
}

// eBay's consumer item hosts: ebay.com (EBAY_US) and ebay.ca (EBAY_CA). Search returns
// itemWebUrl verbatim, so fetch-by-URL must accept the Canadian host a CAD deployment
// round-trips. Exact host or dotted subdomain only: lookalikes like ebay.ca.evil.example
// and non-ebay .ca domains stay rejected (#286).
const EBAY_ITEM_HOSTS = ['ebay.com', 'ebay.ca'];

function legacyIdFromUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (!EBAY_ITEM_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) return null;
    const match = url.pathname.match(/\/itm\/(?:[^/]+\/)?(\d{1,32})(?:\/|$)/);
    return match?.[1] ?? null;
  } catch { return null; }
}

// eBay's condition vocabulary, mapped exactly (case-insensitive). Substring inference is
// deliberately limited: "Like New" contains "new" but eBay defines it as an opened,
// potentially used condition, so anything not recognized here or by the unambiguous family
// fallbacks below maps to 'unknown' rather than guessed newness.
// The lookup is a Map, not a plain object: a plain-object index resolved inherited
// prototype keys like `constructor` and `__proto__` to truthy members, so they short-circuited
// the fallback chain instead of mapping to 'unknown' (#248). A Map only answers with the
// explicit documented keys.
const CONDITION_EXACT = new Map<string, ProductOffer['condition']>([
  ['new', 'new'],
  ['brand new', 'new'],
  ['new other (see details)', 'new'],
  ['new with defects', 'new'],
  ['new in box', 'new'],
  ['new without box', 'new'],
  ['like new', 'used'],
  ['like_new', 'used'],
  ['used - like new', 'used'],
  ['certified refurbished', 'refurbished'],
  ['excellent - refurbished', 'refurbished'],
  ['very good - refurbished', 'refurbished'],
  ['good - refurbished', 'refurbished'],
  ['seller refurbished', 'refurbished'],
  ['used', 'used'],
  ['excellent - used', 'used'],
  ['very good - used', 'used'],
  ['good - used', 'used'],
  ['acceptable - used', 'used'],
  ['pre-owned', 'used'],
  ['open box', 'used'],
  ['for parts or not working', 'unknown']
]);

function condition(value: unknown): ProductOffer['condition'] {
  if (typeof value !== 'string') return 'unknown';
  const exact = CONDITION_EXACT.get(value.trim().toLowerCase());
  // Presence, not truthiness: 'for parts or not working' maps to an explicit 'unknown'.
  if (exact !== undefined) return exact;
  const lower = value.toLowerCase();
  // Only unambiguous families fall back to substring matching; 'new' is not one of them.
  if (lower.includes('refurb') || lower.includes('renewed')) return 'refurbished';
  if (lower.includes('like new')) return 'used';
  if (lower.includes('used') || lower.includes('pre-owned') || lower.includes('open box')) return 'used';
  if (lower.startsWith('new other') || lower.startsWith('new with')) return 'new';
  return 'unknown';
}
