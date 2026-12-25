import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DenyAllAuthorizer } from '../src/authorization.js';
import { FixtureBackend, type ConversationBackend, type MarketplaceBackend, type MautrixMetaBackend, type ThreadsBackend } from '../src/backend.js';
import { FixtureThreadsBackend } from '../src/fixtures.js';
import {
  TOOLS,
  registerMarketplaceTools,
  type AdvertisedTool,
  type MarketplaceToolOptions,
  type ToolEntry
} from '../src/tools.js';

/** A tool whose entry declares the capability it needs (conversation method or meta boundary method). */
type GatedTool = Extract<ToolEntry, { readonly requires: unknown }>;

/** The tools whose own entry declares a capability requirement. */
const gatedTools = TOOLS.filter((tool): tool is GatedTool => 'requires' in tool);

/** Which wired backend a gated entry reads its capability from, and which methods it requires. */
function capabilityGate(tool: GatedTool): { surface: 'conversations' | 'meta' | 'marketplace' | 'threads'; methods: [string, ...string[]] } {
  if ('metaMethod' in tool.requires) return { surface: 'meta', methods: [tool.requires.metaMethod] };
  if ('marketplaceMethods' in tool.requires) return { surface: 'marketplace', methods: [...tool.requires.marketplaceMethods] };
  if ('threadsMethod' in tool.requires) return { surface: 'threads', methods: [tool.requires.threadsMethod] };
  return { surface: 'conversations', methods: [tool.requires.method] };
}

/** A Threads backend that serves everything except the named method. */
function threadsBackendWithout(method: string): ThreadsBackend {
  const backend = new FixtureThreadsBackend();
  Object.defineProperty(backend, method, { value: undefined, configurable: true });
  return backend;
}

/** A minimal synthetic `mautrix-meta` boundary for registration-gate tests (no write methods exist on the type). */
function fakeMautrixMetaBackend(): MautrixMetaBackend {
  return {
    name: 'fixture-mautrix-meta',
    async listThreads() {
      return { threads: [], truncated: false };
    },
    async readThread() {
      return null;
    },
    async backfillThread(input) {
      return {
        messages: [],
        coverage: { window: 'backfill', before: input.before, scanned_rows: 0, has_more_before: false, truncated: false }
      };
    }
  };
}

/** A meta backend that serves everything except the named method. */
function mautrixMetaWithout(method: string): MautrixMetaBackend {
  const backend = fakeMautrixMetaBackend();
  Object.defineProperty(backend, method, { value: undefined, configurable: true });
  return backend;
}

/** A primary marketplace backend that serves everything except the named method. */
function fixtureBackendWithout(method: string): FixtureBackend {
  const backend = new FixtureBackend();
  Object.defineProperty(backend, method, { value: undefined, configurable: true });
  return backend;
}

async function listToolNames(options: MarketplaceToolOptions, primary: MarketplaceBackend = new FixtureBackend()): Promise<string[]> {
  const server = new Server({ name: 'tools-registry-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'tools-registry-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, primary, { error: () => undefined }, options);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return (await client.listTools()).tools.map(({ name }) => name);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

/** Calls one tool over an in-memory session and returns its structured result. */
async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const server = new Server({ name: 'tools-registry-test', version: '1.0.0' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'tools-registry-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  registerMarketplaceTools(server, new FixtureBackend(), { error: () => undefined }, { conversations: new FixtureBackend(), authorizer: new DenyAllAuthorizer() });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name, arguments: args });
    return (result.structuredContent ?? {}) as Record<string, unknown>;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

/** A conversation backend that serves the reads but not the named method. */
function conversationBackendWithout(method: string): ConversationBackend {
  const backend = new FixtureBackend();
  Object.defineProperty(backend, method, { value: undefined, configurable: true });
  return backend;
}

describe('tool registry declaration', () => {
  it('declares the capability requirement of each gated tool on the tool entry itself', () => {
    // The gate reads the requirement off the entry, so the gated set is the declared set: a tool
    // that needs a backend capability cannot be registered without saying which one. The three
    // messenger_meta_* entries (#195) declare their requirement against the read-only
    // mautrix-meta boundary, never against a conversation-backend method.
    expect(gatedTools.map(({ name }) => name).sort()).toEqual([
      'consumer_threads_list',
      'consumer_threads_search',
      'marketplace_listing_edit',
      'marketplace_listing_mark_sold',
      'marketplace_listing_publish',
      'marketplace_listing_remove',
      'marketplace_my_listings',
      'marketplace_saved_listings',
      'marketplace_seller_info',
      'messenger_meta_thread_backfill',
      'messenger_meta_thread_read',
      'messenger_meta_threads_list',
      'messenger_prepare',
      'messenger_send',
      'threads_profile_get'
    ]);
    const conversations = new FixtureBackend();
    const meta = fakeMautrixMetaBackend();
    const marketplace = new FixtureBackend();
    const threads = new FixtureThreadsBackend();
    for (const tool of gatedTools) {
      const gate = capabilityGate(tool);
      const backend = gate.surface === 'meta' ? meta : gate.surface === 'marketplace' ? marketplace : gate.surface === 'threads' ? threads : conversations;
      for (const method of gate.methods) {
        expect(typeof Reflect.get(backend, method)).toBe('function');
      }
    }
  });

  // 30s headroom: v8 coverage pushed this ~4.6s test past vitest's default 5s budget (#382).
  it('registers a gated tool only when the wired backend provides the declared capability', async () => {
    const declaredNames = TOOLS.map(({ name }) => name).sort();
    // One fully-wired registration suffices; per-iteration copies re-asserted the same result (#382).
    const withCapability = await listToolNames({
      conversations: new FixtureBackend(),
      metaConversations: fakeMautrixMetaBackend(),
      threads: new FixtureThreadsBackend(),
      authorizer: new DenyAllAuthorizer()
    });
    expect(withCapability.sort()).toEqual(declaredNames);

    for (const tool of gatedTools) {
      // The wired backend serving everything except a declared method withholds that tool and only
      // tools: the gate neither over-filters nor advertises the gated one. The dropped method is the
      // first declared one; where another gated entry requires the same method (publish and
      // my_listings share `listOwnListings`), it is withheld in the same registration, which is the
      // honest expectation rather than an over-filter.
      const gate = capabilityGate(tool);
      const alsoDropped: string[] = gatedTools
        .filter((other) => other !== tool)
        .filter((other) => {
          const otherGate = capabilityGate(other);
          return otherGate.surface === gate.surface && otherGate.methods.includes(gate.methods[0]);
        })
        .map(({ name }) => name);
      const withoutCapability = await listToolNames(
        gate.surface === 'meta'
          ? { conversations: new FixtureBackend(), metaConversations: mautrixMetaWithout(gate.methods[0]), threads: new FixtureThreadsBackend(), authorizer: new DenyAllAuthorizer() }
          : gate.surface === 'threads'
            ? { conversations: new FixtureBackend(), metaConversations: fakeMautrixMetaBackend(), threads: threadsBackendWithout(gate.methods[0]), authorizer: new DenyAllAuthorizer() }
            : { conversations: gate.surface === 'marketplace' ? new FixtureBackend() : conversationBackendWithout(gate.methods[0]), metaConversations: fakeMautrixMetaBackend(), threads: new FixtureThreadsBackend(), authorizer: new DenyAllAuthorizer() },
        gate.surface === 'marketplace' ? fixtureBackendWithout(gate.methods[0]) : new FixtureBackend()
      );
      expect(withoutCapability.sort()).toEqual(declaredNames.filter((name) => name !== tool.name && !alsoDropped.includes(name)));
    }
  }, 30_000);

  it('registers the mautrix-meta tools only while a meta backend is wired at all (#195)', async () => {
    const metaNames = ['messenger_meta_threads_list', 'messenger_meta_thread_read', 'messenger_meta_thread_backfill'];
    // No meta wiring: none of the three appear, and the rest of the registry is untouched.
    const withoutMeta = await listToolNames({ conversations: new FixtureBackend(), threads: new FixtureThreadsBackend(), authorizer: new DenyAllAuthorizer() });
    for (const name of metaNames) expect(withoutMeta).not.toContain(name);
    expect(withoutMeta.sort()).toEqual(TOOLS.map(({ name }) => name).filter((name) => !metaNames.includes(name)).sort());
    // Wired: all three appear.
    const withMeta = await listToolNames({ conversations: new FixtureBackend(), metaConversations: fakeMautrixMetaBackend(), threads: new FixtureThreadsBackend(), authorizer: new DenyAllAuthorizer() });
    for (const name of metaNames) expect(withMeta).toContain(name);
  });
});

describe('tools/list payload caching (#266)', () => {
  // Writable view of the production projection so the freeze tests can attempt the writes the
  // readonly type forbids; derived from it, so the shapes cannot drift.
  type WritableAdvertisedTool = { -readonly [K in keyof AdvertisedTool]: AdvertisedTool[K] };

  /** Registers against a capturing fake server and returns the registered ListTools handler. */
  function listHandler(): () => { tools: WritableAdvertisedTool[] } {
    let list: (() => { tools: WritableAdvertisedTool[] }) | undefined;
    const server = {
      registerCapabilities: () => undefined,
      setRequestHandler: (schema: unknown, handler: () => { tools: WritableAdvertisedTool[] }) => {
        if (schema === ListToolsRequestSchema) list = handler;
      }
    };
    registerMarketplaceTools(server as unknown as Server, new FixtureBackend(), { error: () => undefined }, {
      conversations: new FixtureBackend(),
      metaConversations: fakeMautrixMetaBackend(),
      threads: new FixtureThreadsBackend(),
      authorizer: new DenyAllAuthorizer()
    });
    if (!list) throw new Error('registerMarketplaceTools did not register a ListTools handler');
    return list;
  }

  it('serves cached projections to later registrations instead of re-converting', () => {
    // The stateless transport builds a fresh server and re-registers the tools per HTTP POST, so
    // the cache is observable across registrations: reference identity of every projected tool
    // shows a second registration reuses the conversions instead of paying them again.
    const first = listHandler()().tools;
    const second = listHandler()().tools;
    expect(first.map(({ name }) => name).sort()).toEqual(TOOLS.map(({ name }) => name).sort());
    expect(second).toHaveLength(first.length);
    for (const [index, tool] of second.entries()) expect(tool).toBe(first[index]);
  });

  it('freezes cached projections so no consumer can corrupt a later response', () => {
    // The same projection object is served to every registration and request, so a write to it or to
    // its advertised JSON Schema must fail instead of leaking into later tools/list responses.
    const tools = listHandler()().tools;
    expect(Object.isFrozen(tools)).toBe(true);
    expect(() => {
      tools.pop();
    }).toThrow(TypeError);
    for (const tool of tools) {
      expect(Object.isFrozen(tool)).toBe(true);
      expect(Object.isFrozen(tool.inputSchema)).toBe(true);
      expect(Object.isFrozen(tool.outputSchema)).toBe(true);
      expect(() => {
        tool.description = 'mutated';
      }).toThrow(TypeError);
      expect(() => {
        tool.inputSchema.type = 'mutated';
      }).toThrow(TypeError);
    }
    const searchProperties = tools.find(({ name }) => name === 'marketplace_search')?.inputSchema.properties as
      | Record<string, unknown>
      | undefined;
    if (!searchProperties) throw new Error('marketplace_search must advertise an object input schema');
    expect(Object.isFrozen(searchProperties)).toBe(true);
    expect(() => {
      searchProperties.query = 'mutated';
    }).toThrow(TypeError);

    const later = listHandler()().tools;
    expect(later.map(({ name }) => name).sort()).toEqual(TOOLS.map(({ name }) => name).sort());
    expect(later.find(({ name }) => name === 'marketplace_search')?.inputSchema.type).toBe('object');
  });

  it('keeps the per-tool schema adjustments in the cached projections', () => {
    const tools = listHandler()().tools;
    const search = tools.find(({ name }) => name === 'marketplace_search');
    expect(search?.inputSchema?.description).toBe('min_price must be less than or equal to max_price.');
    const fetchTool = tools.find(({ name }) => name === 'marketplace_fetch');
    expect(fetchTool?.inputSchema?.oneOf).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.inputSchema?.type).toBe('object');
      expect(tool.outputSchema).toBeDefined();
    }
  });
});

describe('consumer discovery tools over the fixture backend', () => {
  it('lists synthetic personal threads with fixture-complete coverage', async () => {
    const output = await callTool('consumer_threads_list', { limit: 2 });
    expect(output.ok).toBe(true);
    expect(output.truncated).toBe(true);
    const threads = output.threads as Array<{ thread_id: string; route: string }>;
    expect(threads).toHaveLength(2);
    expect(threads.every(({ route }) => route === 'plain')).toBe(true);
    expect(output.coverage).toEqual({ threads_observed: 3, window: 'recent-load', complete: true });
  });

  it('searches synthetic threads in memory with field provenance', async () => {
    const output = await callTool('consumer_threads_search', { query: 'BIKE' });
    expect(output.ok).toBe(true);
    const matches = output.matches as Array<{ thread_id: string; matched_on: string[] }>;
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ thread_id: 't-synth-0001', matched_on: ['preview'] });
    expect(output.coverage).toMatchObject({ complete: true, searchable_fields: ['participants', 'preview'] });

    // Participant labels are their own allowlisted field: a name match reports participants,
    // never preview.
    const byParticipant = await callTool('consumer_threads_search', { query: 'seller' });
    const participantMatches = byParticipant.matches as Array<{ thread_id: string; matched_on: string[] }>;
    expect(participantMatches.length).toBeGreaterThanOrEqual(1);
    for (const match of participantMatches) expect(match.matched_on).toEqual(['participants']);

    const noMatch = await callTool('consumer_threads_search', { query: 'kayak' });
    expect(noMatch.matches).toEqual([]);
    expect(noMatch.truncated).toBe(false);
    // The fixture window is complete by construction, so this empty result is a definitive one;
    // the Facebook backend would report the same shape with `complete: false`.
    expect((noMatch.coverage as { complete: boolean }).complete).toBe(true);
  });

  it('rejects control characters in the query as malformed arguments', async () => {
    await expect(callTool('consumer_threads_search', { query: 'bike\u0000stuff' })).rejects.toThrow();
    await expect(callTool('consumer_threads_search', { query: 'bike\nstuff' })).rejects.toThrow();
  });
});

