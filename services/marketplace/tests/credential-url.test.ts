import { describe, expect, it } from 'vitest';
import { resolveCredentialBaseUrl } from '../src/credential-url.js';

const hosts = ['api.ebay.com'];
const message = 'baseUrl must target api.ebay.com (https) or a loopback http test URL';

// #257: WHATWG serializes IPv6 hosts with brackets, so a bracketed loopback seam
// destination compared against bare '::1' and was refused as a non-loopback http URL.
describe('resolveCredentialBaseUrl loopback acceptance', () => {
  it('accepts bracketed IPv6 loopback over http and returns the bracketed origin', () => {
    expect(resolveCredentialBaseUrl('http://[::1]:9000', hosts, message)).toBe('http://[::1]:9000');
    expect(resolveCredentialBaseUrl('http://[::1]', hosts, message)).toBe('http://[::1]');
    expect(resolveCredentialBaseUrl('http://[::1]:9000/api', hosts, message)).toBe('http://[::1]:9000/api');
    expect(resolveCredentialBaseUrl('http://[::1]:9901/', hosts, message)).toBe('http://[::1]:9901');
  });

  it('matches a bracketed IPv6 literal written into allowedHttpsHosts', () => {
    // Non-loopback so only the allowlist branch can accept it.
    expect(resolveCredentialBaseUrl('https://[2001:db8::1]/api', ['[2001:db8::1]'], message)).toBe('https://[2001:db8::1]/api');
  });

  it('accepts canonicalized IPv6 loopback spellings', () => {
    expect(resolveCredentialBaseUrl('http://[0::1]:9000', hosts, message)).toBe('http://[::1]:9000');
    expect(resolveCredentialBaseUrl('http://[0:0:0:0:0:0:0:1]:9000', hosts, message)).toBe('http://[::1]:9000');
  });

  it('keeps accepting the previously matched loopback forms', () => {
    expect(resolveCredentialBaseUrl('http://127.0.0.1:9000', hosts, message)).toBe('http://127.0.0.1:9000');
    expect(resolveCredentialBaseUrl('http://localhost:9000', hosts, message)).toBe('http://localhost:9000');
    expect(resolveCredentialBaseUrl('https://[::1]:9000', hosts, message)).toBe('https://[::1]:9000');
  });

  it('still refuses non-loopback http and unparseable hosts', () => {
    expect(() => resolveCredentialBaseUrl('http://[2001:db8::1]:9000', hosts, message)).toThrow(TypeError);
    expect(() => resolveCredentialBaseUrl('http://::1:9000', hosts, message)).toThrow(TypeError);
  });
});
