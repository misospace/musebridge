import { createHmac } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { FIXTURE_CONVERSATIONS, FIXTURE_EVENTS, FIXTURE_LISTINGS, FIXTURE_OFFERS } from '../src/fixtures.js';
import type { ConversationBackend, EventsBackend, MarketplaceBackend, ShoppingBackend } from '../src/backend.js';
import { parseEbayMarketplaceId } from '../src/ebay-market.js';
import { BrowserSessionManager } from '../src/browser.js';
import { FACEBOOK_MESSENGER_INBOX_PATH } from '../src/facebook.js';
import { ProviderError } from '../src/index.js';
import { facebookCredentialsFromEnv } from '../src/facebook-login.js';
import { createMarketplaceService, type MarketplaceService, parseBackendKind, parseBackendTimeout, parseEventsBackendKind, parseLoginWaitMs, parseMessengerEnabled, parseMessengerProbeOnly, parseShoppingBackendKind, parseThreadsBackendKind, parseThreadsLiveValidated } from '../src/service.js';
import { REAUTH_LEASE_DEFAULT_MS, REAUTH_LEASE_MAX_MS } from '../src/reauth.js';
import * as packageEntry from '../src/index.js';
import { runBackendOperation } from '../src/tools.js';
import { MAX_LISTING_DESCRIPTION_LENGTH, MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH, SCHEMA_VERSION, SERVICE_VERSION, threadsListInputSchema, threadReadInputSchema } from '../src/domain.js';
import { FakeReauthRuntime } from './helpers/fake-reauth-runtime.js';
import { UnverifiedGrantAuthorizer } from './helpers/unverified-grant-authorizer.js';
import { symlinkOrSkip } from './helpers/symlink-or-skip.js';
import { browserAvailable } from './helpers/browser-availability.js';
import { InMemoryGrantConsumptionStore } from '../src/grant-state.js';
import { canonicalActionInput, type ActionRequest, type ApprovalGrant, type SignedGrantEnvelope } from '../src/authorization.js';

it('reports the version from the service package metadata', async () => {
  const manifest = z.object({ version: z.string().min(1) }).parse(
    JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  );
  expect(SERVICE_VERSION).toBe(manifest.version);
});

it('validates the Messenger probe-only switch without silently enabling login on a typo', () => {
  expect(parseMessengerProbeOnly(undefined)).toBe(false);
  expect(parseMessengerProbeOnly('0')).toBe(false);
  expect(parseMessengerProbeOnly('1')).toBe(true);
  for (const invalid of ['', 'true', 'yes', '2']) {
    expect(() => parseMessengerProbeOnly(invalid)).toThrow(RangeError);
  }
});

let service: MarketplaceService;
let baseUrl: string;
const originalFetch = globalThis.fetch;
const clients: Client[] = [];
let reauthTargetUrl = 'https://www.facebook.com/marketplace/';
let syntheticReauthServer: ReturnType<typeof createHttpServer>;

beforeAll(async () => {
  syntheticReauthServer = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html><body>fixture</body></html>');
  });
  await new Promise<void>((resolve, reject) => {
    syntheticReauthServer.once('error', reject);
    syntheticReauthServer.listen(0, '127.0.0.1', resolve);
  });
  const address = syntheticReauthServer.address();
  if (!address || typeof address === 'string') throw new Error('Expected synthetic reauth TCP address');
  reauthTargetUrl = `http://127.0.0.1:${address.port}/marketplace`;
});

afterAll(async () => {
  if (!syntheticReauthServer?.listening) return;
  syntheticReauthServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => syntheticReauthServer.close((error) => error ? reject(error) : resolve()));
});

async function startService(backend?: MarketplaceBackend): Promise<void> {
  service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, ...(backend ? { backend } : {}) });
  await packageEntry.listen(service);
  const address = service.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function connectClient(): Promise<Client> {
  const client = new Client({ name: 'marketplace-fixture-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
  return client;
}

async function rpc(method: string, params: unknown, id = 91): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  return { status: response.status, body: await response.json() };
}

async function rawCall(name: string, argumentsValue?: unknown): Promise<{ status: number; body: any }> {
  const params: Record<string, unknown> = { name };
  if (argumentsValue !== undefined) params.arguments = argumentsValue;
  return rpc('tools/call', params);
}

function structured(result: unknown): any {
  const parsed = CallToolResultSchema.parse(result);
  expect(parsed.structuredContent).toBeDefined();
  return parsed.structuredContent;
}

beforeEach(async () => startService());
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  if (service) await service.close();
  vi.unstubAllEnvs();
});

describe('fixture MCP service', () => {
  it('validates conversation inputs and applies the default thread limit', () => {
    expect(threadsListInputSchema.parse({})).toEqual({ limit: 10 });
    expect(threadsListInputSchema.parse({ limit: 20 })).toEqual({ limit: 20 });
    expect(threadsListInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(threadsListInputSchema.safeParse({ limit: 21 }).success).toBe(false);
    expect(threadReadInputSchema.safeParse({ thread_id: 'thread-1.ok_2' }).success).toBe(true);
    expect(threadReadInputSchema.safeParse({ thread_id: 'thread/1' }).success).toBe(false);
    expect(threadReadInputSchema.safeParse({ thread_id: 'éclair' }).success).toBe(false);
  });

  it.skipIf(!browserAvailable)('serves the reauth console endpoints end-to-end on loopback', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileDir = mkdtempSync(join(tmpdir(), 'marketplace-service-reauth-'));
    const runtime = new FakeReauthRuntime();
    await startServiceWith({ name: 'reauth-service', search: () => [], fetch: () => null }, { error: vi.fn() }, undefined, undefined, {
      browserProfileDir: join(profileDir, 'profile'),
      reauthRuntime: runtime,
      reauthAdminPort: 0,
      reauthViewerPort: 0,
      reauthTargetUrl
    });
    try {
      const adminAddress = service.admin.address();
      if (!adminAddress || typeof adminAddress === 'string') throw new Error('Expected admin TCP address');
      expect(service.admin.host).toBe('127.0.0.1');
      expect(adminAddress.address).toBe('127.0.0.1');
      const adminUrl = `http://127.0.0.1:${adminAddress.port}`;
      const statusResponse = await fetch(`${adminUrl}/reauth/status`);
      expect(statusResponse.status).toBe(200);
      expect(statusResponse.headers.get('cache-control')).toBe('no-store');
      expect(await statusResponse.json()).toEqual({ phase: 'idle', lease: null, expiresAt: null, remainingMs: null });

      const startResponse = await fetch(`${adminUrl}/reauth/start`, { method: 'POST' });
      const started = await startResponse.json() as { phase: string; lease: { id: string; startedAt: string; expiresAt: string; consoleUrl: string; viewerPort: number }; expiresAt: string; remainingMs: number };
      expect(startResponse.status).toBe(200);
      expect(started).toMatchObject({
        phase: 'active',
        expiresAt: started.lease.expiresAt,
        remainingMs: expect.any(Number),
        lease: {
          id: expect.any(String),
          startedAt: expect.any(String),
          expiresAt: expect.any(String),
          consoleUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/vnc\.html\?/),
          viewerPort: expect.any(Number)
        }
      });
      const consoleUrl = new URL(started.lease.consoleUrl);
      expect(consoleUrl.hash).toMatch(/^#password=.+/);

      const stopResponse = await fetch(`${adminUrl}/reauth/stop`, { method: 'POST' });
      expect(stopResponse.status).toBe(200);
      expect(await stopResponse.json()).toEqual({ phase: 'idle', lease: null, expiresAt: null, remainingMs: null });
    } finally {
      await service.close();
      await runtime.stopAll();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!browserAvailable)('bounds a stalled interactive context close during service shutdown', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileDir = mkdtempSync(join(tmpdir(), 'marketplace-service-reauth-stalled-close-'));
    const browserProfileDir = join(profileDir, 'profile');
    const logger = { error: vi.fn() };
    const browser = new BrowserSessionManager({ profileDir: browserProfileDir, settleTimeoutMs: 200, launchTimeoutMs: 5_000, logger });
    const runtime = new FakeReauthRuntime();
    await startServiceWith({ name: 'reauth-stalled-close', search: () => [], fetch: () => null }, logger, undefined, browser, {
      browserProfileDir,
      reauthRuntime: runtime,
      reauthAdminPort: 0,
      reauthViewerPort: 0,
      reauthTargetUrl
    });
    try {
      const firstLease = await service.reauth.start();
      const context = service.browser.interactiveContext();
      expect(context).toBeDefined();
      const owner = context?.browser();
      expect(owner).not.toBeNull();
      if (context) context.close = () => new Promise<void>(() => undefined);

      const startedAt = Date.now();
      await expectCompletesWithin(service.close(), 3_000);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(service.reauth.status()).toMatchObject({ phase: 'idle', lease: null });
      expect(service.browser.getInfo()).toMatchObject({ status: 'browser_unavailable', browserStarted: false });
      expect(service.browser.getInfo().interactive).not.toBe(true);
      expect(service.browser.interactiveContext()).toBeUndefined();
      expect(owner?.isConnected()).toBe(false);
      expect(logger.error).toHaveBeenCalledWith('Interactive browser context did not close within the configured timeout');
      expect(runtime.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);

      await expect(service.reauth.start()).rejects.toThrow('Browser session is closed');
      expect(service.reauth.status()).toMatchObject({ phase: 'idle', lease: null });
      expect(firstLease.id).toBeTruthy();

      const nextRuntime = new FakeReauthRuntime();
      await startServiceWith({ name: 'reauth-after-shutdown', search: () => [], fetch: () => null }, logger, undefined, undefined, {
        browserProfileDir,
        reauthRuntime: nextRuntime,
        reauthAdminPort: 0,
        reauthViewerPort: 0,
        reauthTargetUrl
      });
      const nextLease = await service.reauth.start();
      expect(nextLease.id).not.toBe(firstLease.id);
      expect(service.reauth.status()).toMatchObject({ phase: 'active', lease: { id: nextLease.id } });
      await service.reauth.stop();
      expect(service.reauth.status()).toMatchObject({ phase: 'idle', lease: null });
      await nextRuntime.stopAll();
    } finally {
      await service.close();
      await runtime.stopAll();
      rmSync(profileDir, { recursive: true, force: true });
    }
  }, 10_000);

  it.skipIf(!browserAvailable)('closes an active reauth lease and releases the profile during service shutdown', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileDir = mkdtempSync(join(tmpdir(), 'marketplace-service-reauth-close-'));
    const runtime = new FakeReauthRuntime();
    await startServiceWith({ name: 'reauth-close', search: () => [], fetch: () => null }, { error: vi.fn() }, undefined, undefined, {
      browserProfileDir: join(profileDir, 'profile'),
      reauthRuntime: runtime,
      reauthAdminPort: 0,
      reauthViewerPort: 0,
      reauthTargetUrl
    });
    try {
      await service.reauth.start();
      const pids = runtime.children.map(({ pid }) => pid);
      expect(pids.length).toBeGreaterThan(0);
      const interactiveContext = service.browser.interactiveContext();
      expect(interactiveContext).toBeDefined();
      await service.close();
      expect(service.reauth.status()).toMatchObject({ phase: 'idle', lease: null });
      expect(service.browser.interactiveContext()).toBeUndefined();
      expect(service.browser.getInfo()).toMatchObject({
        status: 'browser_unavailable',
        browserStarted: false,
        profileDir: join(profileDir, 'profile')
      });
      expect(interactiveContext?.isClosed()).toBe(true);
      expect(runtime.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true);
      expect(pids.every((pid) => pid !== undefined && !isPidAlive(pid))).toBe(true);
    } finally {
      await service.close();
      await runtime.stopAll();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!browserAvailable)('keeps the MCP session assessment unknown throughout and after reauth', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileDir = mkdtempSync(join(tmpdir(), 'marketplace-service-reauth-status-'));
    const runtime = new FakeReauthRuntime();
    await startServiceWith({ name: 'reauth-status', search: () => [], fetch: () => null }, { error: vi.fn() }, undefined, undefined, {
      browserProfileDir: join(profileDir, 'profile'),
      reauthRuntime: runtime,
      reauthAdminPort: 0,
      reauthViewerPort: 0,
      reauthTargetUrl
    });
    try {
      const client = await connectClient();
      await service.reauth.start();
      const activeStatus = structured(await client.callTool({ name: 'marketplace_status', arguments: {} }));
      expect(activeStatus.facebook_session.status).toBe('session_unknown');
      await service.reauth.stop();
      const stoppedStatus = structured(await client.callTool({ name: 'marketplace_status', arguments: {} }));
      expect(stoppedStatus.facebook_session.status).toBe('session_unknown');
    } finally {
      await service.close();
      await runtime.stopAll();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('fails listen and closes both listeners when the admin port is occupied', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const occupied = createHttpServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(0, '127.0.0.1', resolve);
    });
    const address = occupied.address();
    if (!address || typeof address === 'string') throw new Error('Expected occupied TCP address');
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: address.port });
    try {
      await expect(packageEntry.listen(service)).rejects.toThrow();
      expect(service.server.listening).toBe(false);
      expect(service.admin.address()).toBeNull();
    } finally {
      await service.close();
      await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('supports SDK initialize, list tools, calls, and validates declared schemas', async () => {
    const client = await connectClient();
    expect(client.getServerVersion()).toEqual({ name: 'marketplace', version: SERVICE_VERSION });
    const tools = await client.listTools();
    expect(tools.tools.map(({ name }) => name)).toEqual([
      'marketplace_search', 'marketplace_fetch', 'marketplace_saved_listings', 'marketplace_seller_info', 'marketplace_my_listings', 'marketplace_listing_prepare', 'marketplace_listing_publish', 'marketplace_listing_edit', 'marketplace_listing_mark_sold', 'marketplace_listing_remove', 'marketplace_status', 'shopping_search', 'shopping_fetch', 'events_search', 'events_fetch', 'messenger_threads_list', 'messenger_thread_read', 'messenger_prepare', 'messenger_send', 'consumer_threads_list', 'consumer_threads_search', 'threads_posts_list', 'threads_replies_list', 'threads_mentions_list', 'threads_profile_get'
    ]);
    expect(tools.tools.map(({ description }) => description)).toEqual([
      'Search marketplace listings. Read-only. Each result is one bounded observed window, never the provider catalog: coverage reports the observed card count, whether the window was truncated by a scan/output limit or dropped a valid card, and whether the provider confirmed the set was exhausted — completeness is never claimed just because fewer than the limit were returned. Optional filters (conditions, max_age_days, delivery, sort) apply to that observed window only, never to the whole-market search or the provider ranking. The result reports which requested dimensions were applied and which this backend cannot observe. A filter never matches a listing whose fact was not observed, and no filter adds a provider request or a provider-side parameter.',
      'Fetch one marketplace listing by ID or canonical URL. Does not fetch remote URLs.',
      'List the listings saved by the account behind the configured marketplace backend. Read-only: saving and unsaving are outside this tool. Results are one bounded page with truthful coverage — next_cursor appears only when a safe continuation exists, coverage says whether the provider set was exhausted, and a saved bookmark whose record cannot be read is named in unavailable_ids instead of vanishing. Registered only when the configured backend implements a validated saved-listings read path; no page navigation to a caller-supplied URL is ever performed.',
      'Look up bounded seller reputation for one marketplace listing by ID or canonical URL: rating on a pinned 0-5 scale, rating count, and feedback attributes, all attributed to that listing\'s own seller. Read-only and data-minimized: nulls distinguish unobserved from verified-empty, and there is no profile URL, contact field, people search, or inferred trust score. Registered only when the configured backend implements a validated seller-reputation read path; a caller-supplied URL is resolved to its item id and never fetched from the supplied origin.',
      'List the operator\'s OWN marketplace listings — the seller-management surface — as one bounded page. Read-only: it performs no provider write and saves nothing. Each listing carries a seller-facing status (active, pending, sold, or draft); an optional status filter narrows the set; the page echoes the owning account identity, the observed set size, and a sha-256 digest of the returned window, and offers a safe continuation cursor with truthful coverage. Registered only when the configured backend implements a validated own-listings read path; the live seller surface is unvalidated, so the fixture backend is the reference implementation.',
      'Validate and canonicalize a prospective marketplace listing entirely locally and return the canonical payload with its authorization digest. Makes no provider call and needs no approval, but grants no approval and never publishes or schedules anything: the result is always status draft, published false, scheduled false. Text is trimmed and whitespace-collapsed, currency is upper-cased to a supported ISO 4217 code, and no image is fetched. A later approved publish would be authorized against the returned subject_digest.',
      'Publish one previously prepared marketplace listing, authorized by a single-use approval grant bound to the exact prepared payload. This is a real external write: it submits the canonical_listing and idempotency_token returned by marketplace_listing_prepare unchanged, adding or resolving no field after authorization, and is registered only when the configured backend implements both a validated provider create path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed publish (canonical listing id and URL) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original create instead of a second publish. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing publishes autonomously.',
      'Edit one of the operator\'s OWN marketplace listings, authorized by a single-use approval grant bound to the exact edit payload: the listing id, the explicit edit operation marker, the expected current state — status and updated_at read from marketplace_my_listings, plus the old photo set whenever the photo set changes (that read carries no images, so the caller declares the set currently on the listing and the backend re-verifies it) — and the explicitly changed fields only — omitted fields keep their current values, and a new photo set replaces the old set whole, never appending. This is a real external write and a separate action from marketplace_listing_publish: a publish approval can never authorize an edit, and an edit never changes the listing status. The backend verifies the listing is still in the operator\'s own set and its current state still matches the expectation before applying anything, so a stale expectation fails closed with nothing applied. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed edit (the updated record) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing edits autonomously.',
      'Mark one active marketplace listing as sold, authorized by a single-use approval grant bound to the exact listing and idempotency token. This is a real external write: it transitions the listing status from active to sold, and is registered only when the configured backend implements both a validated provider status-transition path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed transition (canonical listing id) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original transition instead of a second mark-sold. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing marks sold autonomously.',
      'Permanently remove one marketplace listing, authorized by a single-use approval grant bound to the exact listing and idempotency token. This is a real external write and a permanent deletion — distinct from the mark-sold transition, which only changes a listing\'s status — and is registered only when the configured backend implements both a validated provider removal path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed removal (canonical listing id) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original removal instead of a second delete. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing removes autonomously.',
      'Report service and schema versions, the configured backend name, and the per-surface Facebook session state (marketplace and messenger).',
      'Search one configured shopping source for products with prices, availability, and provenance. Read-only.',
      'Fetch one product offer by canonical ID or URL from the configured shopping source. Read-only.',
      'Search one configured events source for read-only availability: on-sale status, date/time, price ranges, and venue. Filter by city, country, state or province, and classification; sort by date or relevance; page through results with validated coverage. Read-only.',
      "Fetch one event's read-only availability by canonical ID or URL from the configured events source. Read-only.",
      'List recent seller conversation threads from the Facebook Marketplace inbox. Read-only.',
      'Read the messages of one marketplace conversation thread by ID. Read-only, but opening the thread marks it "Seen" for the other participant.',
      'Draft one seller reply for a conversation thread and return the exact send payload with its authorization digest. Sends nothing and grants no approval, but opening the thread marks it "Seen" for the other participant.',
      'Send one approval-grant-bound message into a conversation thread. Requires a single-use signed approval grant. Delivery is confirmed by reading the thread for the idempotency token; unconfirmed sends are reported as unknown and are never resent.',
      'List recent personal Messenger conversations from the Facebook homepage header chats menu. Loads the Facebook homepage and opens the Messenger menu once; by design it never opens a conversation. If the load unexpectedly navigates into one, the call aborts and whether a read receipt was emitted in that case is unknown. The load may clear your own unread badge. Results cover only the observed recent menu window, not full history.',
      'Search recent personal Messenger conversations by matching a query in memory against provider-supplied participant labels and message snippets; the query is never typed into Facebook. One homepage load and menu open per call; by design it never opens a conversation — if the load unexpectedly navigates into one, the call aborts and whether a read receipt was emitted in that case is unknown. The load may clear your own unread badge. Results cover only the observed recent menu window: an empty result means no match in that window, not that a conversation does not exist.',
      'List the operator\'s own published Threads posts via the official Threads Graph API. Read-only; no DMs, no saved items, no keyword search, no external profile discovery.',
      'List the public reply tree for one verified Threads media (post) id via the official Threads Graph API. Read-only.', 'List public Threads posts by other profiles that mentioned the operator via the official Threads Graph API. Read-only; posts by private users are never returned, and before the mentions permission is approved only mentions by app testers appear.',
      'Read the configured operator account\'s own Threads profile via the official Threads Graph API. Read-only; no caller-selected account, no external profile discovery.'
    ]);
    for (const tool of tools.tools) {
      expect(tool.outputSchema).toBeDefined();
      expect(tool.outputSchema?.type).toBe('object');
    }
    const searchSchema = tools.tools.find(({ name }) => name === 'marketplace_search')?.inputSchema;
    expect(searchSchema?.required).toEqual(expect.arrayContaining(['query', 'location']));
    const searchQuerySchema = searchSchema?.properties?.query;
    expect(searchQuerySchema).toBeDefined();
    const fetchSchema = tools.tools.find(({ name }) => name === 'marketplace_fetch')?.inputSchema;
    expect(fetchSchema?.oneOf).toHaveLength(2);
    expect(fetchSchema?.properties?.url).toMatchObject({ format: 'uri', maxLength: 2048, pattern: expect.any(String) });
    expect(searchQuerySchema).toMatchObject({ pattern: '\\S' });
    const searchOutputSchema: unknown = tools.tools.find(({ name }) => name === 'marketplace_search')?.outputSchema;
    const anyOf = isRecord(searchOutputSchema) && Array.isArray(searchOutputSchema.anyOf) ? searchOutputSchema.anyOf : [];
    const successSchema = anyOf[0];
    const failureSchema = anyOf[1];
    const successProperties = isRecord(successSchema) ? successSchema.properties : undefined;
    const failureProperties = isRecord(failureSchema) ? failureSchema.properties : undefined;
    expect(successProperties).toBeDefined();
    expect(failureProperties).toBeDefined();
    expect(isRecord(successProperties) ? successProperties.ok : undefined).toMatchObject({ const: true });
    expect(isRecord(failureProperties) ? failureProperties.ok : undefined).toMatchObject({ const: false });
    const serializedSearchOutputSchema = JSON.stringify(searchOutputSchema);
    expect(serializedSearchOutputSchema).toContain('"images"');
    expect(serializedSearchOutputSchema).not.toContain('"image_urls"');
    expect(serializedSearchOutputSchema).toContain('"posted_at"');
    expect(serializedSearchOutputSchema).toContain('"updated_at"');
    expect(serializedSearchOutputSchema).toContain('"seller"');
    // The description length bounds must be visible in the advertised JSON Schema, not only
    // enforced at parse time: search advertises the 280 preview bound, fetch the wider cap.
    const searchListingItems = isRecord(successProperties) && isRecord(successProperties.listings)
      ? successProperties.listings.items
      : undefined;
    const searchListingProperties = isRecord(searchListingItems) ? searchListingItems.properties : undefined;
    expect(isRecord(searchListingProperties) ? searchListingProperties.description : undefined)
      .toMatchObject({ type: 'string', maxLength: MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH });
    // The currency pin is advertised, not only enforced at parse time (#315).
    expect(isRecord(searchListingProperties) ? searchListingProperties.currency : undefined)
      .toMatchObject({ type: 'string', pattern: '^[A-Z]{3}$' });
    const fetchOutputSchema: unknown = tools.tools.find(({ name }) => name === 'marketplace_fetch')?.outputSchema;
    const fetchSuccessProperties = isRecord(fetchOutputSchema) && Array.isArray(fetchOutputSchema.anyOf) && isRecord(fetchOutputSchema.anyOf[0])
      ? fetchOutputSchema.anyOf[0].properties
      : undefined;
    const fetchListingProperties = isRecord(fetchSuccessProperties) && isRecord(fetchSuccessProperties.listing)
      ? fetchSuccessProperties.listing.properties
      : undefined;
    expect(isRecord(fetchListingProperties) ? fetchListingProperties.description : undefined)
      .toMatchObject({ type: 'string', maxLength: MAX_LISTING_DESCRIPTION_LENGTH });
    expect(isRecord(fetchListingProperties) ? fetchListingProperties.currency : undefined)
      .toMatchObject({ type: 'string', pattern: '^[A-Z]{3}$' });
    const result = await client.callTool({ name: 'marketplace_search', arguments: { query: 'BIKE', location: 'portland' } });
    const output = structured(result);
    expect(output.backend).toBe('fixture');
    expect(output.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-bike-001']);
    const threads = structured(await client.callTool({ name: 'messenger_threads_list' }));
    expect(threads.backend).toBe('fixture');
    expect(threads.threads.map((thread: { thread_id: string }) => thread.thread_id)).toEqual(['t-synth-0001', 't-synth-0002', 't-synth-0003']);
    expect(threads.threads[0].item_id).toBe('fixture-bike-001');
    expect(threads.truncated).toBe(false);
    // The fixture holds three conversations, so a limit of one is a bounded window that says so (#151).
    expect(structured(await client.callTool({ name: 'messenger_threads_list', arguments: { limit: 1 } }))).toMatchObject({
      threads: [{ thread_id: 't-synth-0001' }],
      truncated: true
    });
    const thread = structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: 't-synth-0001' } }));
    expect(thread.messages).toHaveLength(3);
    expect(thread.messages[0].sender).toBe('other');
    expect(thread.coverage).toEqual({ window: 'tail', scanned_rows: 3, truncated: false });
    expect(structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: 't-synth-missing' } }))).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'No conversation thread matched the supplied identifier.' }
    });
    const shopping = structured(await client.callTool({ name: 'shopping_search', arguments: { query: 'solar' } }));
    expect(shopping.backend).toBe('fixture');
    expect(shopping.offers.map((offer: { id: string }) => offer.id)).toEqual(['synth-solar-001', 'synth-panel-004']);
    expect(structured(await client.callTool({ name: 'shopping_fetch', arguments: { id: 'synth-meter-003' } })).offer)
      .toEqual(FIXTURE_OFFERS[2]);
    expect(structured(await client.callTool({ name: 'shopping_fetch', arguments: { url: 'https://www.example.com/ebay/item/synth-battery-002#details' } })).offer)
      .toEqual(FIXTURE_OFFERS[1]);
    expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).shopping_backend).toBe('fixture');
    expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).events_backend).toBe('fixture');
    expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).threads_backend).toBe('fixture');
    expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).capabilities).toEqual([
      { surface: 'marketplace', provider: 'facebook', backend: 'fixture' },
      { surface: 'shopping', provider: 'ebay', backend: 'fixture' },
      { surface: 'messenger', provider: 'facebook', backend: 'fixture' },
      // The experimental mautrix-meta boundary is never wired by default (#195): the capability
      // is reported with a null backend, distinct from an absent row.
      { surface: 'messenger_meta', provider: 'facebook', backend: null },
      { surface: 'events', provider: 'ticketmaster', backend: 'fixture' },
      { surface: 'social', provider: 'threads', backend: 'fixture' }
    ]);
    expect(z.toJSONSchema(z.object({ value: z.string() })).type).toBe('object');
  });

  it('pairs every advertised tool with the output schema its handler validates (#91)', async () => {
    // One real Client round trip per advertised tool. callTool validates the returned structured
    // content against the outputSchema listTools advertised, so this catches drift in both
    // directions: an advertised schema the handler does not emit, and a handler that parsed its
    // result with an unrelated tool's schema.
    // messenger_send, marketplace_listing_publish, marketplace_listing_mark_sold, and
    // marketplace_listing_remove are excluded on purpose: all are write-class and require a
    // single-use HMAC approval grant, so the default deny-all authorizer refuses them, and that
    // refusal path parses against the shared runtimeFailureSchema instead of their own output
    // schemas. Their grant-bound success paths are covered in the dedicated write-tool test files.
    const minimalArguments: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }> = [
      { name: 'marketplace_search', arguments: { query: 'BIKE', location: 'portland' } },
      { name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } },
      { name: 'marketplace_saved_listings', arguments: {} },
      { name: 'marketplace_seller_info', arguments: { id: 'fixture-bike-001' } },
      { name: 'marketplace_my_listings', arguments: {} },
      { name: 'marketplace_listing_prepare', arguments: { title: 'SYNTHETIC  kayak ', price: 120, currency: 'usd', location: 'Bend, OR' } },
      { name: 'marketplace_status', arguments: {} },
      { name: 'shopping_search', arguments: { query: 'solar' } },
      { name: 'shopping_fetch', arguments: { id: 'synth-meter-003' } },
      { name: 'events_search', arguments: { query: 'jazz' } },
      { name: 'events_fetch', arguments: { id: 'synth-event-001' } },
      { name: 'messenger_threads_list', arguments: {} },
      { name: 'messenger_thread_read', arguments: { thread_id: 't-synth-0001' } },
      { name: 'messenger_prepare', arguments: { thread_id: 't-synth-0001', message: 'Is the bike still available?' } },
      { name: 'consumer_threads_list', arguments: {} },
      { name: 'consumer_threads_search', arguments: { query: 'bike' } },
      { name: 'threads_posts_list', arguments: {} },
    { name: 'threads_replies_list', arguments: { media_id: 'synth-thread-001' } },
    { name: 'threads_mentions_list', arguments: {} },
    { name: 'threads_profile_get', arguments: {} }
  ];
    const client = await connectClient();
    const advertised = await client.listTools();
    const coveredNames = advertised.tools.map(({ name }) => name).filter((name) => name !== 'messenger_send' && name !== 'marketplace_listing_publish' && name !== 'marketplace_listing_edit' && name !== 'marketplace_listing_mark_sold' && name !== 'marketplace_listing_remove').sort();
    expect(coveredNames).toEqual(minimalArguments.map(({ name }) => name).sort());
    for (const { name, arguments: args } of minimalArguments) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name} returned an error result`).toBe(false);
      expect(structured(result).ok, `${name} did not report ok: true`).toBe(true);
    }
    // Per-tool identity: a copy-paste swap of two output schemas must not survive the round trips above.
    const searchOutputSchema = advertised.tools.find(({ name }) => name === 'marketplace_search')?.outputSchema;
    const fetchOutputSchema = advertised.tools.find(({ name }) => name === 'marketplace_fetch')?.outputSchema;
    expect(searchOutputSchema).toBeDefined();
    expect(searchOutputSchema).not.toEqual(fetchOutputSchema);
  });

  it('exports ProviderError from the package entry for backend implementers', () => {
    expect(packageEntry.ProviderError).toBe(ProviderError);
  });

  it('rejects a half-configured Facebook credential pair during service creation', () => {
    expect(() => createMarketplaceService({
      facebookCredentials: facebookCredentialsFromEnv({ FACEBOOK_USERNAME: 'operator' }),
      backendKind: 'facebook'
    })).toThrow(TypeError);
    expect(() => createMarketplaceService({
      facebookCredentials: { username: 'operator', password: '  ' },
      backendKind: 'facebook'
    })).toThrow(TypeError);
  });

  it('does not read Facebook credentials when the fixture backend is selected', async () => {
    // A half-configured pair must not break a fixture service: it never touches the secret.
    vi.stubEnv('FACEBOOK_USERNAME', 'operator');
    vi.stubEnv('FACEBOOK_PASSWORD', '');
    try {
      const fixture = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, backendKind: 'fixture' });
      await fixture.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('selects the Facebook backend when MARKETPLACE_BACKEND is set', async () => {
    vi.stubEnv('MARKETPLACE_BACKEND', 'fixture');
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    vi.stubEnv('MARKETPLACE_BACKEND', 'facebook');
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0 });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const status = structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} }));
    expect(status.backend).toBe('facebook');
    expect(service.browser.getInfo().browserStarted).toBe(false);
  });

  it('creates an isolated Messenger probe/profile only when enabled for Facebook', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        messengerEnabled: true,
        messengerProfileDir: join(profileRoot, 'messenger'),
        facebookBaseUrl: 'http://127.0.0.1:3210'
      });
      expect(service.messengerBrowser).toBeDefined();
      expect(service.messengerBrowser).not.toBe(service.browser);
      expect(service.messengerBrowser?.profileDir).toBe(join(profileRoot, 'messenger'));
      expect(service.messengerProbe?.probeUrl).toBe('http://127.0.0.1:3210/marketplace/inbox/');
      expect(service.browser.profileDir).not.toBe(service.messengerBrowser?.profileDir);
      expect(service.loginGate).toBeDefined();
    } finally {
      await service.close();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('rejects a messenger profile directory that resolves to the marketplace profile', () => {
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      const shared = join(profileRoot, 'shared');
      // Two scopes on one profile would share cookies and one session assessment, so the
      // conflict must fail startup — including when the same directory is spelled differently.
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: shared,
        messengerProfileDir: shared
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: shared,
        messengerProfileDir: `${shared}/.`
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
    } finally {
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('rejects a messenger profile directory aliased to the marketplace profile through a symlink', (ctx) => {
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      const shared = join(profileRoot, 'shared');
      mkdirSync(shared, { recursive: true });
      const firstAlias = join(profileRoot, 'first-alias');
      const secondAlias = join(profileRoot, 'second-alias');
      symlinkOrSkip(ctx, shared, firstAlias);
      symlinkOrSkip(ctx, shared, secondAlias);
      // One scope on the real directory and one on an alias is the same on-disk profile.
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: shared,
        messengerProfileDir: firstAlias
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
      // Two differently spelled aliases are also the same profile.
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: firstAlias,
        messengerProfileDir: secondAlias
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
    } finally {
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('rejects pre-built scope managers whose profile directories are aliased to one profile', (ctx) => {
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      const shared = join(profileRoot, 'shared');
      mkdirSync(shared, { recursive: true });
      const alias = join(profileRoot, 'alias');
      symlinkOrSkip(ctx, shared, alias);
      // A host that injects its own scope managers must get the same canonical-identity check as
      // the default-constructed ones, so an aliased pair cannot slip past startup.
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browser: new BrowserSessionManager({ profileDir: shared }),
        messengerBrowser: new BrowserSessionManager({ profileDir: alias })
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
    } finally {
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('rejects a messenger profile directory that is a dangling symlink to the marketplace profile target', (ctx) => {
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      // The natural setup before first launch: the profile target does not exist yet and the
      // configured path is a symlink to it. The alias still names the same on-disk directory,
      // so startup must fail rather than letting both scopes create and share it.
      const target = join(profileRoot, 'target');
      const danglingAlias = join(profileRoot, 'dangling-alias');
      symlinkOrSkip(ctx, target, danglingAlias);
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: target,
        messengerProfileDir: danglingAlias
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
    } finally {
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('rejects two not-yet-created profile directories that the same aliased parent would collapse into one', (ctx) => {
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-profile-'));
    try {
      const realParent = join(profileRoot, 'real-parent');
      mkdirSync(realParent, { recursive: true });
      const aliasedParent = join(profileRoot, 'aliased-parent');
      symlinkOrSkip(ctx, realParent, aliasedParent);
      // Neither profile directory exists yet — they are created lazily at first launch — but
      // both spellings collapse onto one on-disk path, so startup must fail rather than letting
      // both scopes race to create and share it.
      expect(() => createMarketplaceService({
        backendKind: 'facebook',
        messengerEnabled: true,
        browserProfileDir: join(realParent, 'profile'),
        messengerProfileDir: join(aliasedParent, 'profile')
      })).toThrow('The messenger scope must not share the marketplace browser profile directory');
    } finally {
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('selects the fixture backend by default and supports explicit Facebook selection', async () => {
    expect(structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} })).backend).toBe('fixture');
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, backendKind: 'facebook' });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const status = structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} }));
    expect(status.backend).toBe('facebook');
    expect(service.browser.getInfo().browserStarted).toBe(false);
  });

  it('rejects selecting an injected backend and Facebook together', () => {
    const backend: MarketplaceBackend = { name: 'injected', search: () => [], fetch: () => null };
    expect(() => createMarketplaceService({ backend, backendKind: 'facebook' }))
      .toThrow(new TypeError('backend and backendKind cannot both select a backend'));
  });

  it('advertises only the conversation reads a host-injected read-only backend can serve', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    // A host can inject a conversation backend that implements only the two reads. It satisfies the
    // composition root's conversation capability check, so the draft and send tools must be gated per
    // method: advertising them without a backend implementation fails as INTERNAL_ERROR instead of the
    // InvalidParams unknown-tool refusal.
    const backend: MarketplaceBackend & Partial<Pick<ConversationBackend, 'listThreads' | 'readThread'>> = {
      name: 'read-only-conversations',
      search: () => [],
      fetch: () => null,
      listThreads: (input) => FIXTURE_CONVERSATIONS.slice(0, input.limit).map(({ thread }) => thread),
      readThread: (input) => {
        const conversation = FIXTURE_CONVERSATIONS.find(({ thread }) => thread.thread_id === input.thread_id);
        return conversation === undefined ? null : { thread_id: conversation.thread.thread_id, messages: conversation.messages };
      }
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const listed = (await client.listTools()).tools.map(({ name }) => name);
    expect(listed).toContain('messenger_threads_list');
    expect(listed).toContain('messenger_thread_read');
    expect(listed).not.toContain('messenger_prepare');
    expect(listed).not.toContain('messenger_send');
    // The reads the backend does serve keep working through the composition root.
    expect(structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: 't-synth-0001' } })).ok).toBe(true);
    const legacyList = structured(await client.callTool({ name: 'messenger_threads_list', arguments: { limit: 1 } }));
    expect(legacyList.threads).toHaveLength(1);
    // A host-injected backend that returns a bare array predates #151: its listing omits
    // `truncated` rather than inheriting a completeness claim the backend never made.
    expect(legacyList).not.toHaveProperty('truncated');
    // The unserved tools are unknown tools, never an INTERNAL_ERROR envelope.
    await expect(client.callTool({ name: 'messenger_prepare', arguments: { thread_id: 't-synth-0001', message: 'Is the bike still available?' } }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining('Unknown tool: messenger_prepare') });
    await expect(client.callTool({ name: 'messenger_send', arguments: { thread_id: 't-synth-0001', message: 'Is the bike still available?', idempotency_token: 'idempotency-read-only-0001' } }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining('Unknown tool: messenger_send') });
  });

  it('advertises the whole conversation surface for a backend that implements all of it', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const backend: MarketplaceBackend & ConversationBackend = {
      name: 'full-conversations',
      search: () => [],
      fetch: () => null,
      listThreads: () => FIXTURE_CONVERSATIONS.map(({ thread }) => thread),
      readThread: (input) => {
        const conversation = FIXTURE_CONVERSATIONS.find(({ thread }) => thread.thread_id === input.thread_id);
        return conversation === undefined ? null : { thread_id: conversation.thread.thread_id, messages: conversation.messages };
      },
      prepareDraft: () => ({ participant: 'Synthetic Buyer' }),
      sendThread: () => undefined
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const listed = (await client.listTools()).tools.map(({ name }) => name);
    // No over-filtering: a fully capable backend still gets all four, and messenger_send still
    // registers because the composition root always installs an authorizer (deny-all here).
    expect(listed).toEqual(expect.arrayContaining([
      'messenger_threads_list', 'messenger_thread_read', 'messenger_prepare', 'messenger_send'
    ]));
    expect(structured(await client.callTool({ name: 'messenger_prepare', arguments: { thread_id: 't-synth-0001', message: 'I can meet you Saturday.' } })))
      .toMatchObject({ ok: true, status: 'draft', sent: false, participant: 'Synthetic Buyer' });
    // The deny-all authorizer still refuses the send it advertised.
    expect(structured(await client.callTool({ name: 'messenger_send', arguments: { thread_id: 't-synth-0001', message: 'Delivered now.', idempotency_token: 'idempotency-full-0001' } })).error.code).toBe('APPROVAL_REQUIRED');
  });

  it('advertises prepare without send when the backend can draft but not send', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    // The two tools are gated independently: a backend that can draft but never send keeps the
    // draft tool and loses only the send tool. Gating both on one method would drop prepare here.
    const backend: MarketplaceBackend & Omit<ConversationBackend, 'sendThread'> = {
      name: 'draft-only-conversations',
      search: () => [],
      fetch: () => null,
      listThreads: () => FIXTURE_CONVERSATIONS.map(({ thread }) => thread),
      readThread: (input) => {
        const conversation = FIXTURE_CONVERSATIONS.find(({ thread }) => thread.thread_id === input.thread_id);
        return conversation === undefined ? null : { thread_id: conversation.thread.thread_id, messages: conversation.messages };
      },
      prepareDraft: () => ({ participant: 'Synthetic Buyer' })
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const listed = (await client.listTools()).tools.map(({ name }) => name);
    expect(listed).toContain('messenger_prepare');
    expect(listed).not.toContain('messenger_send');
    expect(structured(await client.callTool({ name: 'messenger_prepare', arguments: { thread_id: 't-synth-0001', message: 'I can meet you Saturday.' } })))
      .toMatchObject({ ok: true, status: 'draft', sent: false, participant: 'Synthetic Buyer' });
    await expect(client.callTool({ name: 'messenger_send', arguments: { thread_id: 't-synth-0001', message: 'Delivered now.', idempotency_token: 'idempotency-draft-only-0001' } }))
      .rejects.toMatchObject({ code: ErrorCode.InvalidParams, message: expect.stringContaining('Unknown tool: messenger_send') });
  });

  it('parses FACEBOOK_LOGIN_WAIT_SECONDS as positive whole seconds', () => {
    expect(parseLoginWaitMs(undefined)).toBe(180_000);
    expect(() => createMarketplaceService({ facebookLoginWaitMs: 0 })).toThrow(RangeError);
    expect(parseLoginWaitMs('2')).toBe(2_000);
    for (const value of ['', '0', '1.5', '-1', '9007199254740992']) {
      expect(() => parseLoginWaitMs(value)).toThrow(RangeError);
    }
  });

  it('parses backend selection explicitly and defaults to fixture', () => {
    expect(parseBackendKind(undefined)).toBe('fixture');
    expect(parseBackendKind('fixture')).toBe('fixture');
    expect(parseBackendKind('facebook')).toBe('facebook');
    expect(() => parseBackendKind('other')).toThrow(new RangeError('MARKETPLACE_BACKEND must be either "fixture" or "facebook"'));
  });

  it('parses shopping backend selection and requires eBay credentials only when selected', () => {
    expect(parseShoppingBackendKind(undefined)).toBe('fixture');
    expect(parseShoppingBackendKind('ebay')).toBe('ebay');
    expect(() => parseShoppingBackendKind('other')).toThrow(RangeError);
    vi.stubEnv('SHOPPING_BACKEND', 'ebay');
    vi.stubEnv('EBAY_CLIENT_ID', '');
    vi.stubEnv('EBAY_CLIENT_SECRET', '');
    expect(() => createMarketplaceService()).toThrow(/EBAY_CLIENT_ID/);
  });

  it('parses the eBay marketplace setting with an allowlisted default (#286)', () => {
    expect(parseEbayMarketplaceId(undefined)).toBe('EBAY_US');
    expect(parseEbayMarketplaceId('')).toBe('EBAY_US');
    expect(parseEbayMarketplaceId('  ')).toBe('EBAY_US');
    expect(parseEbayMarketplaceId('EBAY_US')).toBe('EBAY_US');
    expect(parseEbayMarketplaceId(' EBAY_CA ')).toBe('EBAY_CA');
    for (const invalid of ['EBAY_UK', 'ebay_us', 'garbage']) {
      expect(() => parseEbayMarketplaceId(invalid)).toThrow(RangeError);
      expect(() => parseEbayMarketplaceId(invalid)).toThrow(/EBAY_MARKETPLACE_ID/);
    }
  });

  it('fails EBAY_MARKETPLACE_ID startup even with a host-injected shopping backend (#286)', () => {
    vi.stubEnv('SHOPPING_BACKEND', 'ebay');
    vi.stubEnv('EBAY_CLIENT_ID', 'synthetic');
    vi.stubEnv('EBAY_CLIENT_SECRET', 'synthetic');
    vi.stubEnv('EBAY_MARKETPLACE_ID', 'nope');
    expect(() => createMarketplaceService()).toThrow(RangeError);
    expect(() => createMarketplaceService()).toThrow(/EBAY_MARKETPLACE_ID/);
    const injected: ShoppingBackend = { name: 'synthetic-shopping', search: () => [], fetch: () => null };
    expect(() => createMarketplaceService({ shopping: injected })).toThrow(/EBAY_MARKETPLACE_ID/);
  });

  it('rejects an invalid ebayMarketplaceId seam at startup regardless of assembly path (#286)', () => {
    const injected: ShoppingBackend = { name: 'synthetic-shopping', search: () => [], fetch: () => null };
    for (const invalid of ['EBAY_UK', 'ebay_us', 'garbage', '', 42, null]) {
      expect(() => createMarketplaceService({ ebayMarketplaceId: invalid as never })).toThrow(RangeError);
      expect(() => createMarketplaceService({ ebayMarketplaceId: invalid as never })).toThrow(/ebayMarketplaceId/);
      expect(() => createMarketplaceService({ ebayMarketplaceId: invalid as never, shopping: injected })).toThrow(RangeError);
    }
    expect(() => createMarketplaceService({ ebayMarketplaceId: 'EBAY_CA', shopping: injected })).not.toThrow();
  });

  it('reports the configured eBay marketplace currency on the shopping capability row (#286)', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    vi.stubEnv('SHOPPING_BACKEND', 'ebay');
    vi.stubEnv('EBAY_CLIENT_ID', 'synthetic');
    vi.stubEnv('EBAY_CLIENT_SECRET', 'synthetic');
    vi.stubEnv('EBAY_MARKETPLACE_ID', 'EBAY_CA');
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0 });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const status = structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} }));
    expect(status.shopping_backend).toBe('ebay');
    expect(status.capabilities.find((row: any) => row.surface === 'shopping'))
      .toEqual({ surface: 'shopping', provider: 'ebay', backend: 'ebay', currency: 'CAD' });
  });

  it('omits the shopping capability currency for fixture and host-injected shopping backends (#286)', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const injected: ShoppingBackend = { name: 'synthetic-shopping', search: () => [], fetch: () => null };
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, shopping: injected });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const status = structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} }));
    expect(status.capabilities.find((row: any) => row.surface === 'shopping'))
      .toEqual({ surface: 'shopping', provider: 'ebay', backend: 'synthetic-shopping' });
  });

  it('parses events backend selection and requires a Ticketmaster key only when selected', () => {
    expect(parseEventsBackendKind(undefined)).toBe('fixture');
    expect(parseEventsBackendKind('ticketmaster')).toBe('ticketmaster');
    expect(() => parseEventsBackendKind('other')).toThrow(new RangeError('EVENTS_BACKEND must be either "fixture" or "ticketmaster"'));
    vi.stubEnv('EVENTS_BACKEND', 'ticketmaster');
    vi.stubEnv('TICKETMASTER_API_KEY', '');
    expect(() => createMarketplaceService()).toThrow(/TICKETMASTER_API_KEY/);
  });

  it('parses Threads backend selection and requires both credentials and the live-validation gate only when selected', async () => {
    expect(parseThreadsBackendKind(undefined)).toBe('fixture');
    expect(parseThreadsBackendKind('threads')).toBe('threads');
    expect(() => parseThreadsBackendKind('other')).toThrow(new RangeError('THREADS_BACKEND must be either "fixture" or "threads"'));
    expect(parseThreadsLiveValidated(undefined)).toBe(false);
    expect(parseThreadsLiveValidated('0')).toBe(false);
    expect(parseThreadsLiveValidated('1')).toBe(true);
    for (const invalid of ['', 'true', 'yes', '2']) {
      expect(() => parseThreadsLiveValidated(invalid)).toThrow(RangeError);
    }
    // Token missing → startup failure (typed RangeError, not a silent empty success).
    vi.stubEnv('THREADS_BACKEND', 'threads');
    vi.stubEnv('THREADS_ACCESS_TOKEN', '');
    vi.stubEnv('THREADS_USER_ID', 'synthetic-user');
    expect(() => createMarketplaceService()).toThrow(/THREADS_ACCESS_TOKEN/);
    // User id missing while token is present → still startup failure.
    vi.stubEnv('THREADS_ACCESS_TOKEN', 'synthetic-token');
    vi.stubEnv('THREADS_USER_ID', '');
    expect(() => createMarketplaceService()).toThrow(/THREADS_USER_ID/);
    // Whitespace-only credentials are treated as missing: the startup failure is the typed
    // RangeError naming the variable, not a later client TypeError.
    vi.stubEnv('THREADS_ACCESS_TOKEN', '   ');
    vi.stubEnv('THREADS_USER_ID', 'synthetic-user');
    expect(() => createMarketplaceService()).toThrow(RangeError);
    expect(() => createMarketplaceService()).toThrow(/THREADS_ACCESS_TOKEN/);
    vi.stubEnv('THREADS_ACCESS_TOKEN', 'synthetic-token');
    vi.stubEnv('THREADS_USER_ID', '\t\n ');
    expect(() => createMarketplaceService()).toThrow(RangeError);
    expect(() => createMarketplaceService()).toThrow(/THREADS_USER_ID/);
    // Both credentials present but the live-validation gate is disabled/empty → startup failure.
    vi.stubEnv('THREADS_ACCESS_TOKEN', 'synthetic-token');
    vi.stubEnv('THREADS_USER_ID', 'synthetic-user-id');
    vi.stubEnv('THREADS_LIVE_VALIDATED', '0');
    expect(() => createMarketplaceService()).toThrow(/THREADS_LIVE_VALIDATED/);
    vi.stubEnv('THREADS_LIVE_VALIDATED', '');
    expect(() => createMarketplaceService()).toThrow(/THREADS_LIVE_VALIDATED/);
    // A missing credential still wins over the gate, so the operator sees the credential error.
    vi.stubEnv('THREADS_LIVE_VALIDATED', '1');
    vi.stubEnv('THREADS_ACCESS_TOKEN', '');
    expect(() => createMarketplaceService()).toThrow(/THREADS_ACCESS_TOKEN/);
    // Both configured and the gate acknowledged → the live ThreadsApiBackend is selected with name 'threads'.
    vi.stubEnv('THREADS_ACCESS_TOKEN', 'synthetic-token');
    vi.stubEnv('THREADS_USER_ID', 'synthetic-user-id');
    const threadsOnly = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0 });
    expect(threadsOnly.threads.name).toBe('threads');
    await threadsOnly.close();
  });

  it('imports the service module with malformed listener configuration (#298)', async () => {
    vi.stubEnv('HOST', 'bad host');
    vi.stubEnv('PORT', 'notanumber');
    vi.stubEnv('BACKEND_TIMEOUT_MS', 'notanumber');
    vi.stubEnv('REAUTH_ADMIN_PORT', 'notanumber');
    vi.stubEnv('REAUTH_VIEWER_PORT', 'notanumber');
    vi.stubEnv('REAUTH_LEASE_MS', 'notanumber');
    vi.stubEnv('MESSENGER_REAUTH_ADMIN_PORT', 'notanumber');
    vi.stubEnv('MESSENGER_REAUTH_VIEWER_PORT', 'notanumber');
    try {
      vi.resetModules();
      await expect(import('../src/service.js')).resolves.toBeDefined();
      await expect(import('../src/index.js')).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('fails assembly with the same typed errors for malformed listener configuration (#298)', () => {
    const cases: ReadonlyArray<[string, string, ErrorConstructor, string]> = [
      ['HOST', 'bad host', Error, 'HOST must be a non-empty hostname or IP address'],
      ['PORT', 'notanumber', RangeError, 'PORT must be an integer between 0 and 65535'],
      ['BACKEND_TIMEOUT_MS', 'notanumber', RangeError, 'BACKEND_TIMEOUT_MS must be a positive integer below 60000'],
      ['REAUTH_ADMIN_PORT', 'notanumber', RangeError, 'REAUTH_ADMIN_PORT must be an integer between 0 and 65535'],
      ['REAUTH_VIEWER_PORT', '70000', RangeError, 'REAUTH_VIEWER_PORT must be an integer between 0 and 65535'],
      ['REAUTH_LEASE_MS', 'notanumber', RangeError, `REAUTH_LEASE_MS must be a positive safe integer no greater than ${REAUTH_LEASE_MAX_MS}`],
      ['MESSENGER_REAUTH_ADMIN_PORT', 'notanumber', RangeError, 'MESSENGER_REAUTH_ADMIN_PORT must be an integer between 0 and 65535'],
      ['MESSENGER_REAUTH_VIEWER_PORT', '-1', RangeError, 'MESSENGER_REAUTH_VIEWER_PORT must be an integer between 0 and 65535']
    ];
    for (const [name, value, errorType, message] of cases) {
      vi.stubEnv(name, value);
      try {
        let thrown: unknown;
        try {
          createMarketplaceService();
        } catch (error) {
          thrown = error;
        }
        expect(thrown, `${name} should fail assembly`).toBeInstanceOf(errorType);
        expect((thrown as Error).message).toBe(message);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it('keeps the documented listener defaults when no listener environment is set (#298)', async () => {
    for (const name of ['HOST', 'PORT', 'BACKEND_TIMEOUT_MS', 'REAUTH_ADMIN_PORT', 'REAUTH_VIEWER_PORT', 'REAUTH_LEASE_MS', 'MESSENGER_REAUTH_ADMIN_PORT', 'MESSENGER_REAUTH_VIEWER_PORT']) {
      vi.stubEnv(name, undefined);
    }
    const local = createMarketplaceService();
    try {
      expect(local.host).toBe('127.0.0.1');
      expect(local.port).toBe(8080);
      expect(local.admin.port).toBe(8787);
      expect(local.reauth.viewerPort).toBe(6080);
      expect(local.reauth.leaseMs).toBe(REAUTH_LEASE_DEFAULT_MS);
    } finally {
      await local.close();
    }
  });

  it('round-trips a known Threads post and reply tree through the fixture backend', async () => {
    const client = await connectClient();
    const posts = structured(await client.callTool({ name: 'threads_posts_list', arguments: {} }));
    expect(posts.backend).toBe('fixture');
    expect(posts.posts.length).toBeGreaterThan(0);
    expect(typeof posts.truncated).toBe('boolean');
    for (const post of posts.posts) {
      expect(post.provider).toBe('threads');
      expect(['TEXT_POST', 'IMAGE', 'VIDEO', 'CAROUSEL_ALBUM', 'REPOST_FACADE', 'UNKNOWN']).toContain(post.media_type);
      expect(typeof post.permalink).toBe('string');
      expect(typeof post.threads_user_id).toBe('string');
    }
    const knownPost = posts.posts.find((post: { id: string }) => post.id === 'synth-thread-001');
    expect(knownPost).toMatchObject({ id: 'synth-thread-001', threads_user_id: 'synth-owner-id-1001', media_type: 'TEXT_POST', reply_count: 4, like_count: 22 });
    const limited = structured(await client.callTool({ name: 'threads_posts_list', arguments: { limit: 1 } }));
    expect(limited.posts).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    const replies = structured(await client.callTool({ name: 'threads_replies_list', arguments: { media_id: 'synth-thread-001' } }));
    expect(replies.backend).toBe('fixture');
    expect(replies.media_id).toBe('synth-thread-001');
    expect(replies.replies.map((reply: { id: string }) => reply.id)).toEqual(['synth-reply-001', 'synth-reply-002']);
    for (const reply of replies.replies) {
      expect(reply.media_id).toBe('synth-thread-001');
      expect(reply.provider).toBe('threads');
    }
    // The fixture returns an empty array (not NOT_FOUND) for an id that exists in the
    // schema but has no replies — a legitimate zero-result page.
    const empty = structured(await client.callTool({ name: 'threads_replies_list', arguments: { media_id: 'synth-thread-003' } }));
    expect(empty.replies).toEqual([]);
  });

  it('round-trips fixture mentions with author ids distinct from the operator', async () => {
    const client = await connectClient();
    const result = structured(await client.callTool({ name: 'threads_mentions_list', arguments: {} }));
    expect(result.backend).toBe('fixture');
    expect(result.mentions.length).toBeGreaterThan(0);
    expect(typeof result.truncated).toBe('boolean');
    for (const mention of result.mentions) {
      expect(mention.provider).toBe('threads');
      // A mention is another profile's post: the author id is never the operator's own.
      expect(mention.threads_user_id).not.toBe('synth-owner-id-1001');
    }
    const known = result.mentions.find((mention: { id: string }) => mention.id === 'synth-mention-001');
    expect(known).toMatchObject({ id: 'synth-mention-001', threads_user_id: 'synth-owner-id-3001', media_type: 'TEXT_POST', reply_count: 1, like_count: 3 });
    const limited = structured(await client.callTool({ name: 'threads_mentions_list', arguments: { limit: 1 } }));
    expect(limited.mentions).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    // Calendar-date `since` excludes older fixture mentions.
    const bounded = structured(await client.callTool({ name: 'threads_mentions_list', arguments: { since: '2025-04-05' } }));
    expect(bounded.mentions.map((mention: { id: string }) => mention.id)).toEqual(['synth-mention-002']);
    expect(bounded.truncated).toBe(false);
    // The mentions endpoint's documented `since` lower bound is enforced at the input
    // boundary: the first satisfying UTC date is accepted, the day before is InvalidParams.
    // Posts keep their own documented date form, so `2023-07-05` stays valid there.
    const earliest = structured(await client.callTool({ name: 'threads_mentions_list', arguments: { since: '2023-07-06' } }));
    expect(earliest.backend).toBe('fixture');
    expect(earliest.mentions.length).toBeGreaterThan(0);
    await expect(client.callTool({ name: 'threads_mentions_list', arguments: { since: '2023-07-05' } })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams
    });
    const postsEarliest = structured(await client.callTool({ name: 'threads_posts_list', arguments: { since: '2023-07-05' } }));
    expect(postsEarliest.backend).toBe('fixture');
  });

  it('round-trips the fixture own-account profile anchored to the operator id', async () => {
    const client = await connectClient();
    const result = structured(await client.callTool({ name: 'threads_profile_get', arguments: {} }));
    expect(result.backend).toBe('fixture');
    expect(result.profile).toEqual({
      provider: 'threads',
      id: 'synth-owner-id-1001',
      username: 'synth_user',
      display_name: 'Synthetic Fixture User',
      biography: 'Synthetic fixture profile biography for the own-account lookup.',
      profile_picture_url: 'https://www.threads.net/synth-profile-picture.jpg',
      is_verified: false
    });
    // The profile id is the same stable anchor the fixture posts carry as `threads_user_id`.
    const posts = structured(await client.callTool({ name: 'threads_posts_list', arguments: {} }));
    for (const post of posts.posts) expect(post.threads_user_id).toBe(result.profile.id);
  });

  it('serves read-only event availability through the fixture backend', async () => {
    const client = await connectClient();
    const search = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic' } }));
    expect(search.backend).toBe('fixture');
    expect(search.events.length).toBeGreaterThan(0);
    for (const event of search.events) {
      expect(event.provider).toBe('ticketmaster');
      expect(['on_sale', 'off_sale', 'sold_out', 'cancelled', 'postponed', 'rescheduled', 'unknown']).toContain(event.status);
    }
    const filtered = structured(await client.callTool({ name: 'events_search', arguments: { query: 'orchestra', city: 'portland' } }));
    expect(filtered.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-001']);
    // The fixture holds its whole list, so it always grounds coverage (#281).
    expect(search.coverage).toEqual({ page: 0, page_size: 10, total_results: 7, total_pages: 1, has_more: false });
    const fetched = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-001' } }));
    expect(fetched.event.name).toBe('SYNTHETIC Evening Orchestra');
    const missing = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-missing' } }));
    expect(missing).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'No event matched the supplied identifier.' } });
  });

  it('filters, sorts, and pages event search with grounded coverage on the fixture backend', async () => {
    const client = await connectClient();
    const regional = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', country_code: 'US', state_code: 'OR' } }));
    expect(regional.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-001', 'synth-event-004']);
    // `page` is 0-based, matching the Muse caller and the provider (#281): page 0 is served, not rejected.
    const pageOne = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', country_code: 'US', limit: 2, page: 0 } }));
    expect(pageOne.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-001', 'synth-event-002']);
    expect(pageOne.coverage).toEqual({ page: 0, page_size: 2, total_results: 5, total_pages: 3, has_more: true });
    const pageTwo = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', country_code: 'US', limit: 2, page: 1 } }));
    expect(pageTwo.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-003', 'synth-event-004']);
    expect(pageTwo.coverage).toEqual({ page: 1, page_size: 2, total_results: 5, total_pages: 3, has_more: true });
    const sorted = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', sort: 'date_asc', start_date: '2000-01-01' } }));
    expect(sorted.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-006', 'synth-event-001', 'synth-event-003', 'synth-event-005']);
    await expect(client.callTool({ name: 'events_search', arguments: { query: 'synthetic', sort: 'price_asc' } })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams
    });
    await expect(client.callTool({ name: 'events_search', arguments: { query: 'synthetic', country_code: 'usa' } })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams
    });
    await expect(client.callTool({ name: 'events_search', arguments: { query: 'synthetic', limit: 20, page: 51 } })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams
    });
  });

  it('tolerates a host-injected events backend that predates the page contract', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const legacyEvent = FIXTURE_EVENTS.find(({ id }) => id === 'synth-event-001');
    if (legacyEvent === undefined) throw new Error('missing fixture event');
    const legacy: EventsBackend = {
      name: 'legacy-events',
      search: () => [legacyEvent],
      fetch: () => null
    };
    service = createMarketplaceService({
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      backend: { name: 'fixture', search: () => [], fetch: () => null },
      events: legacy,
      logger: { error: vi.fn() }
    });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const client = await connectClient();
    const search = structured(await client.callTool({ name: 'events_search', arguments: { query: 'orchestra' } }));
    expect(search.ok).toBe(true);
    expect(search.backend).toBe('legacy-events');
    expect(search.events.map((event: { id: string }) => event.id)).toEqual(['synth-event-001']);
    // A bare array reports no coverage: the result omits `coverage`, never a fabricated page claim.
    expect(search).not.toHaveProperty('coverage');
  });

  it('excludes null starts_at events from date-bounded searches while keeping them in unbounded results', async () => {
    const client = await connectClient();
    const unbounded = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic' } }));
    const unboundedIds = unbounded.events.map((event: { id: string }) => event.id);
    // synth-event-002 and synth-event-004 have starts_at: null (TBD/TBA).
    expect(unboundedIds).toContain('synth-event-002');
    expect(unboundedIds).toContain('synth-event-004');
    const bounded = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', start_date: '2000-01-01', end_date: '2099-12-31' } }));
    const boundedIds = bounded.events.map((event: { id: string }) => event.id);
    expect(boundedIds).not.toContain('synth-event-002');
    expect(boundedIds).not.toContain('synth-event-004');
    expect(boundedIds).toContain('synth-event-001');
    const startOnly = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', start_date: '2000-01-01' } }));
    const startOnlyIds = startOnly.events.map((event: { id: string }) => event.id);
    expect(startOnlyIds).not.toContain('synth-event-002');
    expect(startOnlyIds).not.toContain('synth-event-004');
    expect(startOnlyIds).toContain('synth-event-001');
    const endOnly = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', end_date: '2099-12-31' } }));
    const endOnlyIds = endOnly.events.map((event: { id: string }) => event.id);
    expect(endOnlyIds).not.toContain('synth-event-002');
    expect(endOnlyIds).not.toContain('synth-event-004');
    expect(endOnlyIds).toContain('synth-event-001');
    // The TBD event (starts_at: null) is still returned by events_fetch, matched by id.
    const fetched = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-002' } }));
    expect(fetched.event.id).toBe('synth-event-002');
    expect(fetched.event.starts_at).toBe(null);
  });

  it('reports additive local_date and time_precision fields on fixture events (#282)', async () => {
    const client = await connectClient();
    const dateOnly = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-007' } }));
    expect(dateOnly.event).toMatchObject({ starts_at: null, local_date: '2025-09-12', time_precision: 'date' });
    const byUrl = structured(await client.callTool({ name: 'events_fetch', arguments: { url: 'https://example.com/events/synth-event-007' } }));
    expect(byUrl.event.id).toBe('synth-event-007');
    const instant = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-001' } }));
    expect(instant.event).toMatchObject({ time_precision: 'instant', local_date: '2025-06-01' });
    // synth-event-003's instant 2025-07-15T02:00Z lands on the 14th locally in America/New_York:
    // the local date is the provider's own, never a UTC slice.
    const crossDay = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-003' } }));
    expect(crossDay.event.local_date).toBe('2025-07-14');
    const legacy = structured(await client.callTool({ name: 'events_fetch', arguments: { id: 'synth-event-002' } }));
    expect('time_precision' in legacy.event).toBe(false);
    expect('local_date' in legacy.event).toBe(false);
    const unbounded = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic' } }));
    expect(unbounded.events.map((event: { id: string }) => event.id)).toContain('synth-event-007');
    const bounded = structured(await client.callTool({ name: 'events_search', arguments: { query: 'synthetic', start_date: '2000-01-01', end_date: '2099-12-31' } }));
    expect(bounded.events.map((event: { id: string }) => event.id)).not.toContain('synth-event-007');
  });

  it('enables Messenger only for MARKETPLACE_MESSENGER=1', () => {
    expect(parseMessengerEnabled(undefined)).toBe(false);
    expect(parseMessengerEnabled('1')).toBe(true);
    expect(parseMessengerEnabled('true')).toBe(false);
    expect(parseMessengerEnabled('0')).toBe(false);
  });

  it('returns status versions and fixture marker without invoking backend operations', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const backend: MarketplaceBackend = {
      name: 'status-only',
      search: vi.fn(() => []),
      fetch: vi.fn(() => null)
    };
    await startServiceWith(backend, { error: vi.fn() });
    const result = structured(await (await connectClient()).callTool({ name: 'marketplace_status', arguments: {} }));
    expect(result).toEqual({
      ok: true,
      service_version: SERVICE_VERSION,
      schema_version: SCHEMA_VERSION,
      backend: 'status-only',
      facebook_session: { status: 'session_unknown' },
      // Neither surface is served by a Facebook browser scope here: the marketplace backend is
      // injected and Messenger is off, so both report 'disabled', distinct from the legacy
      // field's unassessed 'session_unknown' (#147).
      marketplace_session: { status: 'disabled' },
      messenger_session: { status: 'disabled' },
      // The selected Messenger transport is always reported (#195); this deployment never opts
      // into the experimental one.
      messenger_transport: 'browser',
      shopping_backend: 'fixture',
      events_backend: 'fixture',
      threads_backend: 'fixture',
      capabilities: [
        { surface: 'marketplace', provider: 'facebook', backend: 'status-only' },
        { surface: 'shopping', provider: 'ebay', backend: 'fixture' },
        { surface: 'messenger', provider: 'facebook', backend: null },
        { surface: 'messenger_meta', provider: 'facebook', backend: null },
        { surface: 'events', provider: 'ticketmaster', backend: 'fixture' },
        { surface: 'social', provider: 'threads', backend: 'fixture' }
      ]
    });
    expect(service.browser.getInfo().browserStarted).toBe(false);
    expect(backend.search).not.toHaveBeenCalled();
    expect(backend.fetch).not.toHaveBeenCalled();
  });

  it.skipIf(!browserAvailable)('reports the current Facebook session assessment in status', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileDir = mkdtempSync(join(tmpdir(), 'marketplace-service-browser-'));
    const browser = new BrowserSessionManager({ profileDir });

    try {
      await browser.runExclusive(new AbortController().signal, async (page) => {
        await page.goto('about:blank');
      });
      await startServiceWith({ name: 'session-test', search: () => [], fetch: () => null }, { error: vi.fn() }, undefined, browser);
      const client = await connectClient();

      expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).facebook_session.status)
        .toBe('session_unknown');
      service.browser.assessSession('session_usable');
      expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).facebook_session.status)
        .toBe('session_usable');
      service.browser.assessSession('session_needs_reauth');
      expect(structured(await client.callTool({ name: 'marketplace_status', arguments: {} })).facebook_session.status)
        .toBe('session_needs_reauth');
    } finally {
      await service.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!browserAvailable)('reports marketplace and messenger session states as independent profile states', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-service-surface-status-'));
    const marketplaceBrowser = new BrowserSessionManager({ profileDir: join(profileRoot, 'marketplace') });
    const messengerBrowser = new BrowserSessionManager({ profileDir: join(profileRoot, 'messenger') });

    try {
      for (const browser of [marketplaceBrowser, messengerBrowser]) {
        await browser.runExclusive(new AbortController().signal, async (page) => {
          await page.goto('about:blank');
        });
      }
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        facebookCredentials: { username: 'synthetic-user', password: 'synthetic-password' },
        browser: marketplaceBrowser,
        messengerEnabled: true,
        messengerBrowser,
        messengerReauthAdminPort: 0,
        logger: { error: vi.fn() }
      });
      await packageEntry.listen(service);
      const address = service.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      const client = await connectClient();

      // Messenger can need re-auth while Marketplace is usable, and the other way around:
      // each surface reports its own profile's assessment, never the other's (#147).
      marketplaceBrowser.assessSession('session_usable');
      messengerBrowser.assessSession('session_needs_reauth');
      let status = structured(await client.callTool({ name: 'marketplace_status', arguments: {} }));
      expect(status.marketplace_session).toEqual({ status: 'session_usable' });
      expect(status.messenger_session).toEqual({ status: 'session_needs_reauth' });
      expect(status.facebook_session).toEqual({ status: 'session_usable' });

      messengerBrowser.assessSession('session_usable');
      marketplaceBrowser.assessSession('session_needs_reauth');
      status = structured(await client.callTool({ name: 'marketplace_status', arguments: {} }));
      expect(status.marketplace_session).toEqual({ status: 'session_needs_reauth' });
      expect(status.messenger_session).toEqual({ status: 'session_usable' });
    } finally {
      await service.close();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('uses the stable consumer listing contract and reports backend identity dynamically', async () => {
    const client = await connectClient();
    const search = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic', location: 'a', limit: 20 } }));
    expect(search.listings.length).toBeGreaterThan(0);
    for (const listing of search.listings) {
      expect(listing).toHaveProperty('images');
      expect(listing).not.toHaveProperty('image_urls');
      expect(listing).toHaveProperty('posted_at');
      expect(listing).toHaveProperty('updated_at');
      expect(listing).toHaveProperty('seller');
      expect(['active', 'sold', 'pending', 'removed', 'unknown']).toContain(listing.state);
    }
    const removed = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'sofa', location: 'eugene' } }));
    expect(removed.listings[0].state).toBe('removed');

    await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
    await service.close();
    const backend: MarketplaceBackend = {
      name: 'consumer-test',
      search: () => FIXTURE_LISTINGS.slice(0, 1),
      fetch: () => FIXTURE_LISTINGS[0] ?? null
    };
    await startServiceWith(backend, { error: vi.fn() });
    const customClient = await connectClient();
    const customSearch = structured(await customClient.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
    const customFetch = structured(await customClient.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    const customStatus = structured(await customClient.callTool({ name: 'marketplace_status', arguments: {} }));
    expect(customSearch.backend).toBe('consumer-test');
    // A bare-array host backend predates #277: the result omits coverage rather than fabricating a claim.
    expect(customSearch).not.toHaveProperty('coverage');
    expect(customFetch.backend).toBe('consumer-test');
    expect(customStatus.backend).toBe('consumer-test');
    expect(customStatus.schema_version).toBe(SCHEMA_VERSION);
    expect(customStatus.capabilities).toEqual([
      { surface: 'marketplace', provider: 'facebook', backend: 'consumer-test' },
      { surface: 'shopping', provider: 'ebay', backend: 'fixture' },
      { surface: 'messenger', provider: 'facebook', backend: null },
      { surface: 'messenger_meta', provider: 'facebook', backend: null },
      { surface: 'events', provider: 'ticketmaster', backend: 'fixture' },
      { surface: 'social', provider: 'threads', backend: 'fixture' }
    ]);
  });

  it('searches case-insensitively by title, description, and location with deterministic filters', async () => {
    const client = await connectClient();
    const defaults = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic', location: 'portland' } }));
    expect(defaults.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-bike-001', 'fixture-camera-003', 'fixture-lamp-004']);
    const matching = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'ROAD', location: 'portland', limit: 20 } }));
    expect(matching.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-bike-001']);
    const nullExcluded = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'camera', location: 'portland', min_price: 0 } }));
    expect(nullExcluded.listings).toEqual([]);
    const descriptionMatch = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic fixture listing', location: 'seattle', limit: 2 } }));
    expect(descriptionMatch.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-chair-002']);
    const crossBoundary = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike synthetic', location: 'portland' } }));
    expect(crossBoundary.listings).toEqual([]);
    const sameField = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'road bike', location: 'portland' } }));
    expect(sameField.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-bike-001']);
  });

  it('reports grounded search-window coverage on fixture searches (#277)', async () => {
    const client = await connectClient();
    // A non-empty window is never provider-confirmed, even when the limit cut nothing: the fixture
    // holds its set in full, but the contract reserves `provider_confirmed` for a confirmed no-results.
    const fullWindow = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic', location: 'portland' } }));
    expect(fullWindow.listings).toHaveLength(3);
    expect(fullWindow.coverage).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: false, completeness: 'unknown' });
    const truncatedWindow = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic', location: 'portland', limit: 1 } }));
    expect(truncatedWindow.listings).toHaveLength(1);
    expect(truncatedWindow.coverage).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: true, completeness: 'unknown' });
    const singleMatch = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'sofa', location: 'eugene' } }));
    expect(singleMatch.coverage).toEqual({ scope: 'observed_window', observed_cards: 1, truncated: false, completeness: 'unknown' });
    // A price bound that drops text/location matches is withheld rows: they stay counted in
    // `observed_cards` and the window reports `truncated: true` with `unknown` completeness.
    const priceDropped = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'synthetic', location: 'portland', max_price: 100 } }));
    expect(priceDropped.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-lamp-004']);
    expect(priceDropped.coverage).toEqual({ scope: 'observed_window', observed_cards: 3, truncated: true, completeness: 'unknown' });
    const priceEmptied = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'camera', location: 'portland', min_price: 0 } }));
    expect(priceEmptied.listings).toEqual([]);
    expect(priceEmptied.coverage).toEqual({ scope: 'observed_window', observed_cards: 1, truncated: true, completeness: 'unknown' });
    // A window that observed zero cards is the fixture's recognized no-results page: the only fixture
    // window that confirms exhaustion.
    const exhaustiveEmpty = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'helicopter', location: 'portland' } }));
    expect(exhaustiveEmpty.listings).toEqual([]);
    expect(exhaustiveEmpty.coverage).toEqual({ scope: 'observed_window', observed_cards: 0, truncated: false, completeness: 'provider_confirmed' });
  });

  it('fetches by ID and canonical URL without visiting remote URLs', async () => {
    const client = await connectClient();
    const networkFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).startsWith('https://example.com')) throw new Error('Unexpected outbound URL fetch');
      return await originalFetch(input, init);
    });
    const byId = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    expect(byId.backend).toBe('fixture');
    expect(byId.listing).toEqual({ ...FIXTURE_LISTINGS[0], description_coverage: 'observed_full' });
    const byUrl = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { url: 'https://example.com/marketplace/listing/fixture-bike-001#photos' } }));
    expect(byUrl.listing.id).toBe('fixture-bike-001');
    expect(networkFetchSpy.mock.calls.filter(([input]) => String(input).startsWith('https://example.com'))).toHaveLength(0);
    networkFetchSpy.mockRestore();
    const missing = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-missing' } }));
    expect(missing).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'No listing matched the supplied identifier.' } });
    expect((await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-missing' } })).isError).toBe(true);
  });

  it('serves listing description coverage honestly across the preview, long, exact-cap, and empty fixtures', async () => {
    const client = await connectClient();
    const storedLong = FIXTURE_LISTINGS.find(({ id }) => id === 'fixture-desk-007')!.description;
    expect(storedLong.length).toBeGreaterThan(MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH);
    expect(storedLong.length).toBeLessThan(MAX_LISTING_DESCRIPTION_LENGTH);

    const fetched = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-desk-007' } }));
    expect(fetched.listing.description).toBe(storedLong);
    expect(fetched.listing.description).toContain('\n');
    expect(fetched.listing.description.trimEnd().endsWith('reflected in the asking price.')).toBe(true);
    expect(fetched.listing.description_coverage).toBe('observed_full');

    const searched = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'drafting', location: 'bend' } }));
    expect(searched.listings.map((listing: { id: string }) => listing.id)).toEqual(['fixture-desk-007']);
    const preview = searched.listings[0].description as string;
    expect(preview.length).toBeLessThanOrEqual(MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH);
    expect(storedLong.startsWith(preview)).toBe(true);
    expect(searched.listings[0].description_coverage).toBe('preview');

    const capped = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-frame-008' } }));
    // Exactly at the cap is complete detail, not truncation.
    expect(capped.listing.description).toHaveLength(MAX_LISTING_DESCRIPTION_LENGTH);
    expect(capped.listing.description_coverage).toBe('observed_full');

    const empty = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-stool-009' } }));
    expect(empty.listing.description).toBe('');
    expect(empty.listing.description_coverage).toBe('observed_full');

    const bikeSearch = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'BIKE', location: 'portland' } }));
    expect(bikeSearch.listings[0].description).toBe(FIXTURE_LISTINGS[0]!.description);
    expect(bikeSearch.listings[0].description_coverage).toBe('preview');
  });

  it('passes through a bare pre-1.12 host listing without description_coverage', async () => {
    await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
    await service.close();
    const backend: MarketplaceBackend = {
      name: 'pre-coverage',
      search: () => [{ ...FIXTURE_LISTINGS[0]! }],
      fetch: () => ({ ...FIXTURE_LISTINGS[0]! })
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const searched = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
    expect(searched.listings[0]).toEqual(FIXTURE_LISTINGS[0]);
    const fetched = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    expect(fetched.listing).toEqual(FIXTURE_LISTINGS[0]);
    expect(fetched.listing.description_coverage).toBeUndefined();
  });

  it('refuses a host search listing that exceeds the preview bound while claiming preview coverage', async () => {
    await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
    await service.close();
    const oversized = 'x'.repeat(MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH + 1);
    const backend: MarketplaceBackend = {
      name: 'oversized-preview',
      search: () => [{ ...FIXTURE_LISTINGS[0]!, description: oversized, description_coverage: 'preview' as const }],
      fetch: () => ({ ...FIXTURE_LISTINGS[0]!, description: oversized, description_coverage: 'observed_full' as const })
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const searched = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
    expect(searched).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    // The bound is preview-specific: the same text as observed detail within the fetch cap stays valid.
    const fetched = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    expect(fetched.listing.description).toBe(oversized);
    expect(fetched.listing.description_coverage).toBe('observed_full');
  });

  // A host backend serving a currency outside the #315 pin fails closed on both surfaces.
  it('refuses a host-injected listing whose currency is not an upper-case 3-letter code', async () => {
    await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
    await service.close();
    const backend: MarketplaceBackend = {
      name: 'bad-currency',
      search: () => [{ ...FIXTURE_LISTINGS[0]!, currency: 'US' }],
      fetch: () => ({ ...FIXTURE_LISTINGS[0]!, currency: 'usd' })
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    const searched = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
    expect(searched).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    const fetched = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    expect(fetched).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
  });

  it('refuses an oversized host search listing regardless of the coverage label it omits or claims', async () => {
    await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
    await service.close();
    const oversized = 'x'.repeat(MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH + 1);
    for (const listing of [
      { ...FIXTURE_LISTINGS[0]!, description: oversized },
      { ...FIXTURE_LISTINGS[0]!, description: oversized, description_coverage: 'observed_full' as const }
    ]) {
      await Promise.allSettled(clients.splice(0).map((openClient) => openClient.close()));
      await service.close();
      const backend: MarketplaceBackend = {
        name: 'oversized-unlabeled',
        search: () => [listing],
        fetch: () => ({ ...listing, description_coverage: 'observed_full' as const })
      };
      await startServiceWith(backend, { error: vi.fn() });
      const client = await connectClient();
      const searched = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
      expect(searched).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    }
  });

  it('reports listing condition additively and keeps the absent state absent', async () => {
    const client = await connectClient();
    const bike = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-bike-001' } }));
    expect(bike.listing.condition).toBe('used_good');
    const shelf = structured(await client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-shelf-005' } }));
    expect(Object.hasOwn(shelf.listing, 'condition')).toBe(false);
    const search = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'Portland, OR' } }));
    const searchedBike = search.listings.find((listing: { id: string }) => listing.id === 'fixture-bike-001');
    expect(searchedBike.condition).toBe('used_good');
  });

  it('rejects all Origin headers before dispatching a tool', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const backend: MarketplaceBackend = { name: 'test', search: vi.fn(() => []), fetch: vi.fn(() => null) };
    await startServiceWith(backend, { error: vi.fn() });

    for (const origin of ['https://evil.example', 'null']) {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          origin
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } } })
      });
      expect(response.status).toBe(403);
      await response.text();
    }
    const originOnGet = await fetch(`${baseUrl}/mcp`, { headers: { origin: 'https://evil.example' } });
    expect(originOnGet.status).toBe(403);
    await originOnGet.text();
    expect(backend.search).not.toHaveBeenCalled();
  });

  it('serves a separate health endpoint and rejects other paths and methods', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBe('no-store');
    expect(await health.json()).toEqual({ ok: true });
    const wrongMethod = await fetch(`${baseUrl}/healthz`, { method: 'POST' });
    expect(wrongMethod.status).toBe(405);
    await wrongMethod.text();
    expect((await fetch(`${baseUrl}/missing`)).status).toBe(404);
    const wrongMcpMethod = await fetch(`${baseUrl}/mcp`);
    expect(wrongMcpMethod.status).toBe(405);
    expect(wrongMcpMethod.headers.get('allow')).toBe('POST');
    await wrongMcpMethod.text();
  });

  it('uses JSON-RPC InvalidParams for invalid and missing arguments, not tool error content', async () => {
    const invalidArguments: Array<[string, unknown]> = [
      ['marketplace_search', undefined],
      ['marketplace_search', []],
      ['marketplace_search', {}],
      ['marketplace_search', { query: '   ', location: 'portland' }],
      ['marketplace_search', { query: 'q', location: 'portland', extra: true }],
      ['marketplace_search', { query: 'q', location: 'portland', min_price: 5, max_price: 4 }],
      ['marketplace_search', { query: 'q', location: 'portland', min_price: -1 }],
      ['marketplace_search', { query: 'q', location: 'portland', limit: 1.5 }],
      ['marketplace_search', { query: 'q', location: 'portland', limit: 21 }],
      ['marketplace_search', { query: 'x'.repeat(257), location: 'portland' }],
      ['marketplace_search', { query: 'q', location: 'x'.repeat(257) }],
      ['marketplace_search', { query: 'q', location: '   ' }],
      ['marketplace_fetch', undefined],
      ['marketplace_fetch', {}],
      ['marketplace_fetch', { id: 'fixture-bike-001', url: 'https://example.com/marketplace/listing/fixture-bike-001' }],
      ['marketplace_fetch', { id: 'bad/id' }],
      ['marketplace_fetch', { url: 'data:text/plain;base64,SGVsbG8=' }],
      ['marketplace_fetch', { url: 'javascript:alert(1)' }],
      ['marketplace_fetch', { url: 'https://user:pass@example.com/listing' }],
      ['marketplace_fetch', { url: 'https://example.com', extra: true }],
      ['marketplace_fetch', { url: `https://example.com/${'x'.repeat(2040)}` }],
      ['marketplace_status', { extra: true }],
      ['marketplace_status', null],
      ['messenger_threads_list', { limit: 0 }],
      ['messenger_threads_list', { limit: 21 }],
      ['messenger_threads_list', { extra: true }],
      ['messenger_thread_read', undefined],
      ['messenger_thread_read', {}],
      ['messenger_thread_read', { thread_id: 'bad/id' }],
      ['messenger_thread_read', { thread_id: 'éclair' }],
      ['messenger_thread_read', { thread_id: 'x'.repeat(129) }],
      ['messenger_thread_read', { thread_id: 't-synth-0001', extra: true }],
      ['shopping_search', undefined],
      ['shopping_search', { query: 'solar', min_price: 5, max_price: 4 }],
      ['shopping_search', { query: 'solar', unexpected: true }],
      ['shopping_fetch', {}],
      ['shopping_fetch', { id: 'bad/id' }],
      ['shopping_fetch', { url: 'javascript:alert(1)' }],
      ['threads_posts_list', { limit: 0 }],
      ['threads_posts_list', { limit: 21 }],
      ['threads_posts_list', { limit: 1.5 }],
      ['threads_posts_list', { since: 'not-a-date' }],
      ['threads_posts_list', { since: '2025-99-99' }],
      ['threads_posts_list', { since: '2025-02-30' }],
      ['threads_posts_list', { since: '2025-13-01' }],
      ['threads_posts_list', { extra: true }],
      ['threads_replies_list', undefined],
      ['threads_replies_list', {}],
      ['threads_replies_list', { media_id: '' }],
      ['threads_replies_list', { media_id: 'synth-thread-001', extra: true }],
    ['threads_mentions_list', { limit: 0 }],
    ['threads_mentions_list', { limit: 21 }],
    ['threads_mentions_list', { limit: 1.5 }],
    ['threads_mentions_list', { since: 'not-a-date' }],
    ['threads_mentions_list', { since: '2025-02-30' }],
    ['threads_mentions_list', { extra: true }],
    // The own-profile input is empty by contract: no argument — least of all an account
    // selector — may be passed. (Omitting `arguments` entirely stays valid: it is `{}`.)
    ['threads_profile_get', { extra: true }],
    ['threads_profile_get', { id: 'synthetic-user-id' }],
    ['threads_profile_get', { threads_user_id: 'synthetic-user-id' }]
    ];
    for (const [name, argumentsValue] of invalidArguments) {
      let response: { status: number; body: any };
      if (name === 'marketplace_status' && argumentsValue === null) {
        const raw = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name, arguments: argumentsValue } })
        });
        response = { status: raw.status, body: await raw.json() };
      } else {
        response = await rawCall(name, argumentsValue);
      }
      const { status, body } = response;
      expect(status, `${name} with ${JSON.stringify(argumentsValue)}`).toBe(200);
      expect(body.error?.code, `${name} with ${JSON.stringify(argumentsValue)}`).toBe(ErrorCode.InvalidParams);
      expect(body.result).toBeUndefined();
    }
  });

  it('answers a tools/call notification with primitive arguments with a prompt 202', async () => {
    const startedAt = Date.now();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'marketplace_status', arguments: 'not-an-object' } })
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('answers a valid item in a batch even when another item has malformed arguments', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'marketplace_status', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'marketplace_status', arguments: 'not-an-object' } }
      ])
    });
    expect(response.status).toBe(200);
    const items = (await response.json()) as Array<{ id: number; result?: { structuredContent?: { backend?: string } }; error?: { code: number } }>;
    expect(items).toHaveLength(2);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(1)?.result?.structuredContent?.backend).toBe('fixture');
    // Batch items bypass the service pre-check; the SDK's protocol wrapper
    // reports structurally invalid items as InternalError, per item.
    expect(byId.get(2)?.error?.code).toBe(ErrorCode.InternalError);
  });

  it('accepts omitted status arguments and rejects malformed JSON and RPC envelopes separately', async () => {
    const status = await rawCall('marketplace_status', {});
    expect(status.body.result.structuredContent.backend).toBe('fixture');
    const omittedArguments = await rawCall('marketplace_status');
    expect(omittedArguments.body.result.structuredContent.backend).toBe('fixture');
    const malformed = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{not json'
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' }
    });
    const invalidRpc = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '1.0', method: 'tools/call', id: 3, params: { name: 'marketplace_status' } })
    });
    expect(invalidRpc.status).toBe(400);
    expect((await invalidRpc.json()).error.code).toBe(-32700);
  });

  it('bounds request bodies and enforces the MCP Accept header', async () => {
    const tooLarge = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ data: 'x'.repeat(70_000) })
    });
    expect(tooLarge.status).toBe(413);
    const unacceptable = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    });
    expect(unacceptable.status).toBe(406);
  });

  it('handles concurrent calls independently', async () => {
    const client = await connectClient();
    const [first, second, third] = await Promise.all([
      client.callTool({ name: 'marketplace_search', arguments: { query: 'chair', location: 'seattle' } }),
      client.callTool({ name: 'marketplace_fetch', arguments: { id: 'fixture-lamp-004' } }),
      client.callTool({ name: 'marketplace_status' })
    ]);
    expect(structured(first).listings[0].id).toBe('fixture-chair-002');
    expect(structured(second).listing.state).toBe('sold');
    expect(structured(third).schema_version).toBe(SCHEMA_VERSION);
  });

  it('bounds shutdown with both an in-flight backend call and a partial request body', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    let backendStarted!: () => void;
    let backendSignal!: AbortSignal;
    const logger = { error: vi.fn() };
    const started = new Promise<void>((resolve) => { backendStarted = resolve; });
    const backend: MarketplaceBackend = {
      name: 'test',
      search: (_input, signal) => {
        backendSignal = signal;
        backendStarted();
        return new Promise(() => {});
      },
      fetch: () => null
    };
    await startServiceWith(backend, logger);

    const partialReceived = new Promise<void>((resolve) => service.server.once('request', () => resolve()));
    const partial = httpRequest(new URL('/mcp', baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': '100'
      }
    });
    partial.on('error', () => {});
    partial.flushHeaders();
    partial.write('{"jsonrpc":');
    await partialReceived;

    const inFlight = fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } } })
    });
    void inFlight.catch(() => {});
    await started;

    let shutdownTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        service.close(),
        new Promise<never>((_, reject) => {
          shutdownTimeout = setTimeout(() => reject(new Error('Service shutdown exceeded the test budget')), 2_000);
        })
      ]);
    } finally {
      if (shutdownTimeout) clearTimeout(shutdownTimeout);
      partial.destroy();
    }
    expect(service.address()).toBeNull();
    expect(backendSignal.aborted).toBe(true);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('sanitizes invalid backend listings into runtime envelopes', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const logger = { error: vi.fn() };
    const backend: MarketplaceBackend = {
      name: 'test',
      search: () => [{ ...FIXTURE_LISTINGS[0]!, url: 'data:text/plain;base64,SGVsbG8=' }],
      fetch: () => null
    };
    await startServiceWith(backend, logger);
    const result = await rawCall('marketplace_search', { query: 'fixture', location: 'portland' });
    expect(result.body.result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(JSON.stringify(result.body)).not.toContain('data:text');
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it('returns typed not-configured Messenger failures without logging internal errors', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const logger = { error: vi.fn() };
    service = createMarketplaceService({
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      backendKind: 'facebook',
      messengerEnabled: false,
      logger
    });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;

    const result = structured(await (await connectClient()).callTool({ name: 'messenger_threads_list' }));
    expect(result).toEqual({ ok: false, error: { code: 'UPSTREAM_ERROR', message: 'The messenger surface is not configured on this deployment.' } });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('returns typed provider failures with validated metadata through the SDK', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const failures = [
      new ProviderError('AUTH_EXPIRED', 'Authentication expired.'),
      new ProviderError('LOGIN_REQUIRED', 'Sign in before searching.', { action_required: 'login', login_url: 'https://example.com/login', retry_after: 30 }),
      new ProviderError('CAPTCHA_REQUIRED', 'Complete the challenge.'),
      new ProviderError('SESSION_INVALID', 'The session is invalid.'),
      new ProviderError('RATE_LIMITED', 'Retry later.', { retry_after: 0 }),
      new ProviderError('UPSTREAM_ERROR', 'The provider is unavailable.'),
      new ProviderError('TIMEOUT', 'The provider timed out.')
    ];
    let failureIndex = 0;
    const backend: MarketplaceBackend = {
      name: 'provider-demo',
      search: () => { throw failures[failureIndex++]!; },
      fetch: () => null
    };
    await startServiceWith(backend, { error: vi.fn() });
    const client = await connectClient();
    for (const failure of failures) {
      const result = structured(await client.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } }));
      expect(result.error.code).toBe(failure.code);
      if (failure.code === 'LOGIN_REQUIRED') {
        expect(result.error).toEqual({ code: 'LOGIN_REQUIRED', message: 'Sign in before searching.', action_required: 'login', login_url: 'https://example.com/login', retry_after: 30 });
      }
    }
  });

  it('sanitizes malformed and non-Error backend failures', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const logger = { error: vi.fn() };
    const backend: MarketplaceBackend = {
      name: 'provider-demo',
      search: () => { throw Object.assign(new ProviderError('RATE_LIMITED', 'Wait before retrying.'), { metadata: { retry_after: 1.5 } }); },
      fetch: () => { throw null; }
    };
    await startServiceWith(backend, logger);
    const invalidMetadata = await rawCall('marketplace_search', { query: 'bike', location: 'portland' });
    const nonError = await rawCall('marketplace_fetch', { id: 'fixture-bike-001' });
    expect(invalidMetadata.body.result.structuredContent.error.code).toBe('INTERNAL_ERROR');
    expect(nonError.body.result.structuredContent.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(invalidMetadata.body)).not.toContain('1.5');
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it('aborts timed-out backend work and returns the typed deadline error', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    let receivedSignal!: AbortSignal;
    let rejectLate!: (error: Error) => void;
    let backendStarted!: () => void;
    const started = new Promise<void>((resolve) => { backendStarted = resolve; });
    const backend: MarketplaceBackend = {
      name: 'slow-provider',
      search: (_input, signal) => {
        receivedSignal = signal;
        backendStarted();
        return new Promise((_resolve, reject) => { rejectLate = reject; });
      },
      fetch: () => null
    };
    await startServiceWith(backend, { error: vi.fn() }, 25);
    const call = rawCall('marketplace_search', { query: 'bike', location: 'portland' });
    await started;
    const result = await call;
    expect(receivedSignal.aborted).toBe(true);
    expect(result.body.result.structuredContent.error).toEqual({ code: 'TIMEOUT', message: 'The backend operation exceeded its deadline.' });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    rejectLate(new Error('late backend rejection'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it('aborts cooperative backend work when the MCP client disconnects', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    let receivedSignal!: AbortSignal;
    let backendStarted!: () => void;
    const logger = { error: vi.fn() };
    const started = new Promise<void>((resolve) => { backendStarted = resolve; });
    const backend: MarketplaceBackend = {
      name: 'slow-provider',
      search: (_input, signal) => {
        receivedSignal = signal;
        backendStarted();
        return new Promise(() => {});
      },
      fetch: () => null
    };
    await startServiceWith(backend, logger);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    const disconnectingClient = new Client({ name: 'marketplace-disconnect-test', version: '1.0.0' });
    await disconnectingClient.connect(transport);
    const call = disconnectingClient.callTool({ name: 'marketplace_search', arguments: { query: 'bike', location: 'portland' } });
    void call.catch(() => {});
    await started;
    await transport.close();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(receivedSignal.aborted).toBe(true));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('clears the backend deadline timer when work succeeds', async () => {
    vi.useFakeTimers();
    try {
      await expect(runBackendOperation(() => 'done', 30_000, new AbortController().signal)).resolves.toBe('done');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start backend work when the MCP request signal is already aborted', async () => {
    const operation = vi.fn(() => 'unexpected');
    const controller = new AbortController();
    controller.abort(new Error('cancelled before execution'));
    await expect(runBackendOperation(operation, 30_000, controller.signal)).rejects.toThrow('cancelled before execution');
    expect(operation).not.toHaveBeenCalled();
  });

  it('validates backend timeout configuration strictly', () => {
    expect(parseBackendTimeout(undefined)).toBe(30_000);
    expect(() => parseBackendTimeout('')).toThrow();
    expect(() => parseBackendTimeout('0')).toThrow();
    expect(() => parseBackendTimeout('0.5')).toThrow();
    expect(() => parseBackendTimeout('60000')).toThrow();
    expect(() => parseBackendTimeout('30000')).not.toThrow();
    expect(() => createMarketplaceService({ backendTimeoutMs: 30_000 })).not.toThrow();
    expect(() => createMarketplaceService({ backendTimeoutMs: 0.5 })).toThrow();
    expect(() => createMarketplaceService({ backendTimeoutMs: 60_000 })).toThrow();
    const invalidBackend = { name: '   ', search: () => [], fetch: () => null } as MarketplaceBackend;
    expect(() => createMarketplaceService({ backend: invalidBackend })).toThrow();
  });

  it('sanitizes injected backend exceptions into runtime envelopes and logs server-side', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const logger = { error: vi.fn() };
    const backend: MarketplaceBackend = {
      name: 'test',
      search: () => { throw new Error('secret internal detail'); },
      fetch: () => { throw new Error('secret internal detail'); }
    };
    await startServiceWith(backend, logger);
    const result = await rawCall('marketplace_search', { query: 'fixture', location: 'portland' });
    expect(result.body.result.isError).toBe(true);
    expect(result.body.result.structuredContent).toEqual({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'The backend could not complete the request.' } });
    expect(result.body.result.content[0].text).toBe(JSON.stringify(result.body.result.structuredContent));
    expect(JSON.stringify(result.body)).not.toContain('secret internal detail');
    expect(logger.error).toHaveBeenCalledOnce();
  });
});

describe('production authorizer and messenger reauth wiring', () => {
  it('fails messenger_send closed with a deny-all authorizer when no grant-issuer secret is configured', async () => {
    const client = await connectClient();
    const sendInput = { thread_id: 't-synth-0001', message: 'Is the bike still available?', idempotency_token: 'idempotency-deny-all-0001' };
    const refusal = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(refusal.ok).toBe(false);
    expect(refusal.error.code).toBe('APPROVAL_REQUIRED');
    // The refusal must not have delivered anything: the fixture thread is unchanged.
    const thread = structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: sendInput.thread_id } }));
    expect(thread.ok).toBe(true);
    expect(thread.messages).toHaveLength(3);
    expect(thread.messages.every(({ sender }: { sender: string }) => sender === 'you')).toBe(false);
  });

  it('authorizes a correctly signed grant through the HMAC verifier and delivers the message', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef';
    service = createMarketplaceService({
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      grantIssuerSecret: secret,
      grantConsumptionStore: new InMemoryGrantConsumptionStore(),
      approvalGrant: (request) => signGrantFor(request, secret)
    });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const client = await connectClient();
    const sendInput = { thread_id: 't-synth-0001', message: 'Yes, it is available.', idempotency_token: 'idempotency-signed-ok-0001' };
    const sent = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(sent).toEqual({ ok: true, backend: 'fixture', thread_id: sendInput.thread_id, status: 'sent' });
    const thread = structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: sendInput.thread_id } }));
    expect(thread.ok).toBe(true);
    expect(thread.messages).toHaveLength(4);
    expect(thread.messages.at(-1)).toEqual({ sender: 'you', text: 'Yes, it is available. [idempotency-signed-ok-0001]' });
  });

  it('refuses a tampered grant signature and treats each signed envelope as single-use', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef';
    let tamperNext = false;
    service = createMarketplaceService({
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      grantIssuerSecret: secret,
      grantConsumptionStore: new InMemoryGrantConsumptionStore(),
      approvalGrant: (request) => {
        const presented: ApprovalGrant = {
          grant_id: `grant-${request.subjectDigest.slice(0, 16)}`,
          provider: request.provider,
          account: request.account,
          surface: request.surface,
          action: request.action,
          subject_digest: request.subjectDigest,
          expires_at: '2099-01-01T00:00:00.000Z'
        };
        // Sign over a different (tampered) grant so the presented signature does not verify.
        const signed: ApprovalGrant = tamperNext ? { ...presented, subject_digest: '0'.repeat(64) } : presented;
        return { grant: presented, signature: createHmac('sha256', secret).update(canonicalActionInput(signed), 'utf8').digest('hex') };
      }
    });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const client = await connectClient();
    const sendInput = { thread_id: 't-synth-0002', message: 'Would you accept a little less?', idempotency_token: 'idempotency-single-use-0001' };

    // 1. A signature that does not verify for the presented grant is refused; nothing is delivered.
    tamperNext = true;
    const tampered = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(tampered.ok).toBe(false);
    expect(tampered.error.code).toBe('ACTION_FORBIDDEN');
    expect(tampered.error.message).toBe('The presented grant does not carry a valid issuer signature.');
    expect(structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: sendInput.thread_id } })).messages).toHaveLength(2);

    // 2. A correctly signed grant for the same action is delivered and consumed.
    tamperNext = false;
    const first = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(first).toEqual({ ok: true, backend: 'fixture', thread_id: sendInput.thread_id, status: 'sent' });

    // 3. Resubmitting the SAME envelope is refused as already used; only one message was delivered.
    const second = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(second.ok).toBe(false);
    expect(second.error.code).toBe('ACTION_FORBIDDEN');
    expect(second.error.message).toBe('The approval grant has already been used.');
    expect(structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: sendInput.thread_id } })).messages).toHaveLength(3);
  });

  it('installs the HMAC verifier when a secret and the durable consumption store seam are configured', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef';
    service = createMarketplaceService({
      host: '127.0.0.1',
      port: 0,
      adminPort: 0,
      grantIssuerSecret: secret,
      grantConsumptionStore: new InMemoryGrantConsumptionStore(),
      approvalGrant: (request) => signGrantFor(request, secret)
    });
    await packageEntry.listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    baseUrl = `http://127.0.0.1:${address.port}`;
    const client = await connectClient();
    const sendInput = { thread_id: 't-synth-0003', message: 'Durable consumption state engaged.', idempotency_token: 'idempotency-durable-store-0001' };
    const sent = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
    expect(sent).toEqual({ ok: true, backend: 'fixture', thread_id: sendInput.thread_id, status: 'sent' });
    const thread = structured(await client.callTool({ name: 'messenger_thread_read', arguments: { thread_id: sendInput.thread_id } }));
    expect(thread.messages.at(-1)).toEqual({ sender: 'you', text: 'Durable consumption state engaged. [idempotency-durable-store-0001]' });
  });

  it('refuses send with the deny-all authorizer and warns once when a secret is set without durable consumption state', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef';
    vi.stubEnv('GRANT_ISSUER_SECRET', secret);
    vi.stubEnv('GRANT_STATE_PATH', '');
    const logger = { error: vi.fn() };
    try {
      service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, logger });
      await packageEntry.listen(service);
      const address = service.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      const client = await connectClient();
      const refusal = structured(await client.callTool({ name: 'messenger_send', arguments: { thread_id: 't-synth-0001', message: 'No durable state configured.', idempotency_token: 'idempotency-no-state-0001' } }));
      expect(refusal.ok).toBe(false);
      expect(refusal.error.code).toBe('APPROVAL_REQUIRED');
      expect(refusal.error.message).toBe('No approval authority is configured for write actions.');
      expect(logger.error).toHaveBeenCalledTimes(1);
      const message = String(logger.error.mock.calls[0]?.[0]);
      expect(message).toBe('GRANT_ISSUER_SECRET is set but no durable grant consumption state (GRANT_STATE_PATH) is configured; write actions remain deny-all.');
      expect(message).not.toContain(secret);
    } finally {
      await service.close();
    }
  });

  it('lets an explicit authorizer win even when a secret and GRANT_STATE_PATH are configured', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef';
    const stateDir = mkdtempSync(join(tmpdir(), 'marketplace-grant-state-path-'));
    vi.stubEnv('GRANT_ISSUER_SECRET', secret);
    vi.stubEnv('GRANT_STATE_PATH', stateDir);
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        authorizer: new UnverifiedGrantAuthorizer({ now: () => new Date('2098-01-01T00:00:00.000Z') }),
        approvalGrant: (request) => ({
          grant_id: `grant-${request.subjectDigest.slice(0, 16)}`,
          provider: request.provider,
          account: request.account,
          surface: request.surface,
          action: request.action,
          subject_digest: request.subjectDigest,
          expires_at: '2099-01-01T00:00:00.000Z'
        })
      });
      await packageEntry.listen(service);
      const address = service.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      baseUrl = `http://127.0.0.1:${address.port}`;
      const client = await connectClient();
      const sendInput = { thread_id: 't-synth-0004', message: 'Explicit authorizer wins.', idempotency_token: 'idempotency-explicit-0001' };
      // The unsigned grant is accepted, proving the explicit (non-HMAC) authorizer won.
      const sent = structured(await client.callTool({ name: 'messenger_send', arguments: sendInput }));
      expect(sent).toEqual({ ok: true, backend: 'fixture', thread_id: sendInput.thread_id, status: 'sent' });
    } finally {
      await service.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('exposes a separate messenger reauth loop and admin port when Messenger is enabled for Facebook', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-reauth-'));
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        messengerEnabled: true,
        messengerProfileDir: join(profileRoot, 'messenger'),
        facebookBaseUrl: 'http://127.0.0.1:3210',
        messengerReauthAdminPort: 0,
        messengerReauthViewerPort: 0
      });
      // The messenger scope owns its own reauth manager and admin, distinct from the marketplace ones.
      expect(service.messengerReauth).toBeDefined();
      expect(service.messengerAdmin).toBeDefined();
      expect(service.messengerReauth).not.toBe(service.reauth);
      expect(service.messengerAdmin).not.toBe(service.admin);
      await packageEntry.listen(service);
      const adminAddress = service.admin.address();
      const messengerAdminAddress = service.messengerAdmin?.address();
      if (!adminAddress || typeof adminAddress === 'string') throw new Error('Expected a marketplace admin address');
      if (!messengerAdminAddress || typeof messengerAdminAddress === 'string') throw new Error('Expected a messenger admin address');
      expect(adminAddress.port).not.toBe(messengerAdminAddress.port);
      // The messenger admin serves its own manager's status; both managers are idle and distinct.
      const messengerStatus = await fetch(`http://127.0.0.1:${messengerAdminAddress.port}/reauth/status`);
      expect(messengerStatus.status).toBe(200);
      expect(await messengerStatus.json()).toEqual({ phase: 'idle', lease: null, expiresAt: null, remainingMs: null });
      const marketplaceStatus = await fetch(`http://127.0.0.1:${adminAddress.port}/reauth/status`);
      expect(marketplaceStatus.status).toBe(200);
      expect(await marketplaceStatus.json()).toEqual({ phase: 'idle', lease: null, expiresAt: null, remainingMs: null });
    } finally {
      await service.close();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('lands the messenger reauth loop on the messenger inbox path by default', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-reauth-landing-'));
    const messengerBaseUrl = 'http://127.0.0.1:3210';
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        messengerEnabled: true,
        messengerProfileDir: join(profileRoot, 'messenger'),
        messengerBaseUrl,
        messengerReauthAdminPort: 0,
        messengerReauthViewerPort: 0
      });
      // Without a messengerReauthTargetUrl, the loop lands on the same page the session probe
      // uses (the inbox) instead of '/messages/', which auto-opens a thread.
      expect(service.messengerReauth?.targetUrl).toBe(
        new URL(FACEBOOK_MESSENGER_INBOX_PATH, messengerBaseUrl).href
      );
    } finally {
      await service.close();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('lets messengerReauthTargetUrl override the default messenger reauth landing', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-reauth-override-'));
    const overrideUrl = 'http://127.0.0.1:3210/override/';
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        messengerEnabled: true,
        messengerProfileDir: join(profileRoot, 'messenger'),
        messengerBaseUrl: 'http://127.0.0.1:3210',
        messengerReauthTargetUrl: overrideUrl,
        messengerReauthAdminPort: 0,
        messengerReauthViewerPort: 0
      });
      expect(service.messengerReauth?.targetUrl).toBe(overrideUrl);
    } finally {
      await service.close();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });

  it('does not construct a messenger reauth loop for a fixture deployment', async () => {
    expect(service.messengerReauth).toBeUndefined();
    expect(service.messengerAdmin).toBeUndefined();
    expect(service.messengerBrowser).toBeUndefined();
    expect(service.messengerProbe).toBeUndefined();
  });

  it('closes a messenger reauth built through the fake runtime seam during service shutdown', async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()));
    await service.close();
    const profileRoot = mkdtempSync(join(tmpdir(), 'marketplace-messenger-reauth-close-'));
    const runtime = new FakeReauthRuntime();
    try {
      service = createMarketplaceService({
        host: '127.0.0.1',
        port: 0,
        adminPort: 0,
        backendKind: 'facebook',
        messengerEnabled: true,
        messengerProfileDir: join(profileRoot, 'messenger'),
        messengerReauthRuntime: runtime,
        messengerReauthAdminPort: 0,
        messengerReauthViewerPort: 0
      });
      await packageEntry.listen(service);
      await expectCompletesWithin(service.close(), 3_000);
      expect(service.messengerReauth?.status()).toMatchObject({ phase: 'idle', lease: null });
    } finally {
      await service.close();
      await runtime.stopAll();
      rmSync(profileRoot, { recursive: true, force: true });
    }
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Builds a correctly signed approval-grant envelope for a validated action request, the way the
// approval-owning host (Miso/OpenClaw) would: the grant echoes the request's scope and payload
// digest, and the HMAC is computed over the grant's canonical form with the shared issuer secret.
function signGrantFor(request: ActionRequest, secret: string): SignedGrantEnvelope {
  const grant: ApprovalGrant = {
    grant_id: `grant-${request.subjectDigest.slice(0, 16)}`,
    provider: request.provider,
    account: request.account,
    surface: request.surface,
    action: request.action,
    subject_digest: request.subjectDigest,
    expires_at: '2099-01-01T00:00:00.000Z'
  };
  return {
    grant,
    signature: createHmac('sha256', secret).update(canonicalActionInput(grant), 'utf8').digest('hex')
  };
}

async function expectCompletesWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Operation did not complete within ${timeoutMs}ms`)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startServiceWith(
  backend: MarketplaceBackend,
  logger: Pick<Console, 'error'>,
  backendTimeoutMs?: number,
  browser?: BrowserSessionManager,
  reauthOptions: {
    browserProfileDir?: string;
    reauthRuntime?: FakeReauthRuntime;
    reauthAdminPort?: number;
    reauthViewerPort?: number;
    reauthTargetUrl?: string;
  } = {}
): Promise<void> {
  service = createMarketplaceService({
    host: '127.0.0.1',
    port: 0,
    adminPort: reauthOptions.reauthAdminPort ?? 0,
    backend,
    logger,
    ...(backendTimeoutMs !== undefined ? { backendTimeoutMs } : {}),
    ...(browser !== undefined ? { browser } : {}),
    ...(reauthOptions.browserProfileDir !== undefined ? { browserProfileDir: reauthOptions.browserProfileDir } : {}),
    ...(reauthOptions.reauthRuntime !== undefined ? { reauthRuntime: reauthOptions.reauthRuntime } : {}),
    ...(reauthOptions.reauthAdminPort !== undefined ? { adminPort: reauthOptions.reauthAdminPort } : {}),
    ...(reauthOptions.reauthViewerPort !== undefined ? { reauthViewerPort: reauthOptions.reauthViewerPort } : {}),
    ...(reauthOptions.reauthTargetUrl !== undefined ? { reauthTargetUrl: reauthOptions.reauthTargetUrl } : {})
  });
  await packageEntry.listen(service);
  const address = service.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
}
