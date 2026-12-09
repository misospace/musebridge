import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { DenyAllAuthorizer } from '../src/authorization.js';
import { FixtureBackend, ProviderError, type MarketplaceBackend, type SellerReputationObservation } from '../src/backend.js';
import { FIXTURE_LISTINGS } from '../src/fixtures.js';
import { MAX_SELLER_FEEDBACK_LABELS, sellerReputationSchema, type SellerReputation } from '../src/domain.js';
import { registerMarketplaceTools } from '../src/tools.js';

const TOOL = 'marketplace_seller_info';
const canonicalUrl = (id: string) => `https://example.com/marketplace/listing/${id}`;
const bikeSeller = { id: 'fixture-seller-01', name: 'Fixture Seller' };

async function withSession<T>(
  action: (client: Client) => Promise<T>,
  primary: MarketplaceBackend = new FixtureBackend()
): Promise<T> {
  const server = new Server({ name: 'seller-info-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'seller-info-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, primary, { error: () => undefined }, { authorizer: new DenyAllAuthorizer() });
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

function expectFailureCode(output: Record<string, unknown>, code: string): void {
  expect(output.ok).toBe(false);
  expect((output.error as { code: string }).code).toBe(code);
}

type SellerInfoBehavior = NonNullable<MarketplaceBackend['getSellerReputation']>;

function syntheticBackend(behavior: SellerInfoBehavior): MarketplaceBackend {
  return { name: 'synthetic-seller', search: () => [], fetch: () => null, getSellerReputation: behavior };
}

function observation(overrides: Partial<SellerReputationObservation>): SellerReputationObservation {
  return {
    listing_id: 'fixture-bike-001',
    seller: bikeSeller,
    rating: 4.8,
    rating_count: 26,
    feedback: [{ label: 'Positive', count: 25 }, { label: 'Negative', count: 1 }],
    ...overrides
  };
}

function fixtureWithObservations(observations: readonly SellerReputationObservation[]): FixtureBackend {
  return new FixtureBackend(FIXTURE_LISTINGS, observations);
}

const reputation = (overrides: Partial<SellerReputation> = {}): SellerReputation => ({
  listing_id: 'fixture-bike-001',
  seller_name: 'Fixture Seller',
  rating: 4.8,
  rating_count: 26,
  feedback: [],
  ...overrides
});

describe('marketplace_seller_info over the fixture backend', () => {
  it('returns the full observation attributed to the listing seller by id', async () => {
    const output = await callTool(TOOL, { id: 'fixture-bike-001' });
    expect(output).toEqual({
      ok: true,
      backend: 'fixture',
      reputation: {
        listing_id: 'fixture-bike-001',
        seller_name: 'Fixture Seller',
        rating: 4.8,
        rating_count: 26,
        feedback: [{ label: 'Positive', count: 25 }, { label: 'Negative', count: 1 }]
      }
    });
  });

  it('resolves a URL input and reports the verified-empty observation without inventing a zero average', async () => {
    const output = await callTool(TOOL, { url: canonicalUrl('fixture-shelf-005') });
    expect(output).toEqual({
      ok: true,
      backend: 'fixture',
      reputation: {
        listing_id: 'fixture-shelf-005',
        seller_name: 'Example Seller',
        rating: null,
        rating_count: 0,
        feedback: []
      }
    });
  });

  it('matches URLs canonically: a fragment still resolves the listing', async () => {
    const output = await callTool(TOOL, { url: `${canonicalUrl('fixture-bike-001')}#details` });
    expect(output).toMatchObject({ ok: true, reputation: { listing_id: 'fixture-bike-001', rating: 4.8, rating_count: 26 } });
  });

  it('requires exactly one of id or url and rejects malformed ids as InvalidParams', async () => {
    await expect(callTool(TOOL, {})).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(callTool(TOOL, { id: 'fixture-bike-001', url: canonicalUrl('fixture-bike-001') })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    for (const id of ['', '_leading_underscore', 'has space', 'x'.repeat(129)]) {
      await expect(callTool(TOOL, { id })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    }
    await expect(callTool(TOOL, { url: 'not-a-url' })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it('reports NOT_FOUND for an unknown id, an unmatched URL, and a listing without a seller', async () => {
    expectFailureCode(await callTool(TOOL, { id: 'fixture-ghost-999' }), 'NOT_FOUND');
    expectFailureCode(await callTool(TOOL, { url: canonicalUrl('fixture-ghost-999') }), 'NOT_FOUND');
    expectFailureCode(await callTool(TOOL, { id: 'fixture-chair-002' }), 'NOT_FOUND');
  });

  it('reports NOT_FOUND for a listed seller with no observation rather than a fabricated zero', async () => {
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, new FixtureBackend(FIXTURE_LISTINGS, [])), 'NOT_FOUND');
  });

  it('is withheld when the primary backend lacks a seller-reputation read path', async () => {
    const primary = new FixtureBackend();
    Object.defineProperty(primary, 'getSellerReputation', { value: undefined, configurable: true });
    const names = await withSession(async (client) => (await client.listTools()).tools.map(({ name }) => name), primary);
    expect(names).not.toContain(TOOL);
    await expect(callTool(TOOL, { id: 'fixture-bike-001' }, primary)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Unknown tool: ${TOOL}`)
    });
  });
});

describe('marketplace_seller_info contradiction handling in the reference lookup', () => {
  it('refuses an observation attributed to a different seller id as UPSTREAM_ERROR', async () => {
    const backend = fixtureWithObservations([observation({ seller: { id: 'fixture-seller-99', name: 'Fixture Seller' } })]);
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, backend), 'UPSTREAM_ERROR');
  });

  it('refuses a name conflict on the same seller id as UPSTREAM_ERROR', async () => {
    const backend = fixtureWithObservations([observation({ seller: { id: 'fixture-seller-01', name: 'Someone Else' } })]);
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, backend), 'UPSTREAM_ERROR');
  });

  it('refuses ambiguous ratings between observations and dedupes identical ones', async () => {
    const ambiguous = fixtureWithObservations([observation({}), observation({ rating: 4.2 })]);
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, ambiguous), 'UPSTREAM_ERROR');

    const deduped = fixtureWithObservations([observation({}), observation({})]);
    const output = await callTool(TOOL, { id: 'fixture-bike-001' }, deduped);
    expect(output).toMatchObject({ ok: true, reputation: { rating: 4.8, rating_count: 26 } });
  });

  it('refuses a rating without a verified positive rating count as UPSTREAM_ERROR', async () => {
    for (const rating_count of [0, null]) {
      const backend = fixtureWithObservations([observation({ rating: 4.7, rating_count })]);
      expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, backend), 'UPSTREAM_ERROR');
    }
  });

  it('refuses feedback attributes beside a verified zero count as UPSTREAM_ERROR', async () => {
    const backend = fixtureWithObservations([observation({ rating: null, rating_count: 0, feedback: [{ label: 'Positive', count: 3 }] })]);
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, backend), 'UPSTREAM_ERROR');
  });

  it('refuses an out-of-scale rating as UPSTREAM_ERROR rather than reinterpret it', async () => {
    const backend = fixtureWithObservations([observation({ rating: 97, rating_count: 10 })]);
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, backend), 'UPSTREAM_ERROR');
  });
});

describe('marketplace_seller_info dispatch passthrough and guards', () => {
  it('passes a backend reputation through untouched under the backend name', async () => {
    const returned = reputation();
    const output = await callTool(TOOL, { id: 'fixture-bike-001' }, syntheticBackend(() => returned));
    expect(output).toEqual({ ok: true, backend: 'synthetic-seller', reputation: returned });
  });

  it('refuses an id request answered for a different listing as INTERNAL_ERROR', async () => {
    const output = await callTool(TOOL, { id: 'fixture-bike-001' }, syntheticBackend(() => reputation({ listing_id: 'fixture-chair-002' })));
    expectFailureCode(output, 'INTERNAL_ERROR');
  });

  it('checks no listing echo for a URL input: canonicalization belongs to the backend', async () => {
    const returned = reputation({ listing_id: 'fixture-chair-002' });
    const output = await callTool(TOOL, { url: canonicalUrl('fixture-bike-001') }, syntheticBackend(() => returned));
    expect(output).toEqual({ ok: true, backend: 'synthetic-seller', reputation: returned });
  });

  it('refuses an injected backend publishing feedback beside a verified zero count as INTERNAL_ERROR', async () => {
    // The exact cross-backend gap: the fixture lookup rejects this observation as a contradiction
    // (see the fixture-path test above); an injected backend must not be able to publish it.
    const contradictory = reputation({ rating: null, rating_count: 0, feedback: [{ label: 'Positive', count: 3 }] });
    expectFailureCode(await callTool(TOOL, { id: 'fixture-bike-001' }, syntheticBackend(() => contradictory)), 'INTERNAL_ERROR');
  });

  it('maps session and challenge ProviderErrors to their exact typed codes', async () => {
    for (const code of ['AUTH_EXPIRED', 'CAPTCHA_REQUIRED', 'RATE_LIMITED'] as const) {
      const output = await callTool(
        TOOL,
        { id: 'fixture-bike-001' },
        syntheticBackend(() => {
          throw new ProviderError(code, 'The seller-reputation read was refused by the provider.');
        })
      );
      expectFailureCode(output, code);
    }
  });

  it('maps a null backend result to the NOT_FOUND envelope', async () => {
    const output = await callTool(TOOL, { id: 'fixture-bike-001' }, syntheticBackend(() => null));
    expectFailureCode(output, 'NOT_FOUND');
  });
});

describe('sellerReputationSchema contract', () => {
  it('publishes a rating only beside a verified positive rating count', () => {
    expect(sellerReputationSchema.safeParse(reputation({ rating_count: null })).success).toBe(false);
    expect(sellerReputationSchema.safeParse(reputation({ rating_count: 0 })).success).toBe(false);
    expect(sellerReputationSchema.safeParse(reputation({ rating_count: 1 })).success).toBe(true);
    expect(sellerReputationSchema.safeParse(reputation({ rating: null, rating_count: null })).success).toBe(true);
  });

  it('rejects non-empty feedback beside a verified-empty rating count, mirroring the fixture', () => {
    const feedback = [{ label: 'Positive', count: 3 }];
    expect(sellerReputationSchema.safeParse(reputation({ rating: null, rating_count: 0, feedback })).success).toBe(false);
    // An unobserved (null) count with feedback is not the verified-empty contradiction, and a zero
    // count with no feedback is the legitimate verified-empty reputation.
    expect(sellerReputationSchema.safeParse(reputation({ rating: null, rating_count: null, feedback })).success).toBe(true);
    expect(sellerReputationSchema.safeParse(reputation({ rating: null, rating_count: 0, feedback: [] })).success).toBe(true);
  });

  it('pins the rating to the 0-to-5 scale', () => {
    for (const rating of [5, 0]) {
      expect(sellerReputationSchema.safeParse(reputation({ rating })).success).toBe(true);
    }
    for (const rating of [5.1, -0.1, 97]) {
      expect(sellerReputationSchema.safeParse(reputation({ rating })).success).toBe(false);
    }
  });

  it('bounds feedback labels and keeps counts nullable', () => {
    const labels = (count: number) => Array.from({ length: count }, (_, index) => ({ label: `Label ${index}`, count: null }));
    expect(sellerReputationSchema.safeParse(reputation({ feedback: labels(MAX_SELLER_FEEDBACK_LABELS + 1) })).success).toBe(false);
    expect(sellerReputationSchema.safeParse(reputation({ feedback: labels(MAX_SELLER_FEEDBACK_LABELS) })).success).toBe(true);
    expect(sellerReputationSchema.safeParse(reputation({ rating: null, rating_count: null, feedback: [{ label: 'Positive', count: null }] })).success).toBe(true);
  });

  it('rejects unknown keys on the reputation object', () => {
    expect(sellerReputationSchema.safeParse({ ...reputation(), seller_url: 'https://example.com/sellers/x' }).success).toBe(false);
  });
});

type CallToolHandler = (
  request: { id?: unknown; params: { name: string; arguments?: Record<string, unknown> } },
  extra: { signal: AbortSignal }
) => Promise<unknown>;

function captureHandler(primary: MarketplaceBackend): CallToolHandler {
  let call: CallToolHandler | undefined;
  const server = {
    registerCapabilities: () => undefined,
    setRequestHandler: (schema: unknown, handler: (...args: unknown[]) => unknown) => {
      if (schema === CallToolRequestSchema) call = handler as unknown as CallToolHandler;
    }
  };
  registerMarketplaceTools(server as unknown as McpServer, primary, { error: vi.fn() }, { authorizer: new DenyAllAuthorizer() });
  if (!call) throw new Error('registerMarketplaceTools did not register a CallTool handler');
  return call;
}

describe('marketplace_seller_info cancellation', () => {
  it('surfaces an aborted MCP request as a rejected call, not a failure payload', async () => {
    const controller = new AbortController();
    const call = captureHandler(syntheticBackend((_input, signal) =>
      new Promise<SellerReputation>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('Backend operation aborted')), { once: true });
      })
    ));
    const pending = call({ id: 1, params: { name: TOOL, arguments: { id: 'fixture-bike-001' } } }, { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error('caller cancelled the seller-reputation read'));
    await expect(pending).rejects.toThrow('caller cancelled the seller-reputation read');
  });
});
