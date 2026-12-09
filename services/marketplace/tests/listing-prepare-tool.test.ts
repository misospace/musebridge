import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { DenyAllAuthorizer, subjectDigest } from '../src/authorization.js';
import { FixtureBackend, type MarketplaceBackend } from '../src/backend.js';
import { isIso4217Currency, isSellerImageUrl, listingPrepareSuccessSchema } from '../src/domain.js';
import { registerMarketplaceTools, type MarketplaceToolOptions } from '../src/tools.js';

const TOOL = 'marketplace_listing_prepare';
const TOKEN_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;

const minimalArgs = (): Record<string, unknown> => ({
  title: 'Synthetic kayak',
  price: 240,
  currency: 'USD',
  location: 'Portland, OR'
});

async function withSession<T>(
  action: (client: Client) => Promise<T>,
  primary: MarketplaceBackend = new FixtureBackend(),
  options: MarketplaceToolOptions = {}
): Promise<T> {
  const server = new Server({ name: 'listing-prepare-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'listing-prepare-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, primary, { error: () => undefined }, { authorizer: new DenyAllAuthorizer(), ...options });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await action(client);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

async function callTool(name: string, args: Record<string, unknown>, primary?: MarketplaceBackend): Promise<Record<string, unknown>> {
  const result = await withSession((client) => client.callTool({ name, arguments: args }), primary);
  return ((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {});
}

type CallToolHandler = (
  request: { id?: unknown; params: { name: string; arguments?: Record<string, unknown> } },
  extra: { signal: AbortSignal }
) => Promise<unknown>;

// The JSON wire coerces Infinity to null before Zod sees it, so non-finite numbers are exercised
// at the handler level where the raw argument value survives.
function captureHandler(primary: MarketplaceBackend): CallToolHandler {
  let call: CallToolHandler | undefined;
  const server = {
    registerCapabilities: () => undefined,
    setRequestHandler: (schema: unknown, handler: (...args: unknown[]) => unknown) => {
      if (schema === CallToolRequestSchema) call = handler as unknown as CallToolHandler;
      else if (schema === ListToolsRequestSchema) { /* unused */ }
    }
  };
  registerMarketplaceTools(server as unknown as McpServer, primary, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
  if (!call) throw new Error('registerMarketplaceTools did not register a CallTool handler');
  return call;
}

describe('marketplace_listing_prepare draft output', () => {
  it('returns a local draft with a digest over the canonical payload and never a publish claim', async () => {
    const output = await callTool(TOOL, minimalArgs());

    expect(output).toMatchObject({ ok: true, backend: 'fixture', status: 'draft', published: false, scheduled: false });
    const canonical = output.canonical_listing as Record<string, unknown>;
    expect(canonical).toMatchObject({ status: 'draft', title: 'Synthetic kayak', price: 240, currency: 'USD', location: 'Portland, OR' });
    expect(canonical.description).toBe('');
    expect(canonical.images).toEqual([]);
    expect('condition' in canonical).toBe(false);
    expect(output.idempotency_token).toMatch(TOKEN_GRAMMAR);
    expect(output.subject_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(output.subject_digest).toBe(subjectDigest({ idempotency_token: output.idempotency_token, listing: canonical }));
  });

  it('canonicalizes text runs and upper-cases currency while a full field set round-trips', async () => {
    const output = await callTool(TOOL, {
      title: 'SYNTHETIC   kayak',
      price: 12.5,
      currency: 'usd',
      location: '   Portland,   OR  ',
      description: '  Solid   wood   hull ',
      condition: 'used_good',
      images: ['https://scontent.fpdx1-1.fna.fbcdn.net/a.jpg']
    });

    expect(output.ok).toBe(true);
    const canonical = output.canonical_listing as Record<string, unknown>;
    expect(canonical.title).toBe('SYNTHETIC kayak');
    expect(canonical.location).toBe('Portland, OR');
    expect(canonical.description).toBe('Solid wood hull');
    expect(canonical.currency).toBe('USD');
    expect(canonical).toMatchObject({ price: 12.5, condition: 'used_good' });

    const mixedCase = await callTool(TOOL, { ...minimalArgs(), currency: 'Usd' });
    expect((mixedCase.canonical_listing as Record<string, unknown>).currency).toBe('USD');
  });

  it('preserves image order and passes the condition through', async () => {
    const images = [
      'https://scontent.fpdx1-1.fna.fbcdn.net/1.jpg',
      'https://cdninstagram.com/2.png',
      'https://scontent-lga3-1.cdninstagram.com/3.jpg'
    ];
    const output = await callTool(TOOL, { ...minimalArgs(), condition: 'used_like_new', images });

    const canonical = output.canonical_listing as Record<string, unknown>;
    expect(canonical.images).toEqual(images);
    expect(canonical.condition).toBe('used_like_new');
  });
});

describe('marketplace_listing_prepare input validation', () => {
  it('refuses malformed prospective listings as InvalidParams', async () => {
    const invalid: Array<Record<string, unknown>> = [
      { ...minimalArgs(), title: '' },
      { ...minimalArgs(), title: '   ' },
      { ...minimalArgs(), currency: 'US' },
      { ...minimalArgs(), currency: 'USDD' },
      { ...minimalArgs(), currency: '12A' },
      { ...minimalArgs(), currency: 'ABC' },
      { ...minimalArgs(), currency: 'XTS' },
      { ...minimalArgs(), currency: 'XXX' },
      { ...minimalArgs(), price: -1 },
      { ...minimalArgs(), location: '' },
      { ...minimalArgs(), description: 'x'.repeat(281) },
      { ...minimalArgs(), images: Array.from({ length: 7 }, (_, i) => `https://scontent.fpdx1-1.fna.fbcdn.net/${i}.jpg`) },
      { ...minimalArgs(), images: ['not-a-url'] },
      { ...minimalArgs(), unexpected: true },
      { ...minimalArgs(), condition: 'lightly_loved' }
    ];
    for (const args of invalid) {
      await expect(callTool(TOOL, args)).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
  });

  // The prospective payload is what a later approved publish (#223) authorizes, so an image must be
  // a CDN display URL and never an arbitrary host, an insecure scheme, or a provider navigation URL.
  it('refuses image URLs outside the Meta media CDN allowlist as InvalidParams', async () => {
    const rejected = [
      'https://evil.example/a.jpg',
      'http://scontent.fpdx1-1.fna.fbcdn.net/a.jpg',
      'https://fbcdn.net.evil.example/a.jpg',
      'https://notfbcdn.net/a.jpg',
      'https://cdninstagram.com.evil.example/a.jpg',
      'https://user:pass@fbcdn.net/a.jpg',
      'https://www.facebook.com/marketplace/create',
      'javascript:alert(1)'
    ];
    for (const image of rejected) {
      await expect(callTool(TOOL, { ...minimalArgs(), images: [image] })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    expect(isSellerImageUrl('https://scontent.fpdx1-1.fna.fbcdn.net/a.jpg')).toBe(true);
    expect(isSellerImageUrl('https://cdninstagram.com/a.jpg')).toBe(true);
    expect(isSellerImageUrl('https://FBcdn.NET/a.jpg')).toBe(true);
    expect(isSellerImageUrl(undefined)).toBe(false);
  });

  // A prospective currency is what a later approved publish (#223) authorizes, so a well-formed but
  // unsupported code stays rejected rather than canonicalized into the digest-bound payload (#222).
  it('refuses an ISO-4217-shaped but unsupported currency, while accepting supported codes case-insensitively', async () => {
    for (const currency of ['ABC', 'XYZ', 'ZZZ', 'XTS', 'XXX', 'AA']) {
      await expect(callTool(TOOL, { ...minimalArgs(), currency })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    for (const [input, canonical] of [['eur', 'EUR'], ['Cad', 'CAD'], ['JPY', 'JPY']] as const) {
      const output = await callTool(TOOL, { ...minimalArgs(), currency: input });
      expect((output.canonical_listing as Record<string, unknown>).currency).toBe(canonical);
    }

    expect(isIso4217Currency('USD')).toBe(true);
    expect(isIso4217Currency('EUR')).toBe(true);
    expect(isIso4217Currency('usd')).toBe(false);
    expect(isIso4217Currency('ABC')).toBe(false);
    expect(isIso4217Currency('XTS')).toBe(false);
    expect(isIso4217Currency('XXX')).toBe(false);
    expect(isIso4217Currency(undefined)).toBe(false);
  });

  it('accepts a null price as a legit free-or-unknown draft', async () => {
    const output = await callTool(TOOL, { ...minimalArgs(), price: null });
    expect(output.ok).toBe(true);
    expect((output.canonical_listing as Record<string, unknown>).price).toBeNull();
  });

  it('refuses a non-finite price at the handler', async () => {
    const call = captureHandler(new FixtureBackend());
    await expect(call({ id: 1, params: { name: TOOL, arguments: { ...minimalArgs(), price: Infinity } } }, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });
});

describe('marketplace_listing_prepare publish-claim refusal', () => {
  it('rejects a success object mutated to claim published, scheduled, or a live status', async () => {
    const genuine = await callTool(TOOL, minimalArgs());
    expect(listingPrepareSuccessSchema.safeParse(genuine).success).toBe(true);
    expect(listingPrepareSuccessSchema.safeParse({ ...genuine, published: true }).success).toBe(false);
    expect(listingPrepareSuccessSchema.safeParse({ ...genuine, scheduled: true }).success).toBe(false);
    expect(listingPrepareSuccessSchema.safeParse({ ...genuine, status: 'published' }).success).toBe(false);
  });
});

describe('marketplace_listing_prepare autonomy and side-effect freedom', () => {
  it('succeeds under a deny-all authorizer: the prepare risk class needs no grant', async () => {
    const output = await callTool(TOOL, minimalArgs(), new FixtureBackend());
    expect(output.ok).toBe(true);
  });

  it('makes no backend call: search and fetch may throw and prepare still returns ok', async () => {
    const hostile: MarketplaceBackend = {
      name: 'hostile',
      search: () => {
        throw new Error('search must never be consulted by listing_prepare');
      },
      fetch: () => {
        throw new Error('fetch must never be consulted by listing_prepare');
      }
    };
    const output = await callTool(TOOL, minimalArgs(), hostile);
    expect(output).toMatchObject({ ok: true, backend: 'hostile', status: 'draft', published: false, scheduled: false });
  });

  it('is advertised even when the backend omits every optional method', async () => {
    const bare = new FixtureBackend();
    for (const method of ['listSavedListings', 'getSellerReputation', 'listOwnListings'] as const) {
      Object.defineProperty(bare, method, { value: undefined, configurable: true });
    }
    const names = await withSession(async (client) => (await client.listTools()).tools.map(({ name }) => name), bare);
    expect(names).toContain(TOOL);
  });
});

describe('marketplace_listing_prepare digest scope', () => {
  it('digests the canonical payload, not the raw request arguments', async () => {
    const raw = { title: 'a  b', price: 5, currency: 'usd', location: ' c   d ' };
    const output = await callTool(TOOL, raw);

    const canonical = output.canonical_listing as Record<string, unknown>;
    const token = output.idempotency_token as string;
    expect(canonical.title).toBe('a b');
    expect(canonical.location).toBe('c d');
    expect(canonical.currency).toBe('USD');
    expect(output.subject_digest).toBe(subjectDigest({ idempotency_token: token, listing: canonical }));

    const rawListingDigest = subjectDigest({
      idempotency_token: token,
      listing: { status: 'draft', title: raw.title, price: raw.price, currency: raw.currency, location: raw.location, description: '', images: [] }
    });
    expect(output.subject_digest).not.toBe(rawListingDigest);
  });
});
