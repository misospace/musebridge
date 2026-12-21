import { z } from 'zod';

// The instant shape every provider timestamp field shares: an ISO 8601 datetime with a UTC
// offset. It is the same shape the output contract enforces (isoDateTimeSchema in domain.ts),
// so a mapper that accepts a provider timestamp cannot drift from the contract it feeds.
const isoOffsetSchema = z.string().datetime({ offset: true });

/**
 * A provider timestamp that carries a usable offset instant, or null: never a guessed value.
 */
export function isoWithOffset(value: unknown): string | null {
  const parsed = isoOffsetSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// A plain decimal amount: digits with an optional fractional part. No sign, exponent,
// grouping, or padding, so provider text that states no plain amount can never be coerced
// into one the provider never stated (#367).
const decimalAmountPattern = /^[0-9]+(?:\.[0-9]+)?$/;

/**
 * The amount a plain decimal string states, or null when the string states no plain decimal
 * amount: malformed text and a stated positive amount that underflows to zero both yield
 * null rather than a coerced value.
 */
export function parseDecimalAmount(value: string): number | null {
  if (!decimalAmountPattern.test(value)) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  // A stated positive amount that converts to zero underflowed; literal zeros stay zero.
  if (amount === 0 && /[1-9]/.test(value)) return null;
  return amount;
}

/**
 * Whether an observed page URL names the configured provider origin and its pathname satisfies
 * the surface's own route predicate. A page that navigated elsewhere never classifies as the
 * expected surface, and an unparseable URL fails closed.
 */
export function isExpectedPathname(url: string, baseUrl: string, expectedPathname: (pathname: string) => boolean): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === new URL(baseUrl).origin && expectedPathname(parsed.pathname);
  } catch {
    return false;
  }
}
