import { describe, expect, it } from 'vitest';
import { resolveEbayDestination } from '../src/service.js';

// The eBay buyer destination is deployment-scoped operator config (#287): read from seams or env,
// validated against the shared grammar, and never echoed back. These tests pin the config seam and
// the PII guarantee at the boundary the process reads environment values.
describe('resolveEbayDestination (#287)', () => {
  it('returns undefined when neither country nor postal is configured', () => {
    expect(resolveEbayDestination({}, {})).toBeUndefined();
    expect(resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: '', EBAY_DELIVERY_POSTAL_CODE: '' })).toBeUndefined();
    expect(resolveEbayDestination({ ebayDeliveryCountry: '   ' }, {})).toBeUndefined();
  });

  it('reads the destination from the environment and trims it', () => {
    expect(resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: ' CA ', EBAY_DELIVERY_POSTAL_CODE: ' T2P1G9 ' }))
      .toEqual({ country: 'CA', postalCode: 'T2P1G9' });
    expect(resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: 'US' })).toEqual({ country: 'US' });
  });

  it('prefers the injection seam over the environment', () => {
    expect(resolveEbayDestination({ ebayDeliveryCountry: 'CA' }, { EBAY_DELIVERY_COUNTRY: 'US' })).toEqual({ country: 'CA' });
  });

  it('falls back to the environment when a seam value is blank, instead of masking it', () => {
    expect(resolveEbayDestination({ ebayDeliveryCountry: '', ebayDeliveryPostalCode: '  ' }, { EBAY_DELIVERY_COUNTRY: 'CA', EBAY_DELIVERY_POSTAL_CODE: 'T2P1G9' }))
      .toEqual({ country: 'CA', postalCode: 'T2P1G9' });
    expect(resolveEbayDestination({ ebayDeliveryCountry: 'CA', ebayDeliveryPostalCode: '' }, { EBAY_DELIVERY_POSTAL_CODE: 'T2P1G9' }))
      .toEqual({ country: 'CA', postalCode: 'T2P1G9' });
  });

  it('refuses a postal code with no country, naming only the variable', () => {
    expect(() => resolveEbayDestination({}, { EBAY_DELIVERY_POSTAL_CODE: 'T2P1G9' })).toThrow(RangeError);
    expect(() => resolveEbayDestination({}, { EBAY_DELIVERY_POSTAL_CODE: 'T2P1G9' })).toThrow(/EBAY_DELIVERY_POSTAL_CODE requires EBAY_DELIVERY_COUNTRY/);
  });

  it('fails closed on a value that breaks the grammar, naming only the variables', () => {
    expect(() => resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: 'ca' })).toThrow(RangeError);
    expect(() => resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: 'USA' })).toThrow(RangeError);
    expect(() => resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: 'CA', EBAY_DELIVERY_POSTAL_CODE: 'T2P1G9X1234567890' })).toThrow(RangeError);
  });

  it('never echoes the postal code into a startup error', () => {
    const secret = 'A1B 2C3';
    let message = '';
    try {
      resolveEbayDestination({}, { EBAY_DELIVERY_COUNTRY: 'xx', EBAY_DELIVERY_POSTAL_CODE: secret });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(secret);
  });
});
