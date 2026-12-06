// Deployment-scoped eBay Browse marketplace context (#286). One allowlisted marketplace per
// deployment; callers never supply marketplace ids, currencies, or API hosts.

export const EBAY_MARKETPLACES = {
  EBAY_US: { currency: 'USD', country: 'US' },
  EBAY_CA: { currency: 'CAD', country: 'CA' }
} as const;

export type EbayMarketplaceId = keyof typeof EBAY_MARKETPLACES;
export type EbayMarketplace = { id: EbayMarketplaceId; currency: string; country: string };

export const DEFAULT_EBAY_MARKETPLACE_ID: EbayMarketplaceId = 'EBAY_US';

export function isEbayMarketplaceId(value: unknown): value is EbayMarketplaceId {
  return typeof value === 'string' && Object.hasOwn(EBAY_MARKETPLACES, value);
}

/**
 * Resolves the configured marketplace from `EBAY_MARKETPLACE_ID`. An unset or blank value keeps
 * the shipped US default; anything outside the allowlist fails startup naming the variable,
 * without echoing its value.
 */
export function parseEbayMarketplaceId(value: string | undefined): EbayMarketplaceId {
  if (value === undefined || !value.trim()) return DEFAULT_EBAY_MARKETPLACE_ID;
  const candidate = value.trim();
  if (!isEbayMarketplaceId(candidate)) {
    throw new RangeError('EBAY_MARKETPLACE_ID must be one of: EBAY_US, EBAY_CA');
  }
  return candidate;
}

export function ebayMarketplace(id: EbayMarketplaceId): EbayMarketplace {
  const { currency, country } = EBAY_MARKETPLACES[id];
  return { id, currency, country };
}
