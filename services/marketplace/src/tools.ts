import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ProviderError, SurfaceDisabledError, renderDeliveredMessage, type ConversationBackend, type EventsBackend, type ListingEditReceipt, type ListingMarkSoldReceipt, type ListingPublishReceipt, type ListingRemoveReceipt, type MautrixMetaBackend, type MarketplaceBackend, type ShoppingBackend, type ThreadsBackend } from './backend.js';
import type { ProviderSessionAssessment } from './browser.js';
import {
  authorizeAction,
  DenyAllAuthorizer,
  subjectDigest,
  type ActionAuthorizer,
  type ActionDefinition,
  type ActionRequest
} from './authorization.js';
import {
  fetchInputSchema,
  fetchOutputSchema,
  threadsListInputSchema,
  threadsListOutputSchema,
  threadReadInputSchema,
  threadReadOutputSchema,
  threadBackfillInputSchema,
  threadBackfillOutputSchema,
  threadSendInputSchema,
  sendOutputSchema,
  threadPrepareInputSchema,
  prepareOutputSchema,
  SCHEMA_VERSION,
  searchInputSchema,
  searchOutputSchema,
  searchSuccessSchema,
  SERVICE_VERSION,
  statusInputSchema,
  statusOutputSchema,
  type MarketplaceSearchCoverage,
  type MarketplaceSearchFilterReport,
  type SurfaceSessionStatus,
  providerErrorSchema,
  runtimeFailureSchema,
  savedListingsInputSchema,
  savedListingsOutputSchema,
  sellerInfoInputSchema,
  sellerInfoOutputSchema,
  ownListingsInputSchema,
  ownListingsOutputSchema,
  listingPrepareInputSchema,
  listingPrepareOutputSchema,
  listingPublishInputSchema,
  listingPublishOutputSchema,
  listingEditInputSchema,
  listingEditOutputSchema,
  markListingSoldInputSchema,
  markListingSoldOutputSchema,
  removeListingInputSchema,
  removeListingOutputSchema,
  canonicalizeProspectiveListing,
  type RuntimeFailure,
  type ThreadSendInput,
  type ConversationThreadMessages,
  shoppingSearchInputSchema,
  shoppingFetchInputSchema,
  shoppingSearchOutputSchema,
  shoppingFetchOutputSchema,
  eventsSearchInputSchema,
  eventsFetchInputSchema,
  eventsSearchOutputSchema,
  eventsFetchOutputSchema,
  threadsMentionsListInputSchema,
  threadsMentionsListOutputSchema,
  threadsProfileGetInputSchema,
  threadsProfileGetOutputSchema,
  threadsPostsListInputSchema,
  threadsRepliesListInputSchema,
  threadsPostsListOutputSchema,
  threadsRepliesListOutputSchema,
  consumerThreadsListInputSchema,
  consumerThreadsListOutputSchema,
  consumerThreadsSearchInputSchema,
  consumerThreadsSearchOutputSchema
} from './domain.js';
import { applyMarketplaceSearchFilters } from './marketplace-search-filters.js';

const marketplaceScope = { provider: 'facebook', account: 'default', surface: 'marketplace' } as const;
const messengerScope = { provider: 'facebook', account: 'default', surface: 'messenger' } as const;
// The experimental mautrix-meta transport keeps its own surface (#195): its tools are registered
// only through a backend wired on the MautrixMetaBackend boundary, so a browser-scope wiring can
// never advertise them and the experimental path stays distinguishable in every action scope.
const messengerMetaScope = { provider: 'facebook', account: 'default', surface: 'messenger_meta' } as const;
const shoppingScope = { provider: 'ebay', account: 'default', surface: 'shopping' } as const;
const eventsScope = { provider: 'ticketmaster', account: 'default', surface: 'events' } as const;
const socialScope = { provider: 'threads', account: 'default', surface: 'social' } as const;

/**
 * The conversation backend methods a tool may require. Only the method keys of
 * `ConversationBackend` qualify — including its optional methods, which a host backend may
 * legitimately omit (#79 consumer discovery) — so naming a method that does not exist is a
 * compile error instead of a tool that silently never registers.
 */
type ConversationBackendMethod = {
  [K in keyof ConversationBackend]: NonNullable<ConversationBackend[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof ConversationBackend];

/**
 * The `mautrix-meta` backend methods a tool may require. Same mapped-type rule as
 * `ConversationBackendMethod`: naming a method that does not exist on the read-only boundary is
 * a compile error, and the boundary declares no write method at all, so a write-class tool
 * cannot declare a requirement here without first widening the boundary type in review.
 */
type MautrixMetaBackendMethod = {
  [K in keyof MautrixMetaBackend]: NonNullable<MautrixMetaBackend[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof MautrixMetaBackend];

/**
 * The primary marketplace backend methods a tool may require. Same mapped-type rule as the
 * other requirement types: naming a method that does not exist on `MarketplaceBackend` is a
 * compile error instead of a tool that silently never registers. Saved-listing discovery (#279)
 * is the first method gated this way — the capability belongs to the marketplace backend itself,
 * not to a side surface.
 */
type MarketplaceBackendMethod = {
  [K in keyof MarketplaceBackend]: NonNullable<MarketplaceBackend[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof MarketplaceBackend];

/**
 * The Threads backend methods a tool may require (#283). Same mapped-type rule as the other
 * requirement types: naming a method that does not exist on `ThreadsBackend` is a compile error,
 * so a capability no Threads backend serves cannot advertise a tool that would fail at call time.
 */
type ThreadsBackendMethod = {
  [K in keyof ThreadsBackend]: NonNullable<ThreadsBackend[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof ThreadsBackend];

/**
 * A backend capability a tool needs before it may be registered. The requirement rides on the
 * tool entry itself, so a gated tool cannot be forgotten by a separate gate list. Today the
 * capability is a conversation backend method, a `mautrix-meta` boundary method, primary
 * marketplace backend methods all of which must be provided (#279, #223), or a Threads backend
 * method (#283) — the only surfaces gated per method — so every variant denies the other
 * surfaces' keys and a requirement naming two surfaces' methods is a compile error rather than
 * a tool whose gate silently prefers one key.
 */
type ToolRequirement =
  | {
    /** The conversation backend method that must exist for the tool to be usable. */
    readonly method: ConversationBackendMethod;
    readonly metaMethod?: never;
    readonly marketplaceMethod?: never;
    readonly marketplaceMethods?: never;
    readonly threadsMethod?: never;
  }
  | {
    /** The `mautrix-meta` boundary method that must exist for the tool to be usable (#195). */
    readonly metaMethod: MautrixMetaBackendMethod;
    readonly method?: never;
    readonly marketplaceMethod?: never;
    readonly marketplaceMethods?: never;
    readonly threadsMethod?: never;
  }
  | {
    /**
     * The primary marketplace backend methods that must ALL exist for the tool to be usable (#279).
     * A tool whose advertised contract depends on more than one capability — the approved publish
     * (#223) needs the create path AND the own-listings read its reconcile-before-retry directive
     * points at — names every one, so the gate cannot advertise half a contract.
     */
    readonly marketplaceMethods: readonly [MarketplaceBackendMethod, ...MarketplaceBackendMethod[]];
    readonly method?: never;
    readonly metaMethod?: never;
    readonly threadsMethod?: never;
    readonly marketplaceMethod?: never;
  }
  | {
    /** The Threads social backend method that must exist for the tool to be usable (#283). */
    readonly threadsMethod: ThreadsBackendMethod;
    readonly method?: never;
    readonly metaMethod?: never;
    readonly marketplaceMethod?: never;
    readonly marketplaceMethods?: never;
  };

/** The shape every TOOLS entry declares. */
interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly definition: ActionDefinition;
  /** The capability the wired conversation backend must provide; the tool is registered only when it does. */
  readonly requires?: ToolRequirement;
}

/**
 * Whether two tool names are the same name.
 *
 * Both directions must hold, so a literal name never matches a widened one: a name typed as
 * `string` stands for any name, and treating it as equal to every literal would blame a tool
 * that is not duplicated.
 */
type SameToolName<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Whether a tool table declares `Name` in its tail. */
type TailDeclaresName<Name extends string, T extends readonly { readonly name: string }[]> = T extends readonly [
  infer Head extends { readonly name: string },
  ...infer Rest extends readonly { readonly name: string }[]
]
  ? (SameToolName<Head['name'], Name> extends true ? true : TailDeclaresName<Name, Rest>)
  : false;

/**
 * The names a TOOLS table declares more than once.
 *
 * A name is repeated when a later entry declares the same name, so every repeated name is
 * collected from the entry that opens the repeat; a name declared once never enters the union.
 * An entry whose name is not a literal cannot be matched against any other entry, so it never
 * names a duplicate — the runtime half of the guard covers that table instead.
 */
type DuplicatedToolNames<T extends readonly { readonly name: string }[]> = T extends readonly [
  infer Head extends { readonly name: string },
  ...infer Rest extends readonly { readonly name: string }[]
]
  ? (string extends Head['name']
      ? never
      : TailDeclaresName<Head['name'], Rest> extends true
        ? Head['name']
        : never)
    | DuplicatedToolNames<Rest>
  : never;

/**
 * Refuse a registry that declares the same tool name twice.
 *
 * Every per-name lookup in this module is derived from the TOOLS table, so a repeated name
 * collapses silently: the later entry wins the lookup, the earlier tool is never served with its
 * own schemas, and the derived definition map loses a key its own type still claims is present.
 *
 * The type parameter carries the compile-time half of the guard. While the table is a literal
 * tuple of literal names, a repeated name makes the argument type demand that duplicate
 * explicitly, so the call site does not compile and the error names the offending tool. The
 * runtime half covers what the types cannot reach — a table assembled dynamically, or a name
 * widened away from its literal — and fails loudly instead of serving a collapsed registry.
 */
export function assertUniqueToolNames<T extends readonly { readonly name: string }[]>(
  tools: T & ([DuplicatedToolNames<T>] extends [never] ? unknown : { readonly duplicateToolNames: DuplicatedToolNames<T> })
): void {
  const seen = new Set<string>();
  for (const { name } of tools) {
    if (seen.has(name)) {
      throw new Error(`Duplicate tool name in the tool registry: ${name}`);
    }
    seen.add(name);
  }
}

export const TOOLS = [
  {
    name: 'marketplace_search',
    description: 'Search marketplace listings. Read-only. Each result is one bounded observed window, never the provider catalog: coverage reports the observed card count, whether the window was truncated by a scan/output limit or dropped a valid card, and whether the provider confirmed the set was exhausted — completeness is never claimed just because fewer than the limit were returned. Optional filters (conditions, max_age_days, delivery, sort) apply to that observed window only, never to the whole-market search or the provider ranking. The result reports which requested dimensions were applied and which this backend cannot observe. A filter never matches a listing whose fact was not observed, and no filter adds a provider request or a provider-side parameter.',
    inputSchema: searchInputSchema,
    outputSchema: searchOutputSchema,
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'marketplace_fetch',
    description: 'Fetch one marketplace listing by ID or canonical URL. Does not fetch remote URLs.',
    inputSchema: fetchInputSchema,
    outputSchema: fetchOutputSchema,
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'marketplace_saved_listings',
    description: 'List the listings saved by the account behind the configured marketplace backend. Read-only: saving and unsaving are outside this tool. Results are one bounded page with truthful coverage — next_cursor appears only when a safe continuation exists, coverage says whether the provider set was exhausted, and a saved bookmark whose record cannot be read is named in unavailable_ids instead of vanishing. Registered only when the configured backend implements a validated saved-listings read path; no page navigation to a caller-supplied URL is ever performed.',
    inputSchema: savedListingsInputSchema,
    outputSchema: savedListingsOutputSchema,
    requires: { marketplaceMethods: ['listSavedListings'] },
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'marketplace_seller_info',
    description: 'Look up bounded seller reputation for one marketplace listing by ID or canonical URL: rating on a pinned 0-5 scale, rating count, and feedback attributes, all attributed to that listing\'s own seller. Read-only and data-minimized: nulls distinguish unobserved from verified-empty, and there is no profile URL, contact field, people search, or inferred trust score. Registered only when the configured backend implements a validated seller-reputation read path; a caller-supplied URL is resolved to its item id and never fetched from the supplied origin.',
    inputSchema: sellerInfoInputSchema,
    outputSchema: sellerInfoOutputSchema,
    requires: { marketplaceMethods: ['getSellerReputation'] },
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'marketplace_my_listings',
    description: 'List the operator\'s OWN marketplace listings — the seller-management surface — as one bounded page. Read-only: it performs no provider write and saves nothing. Each listing carries a seller-facing status (active, pending, sold, or draft); an optional status filter narrows the set; the page echoes the owning account identity, the observed set size, and a sha-256 digest of the returned window, and offers a safe continuation cursor with truthful coverage. Registered only when the configured backend implements a validated own-listings read path; the live seller surface is unvalidated, so the fixture backend is the reference implementation.',
    inputSchema: ownListingsInputSchema,
    outputSchema: ownListingsOutputSchema,
    requires: { marketplaceMethods: ['listOwnListings'] },
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'marketplace_listing_prepare',
    description: 'Validate and canonicalize a prospective marketplace listing entirely locally and return the canonical payload with its authorization digest. Makes no provider call and needs no approval, but grants no approval and never publishes or schedules anything: the result is always status draft, published false, scheduled false. Text is trimmed and whitespace-collapsed, currency is upper-cased to a supported ISO 4217 code, and no image is fetched. A later approved publish would be authorized against the returned subject_digest.',
    inputSchema: listingPrepareInputSchema,
    outputSchema: listingPrepareOutputSchema,
    definition: { riskClass: 'prepare', scope: marketplaceScope }
  },
  {
    name: 'marketplace_listing_publish',
    description: 'Publish one previously prepared marketplace listing, authorized by a single-use approval grant bound to the exact prepared payload. This is a real external write: it submits the canonical_listing and idempotency_token returned by marketplace_listing_prepare unchanged, adding or resolving no field after authorization, and is registered only when the configured backend implements both a validated provider create path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed publish (canonical listing id and URL) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original create instead of a second publish. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing publishes autonomously.',
    inputSchema: listingPublishInputSchema,
    outputSchema: listingPublishOutputSchema,
    requires: { marketplaceMethods: ['publishListing', 'listOwnListings'] },
    definition: { riskClass: 'send', scope: marketplaceScope }
  },
  {
    name: 'marketplace_listing_edit',
    description: 'Edit one of the operator\'s OWN marketplace listings, authorized by a single-use approval grant bound to the exact edit payload: the listing id, the explicit edit operation marker, the expected current state — status and updated_at read from marketplace_my_listings, plus the old photo set whenever the photo set changes (that read carries no images, so the caller declares the set currently on the listing and the backend re-verifies it) — and the explicitly changed fields only — omitted fields keep their current values, and a new photo set replaces the old set whole, never appending. This is a real external write and a separate action from marketplace_listing_publish: a publish approval can never authorize an edit, and an edit never changes the listing status. The backend verifies the listing is still in the operator\'s own set and its current state still matches the expectation before applying anything, so a stale expectation fails closed with nothing applied. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed edit (the updated record) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing edits autonomously.',
    inputSchema: listingEditInputSchema,
    outputSchema: listingEditOutputSchema,
    requires: { marketplaceMethods: ['editListing', 'listOwnListings'] },
    definition: { riskClass: 'send', scope: marketplaceScope }
  },
  {
    name: 'marketplace_listing_mark_sold',
    description: 'Mark one active marketplace listing as sold, authorized by a single-use approval grant bound to the exact listing and idempotency token. This is a real external write: it transitions the listing status from active to sold, and is registered only when the configured backend implements both a validated provider status-transition path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed transition (canonical listing id) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original transition instead of a second mark-sold. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing marks sold autonomously.',
    inputSchema: markListingSoldInputSchema,
    outputSchema: markListingSoldOutputSchema,
    requires: { marketplaceMethods: ['markListingSold', 'listOwnListings'] },
    definition: { riskClass: 'send', scope: marketplaceScope }
  },
  {
    name: 'marketplace_listing_remove',
    description: 'Permanently remove one marketplace listing, authorized by a single-use approval grant bound to the exact listing and idempotency token. This is a real external write and a permanent deletion — distinct from the mark-sold transition, which only changes a listing\'s status — and is registered only when the configured backend implements both a validated provider removal path and the marketplace_my_listings read that reconciliation depends on. The grant must be signed by the approval authority and is consumed on first use; a deployment with no grant authority refuses it and never self-approves. The outcome distinguishes a provider-confirmed removal (canonical listing id) from an unconfirmed submit reported as unknown, and an unconfirmed submit is never resent: reconcile via marketplace_my_listings before any retry, which needs a fresh approval — that retry stays safe because the backend dedupes the idempotency token, bound to the exact payload, so a repeated token resolves to the original removal instead of a second delete. Challenge, checkpoint, or 2FA states are reported for the manual re-auth flow and nothing removes autonomously.',
    inputSchema: removeListingInputSchema,
    outputSchema: removeListingOutputSchema,
    requires: { marketplaceMethods: ['removeListing', 'listOwnListings'] },
    definition: { riskClass: 'send', scope: marketplaceScope }
  },
  {
    name: 'marketplace_status',
    description: 'Report service and schema versions, the configured backend name, and the per-surface Facebook session state (marketplace and messenger).',
    inputSchema: statusInputSchema,
    outputSchema: statusOutputSchema,
    definition: { riskClass: 'read', scope: marketplaceScope }
  },
  {
    name: 'shopping_search',
    description: 'Search one configured shopping source for products with prices, availability, and provenance. Read-only.',
    inputSchema: shoppingSearchInputSchema,
    outputSchema: shoppingSearchOutputSchema,
    definition: { riskClass: 'read', scope: shoppingScope }
  },
  {
    name: 'shopping_fetch',
    description: 'Fetch one product offer by canonical ID or URL from the configured shopping source. Read-only.',
    inputSchema: shoppingFetchInputSchema,
    outputSchema: shoppingFetchOutputSchema,
    definition: { riskClass: 'read', scope: shoppingScope }
  },
  {
    name: 'events_search',
    description: 'Search one configured events source for read-only availability: on-sale status, date/time, price ranges, and venue. Filter by city, country, state or province, and classification; sort by date or relevance; page through results with validated coverage. Read-only.',
    inputSchema: eventsSearchInputSchema,
    outputSchema: eventsSearchOutputSchema,
    definition: { riskClass: 'read', scope: eventsScope }
  },
  {
    name: 'events_fetch',
    description: "Fetch one event's read-only availability by canonical ID or URL from the configured events source. Read-only.",
    inputSchema: eventsFetchInputSchema,
    outputSchema: eventsFetchOutputSchema,
    definition: { riskClass: 'read', scope: eventsScope }
  },
  {
    name: 'messenger_threads_list',
    description: 'List recent seller conversation threads from the Facebook Marketplace inbox. Read-only.',
    inputSchema: threadsListInputSchema,
    outputSchema: threadsListOutputSchema,
    definition: { riskClass: 'read', scope: messengerScope }
  },
  {
    name: 'messenger_thread_read',
    description: 'Read the messages of one marketplace conversation thread by ID. Read-only, but opening the thread marks it "Seen" for the other participant.',
    inputSchema: threadReadInputSchema,
    outputSchema: threadReadOutputSchema,
    definition: { riskClass: 'read', scope: messengerScope }
  },
  {
    name: 'messenger_prepare',
    description: 'Draft one seller reply for a conversation thread and return the exact send payload with its authorization digest. Sends nothing and grants no approval, but opening the thread marks it "Seen" for the other participant.',
    inputSchema: threadPrepareInputSchema,
    outputSchema: prepareOutputSchema,
    requires: { method: 'prepareDraft' },
    definition: { riskClass: 'prepare', scope: messengerScope }
  },
  {
    name: 'messenger_send',
    description: 'Send one approval-grant-bound message into a conversation thread. Requires a single-use signed approval grant. Delivery is confirmed by reading the thread for the idempotency token; unconfirmed sends are reported as unknown and are never resent.',
    inputSchema: threadSendInputSchema,
    outputSchema: sendOutputSchema,
    requires: { method: 'sendThread' },
    definition: { riskClass: 'send', scope: messengerScope }
  },
  {
    name: 'consumer_threads_list',
    description: 'List recent personal Messenger conversations from the Facebook homepage header chats menu. Loads the Facebook homepage and opens the Messenger menu once; by design it never opens a conversation. If the load unexpectedly navigates into one, the call aborts and whether a read receipt was emitted in that case is unknown. The load may clear your own unread badge. Results cover only the observed recent menu window, not full history.',
    inputSchema: consumerThreadsListInputSchema,
    outputSchema: consumerThreadsListOutputSchema,
    requires: { method: 'listConsumerThreads' },
    definition: { riskClass: 'read', scope: messengerScope }
  },
  {
    name: 'consumer_threads_search',
    description: 'Search recent personal Messenger conversations by matching a query in memory against provider-supplied participant labels and message snippets; the query is never typed into Facebook. One homepage load and menu open per call; by design it never opens a conversation — if the load unexpectedly navigates into one, the call aborts and whether a read receipt was emitted in that case is unknown. The load may clear your own unread badge. Results cover only the observed recent menu window: an empty result means no match in that window, not that a conversation does not exist.',
    inputSchema: consumerThreadsSearchInputSchema,
    outputSchema: consumerThreadsSearchOutputSchema,
    requires: { method: 'searchConsumerThreads' },
    definition: { riskClass: 'read', scope: messengerScope }
  },
  {
    name: 'messenger_meta_threads_list',
    description: 'List recent personal Messenger threads over the experimental, opt-in mautrix-meta transport. Read-only; the transport starts only behind explicit provider selection and explicit Meta account-risk acknowledgement. Results cover only the bounded recent window.',
    inputSchema: threadsListInputSchema,
    outputSchema: threadsListOutputSchema,
    requires: { metaMethod: 'listThreads' },
    definition: { riskClass: 'read', scope: messengerMetaScope }
  },
  {
    name: 'messenger_meta_thread_read',
    description: 'Read the newest-end message window of one Messenger thread over the experimental, opt-in mautrix-meta transport. Read-only; the returned coverage states whether older messages exist outside the window.',
    inputSchema: threadReadInputSchema,
    outputSchema: threadReadOutputSchema,
    requires: { metaMethod: 'readThread' },
    definition: { riskClass: 'read', scope: messengerMetaScope }
  },
  {
    name: 'messenger_meta_thread_backfill',
    description: 'Page older Messenger messages before a timestamp over the experimental, opt-in mautrix-meta transport. Read-only; the result is a bounded older window with truthful coverage, never a complete history, and coverage.has_more_before says whether the provider proved its range exhausted.',
    inputSchema: threadBackfillInputSchema,
    outputSchema: threadBackfillOutputSchema,
    requires: { metaMethod: 'backfillThread' },
    definition: { riskClass: 'read', scope: messengerMetaScope }
  },
  {
    name: 'threads_posts_list',
    description: 'List the operator\'s own published Threads posts via the official Threads Graph API. Read-only; no DMs, no saved items, no keyword search, no external profile discovery.',
    inputSchema: threadsPostsListInputSchema,
    outputSchema: threadsPostsListOutputSchema,
    definition: { riskClass: 'read', scope: socialScope }
  },
  {
    name: 'threads_replies_list',
    description: 'List the public reply tree for one verified Threads media (post) id via the official Threads Graph API. Read-only.',
    inputSchema: threadsRepliesListInputSchema,
    outputSchema: threadsRepliesListOutputSchema,
    definition: { riskClass: 'read', scope: socialScope }
  },
  {
    name: 'threads_mentions_list',
    description: 'List public Threads posts by other profiles that mentioned the operator via the official Threads Graph API. Read-only; posts by private users are never returned, and before the mentions permission is approved only mentions by app testers appear.',
    inputSchema: threadsMentionsListInputSchema,
    outputSchema: threadsMentionsListOutputSchema,
    definition: { riskClass: 'read', scope: socialScope }
  },
  {
    name: 'threads_profile_get',
    description: 'Read the configured operator account\'s own Threads profile via the official Threads Graph API. Read-only; no caller-selected account, no external profile discovery.',
    inputSchema: threadsProfileGetInputSchema,
    outputSchema: threadsProfileGetOutputSchema,
    requires: { threadsMethod: 'getOwnProfile' },
    definition: { riskClass: 'read', scope: socialScope }
  }
] as const satisfies ReadonlyArray<ToolDeclaration>;

// The registry refuses a repeated tool name before any per-name lookup is derived from it. The
// call does not compile while the table declares the same name twice, and it throws while the
// module loads — the effective startup failure — for the paths the types cannot reach.
assertUniqueToolNames(TOOLS);

export const TOOL_DEFINITIONS: Readonly<Record<ToolName, ActionDefinition>> = Object.fromEntries(
  TOOLS.map(({ name, definition }) => [name, definition])
) as Record<ToolName, ActionDefinition>;

type ToolName = typeof TOOLS[number]['name'];
/** One declared tool, exactly as the TOOLS table declares it. */
export type ToolEntry = typeof TOOLS[number];
/** The union of result shapes the TOOLS table declares, one per tool. */
type ToolOutput = z.infer<(typeof TOOLS)[number]['outputSchema']>;

/**
 * One registered tool: the declaration plus the schemas it is served with. The registration is
 * derived from the TOOLS entry, so the tool name, its schemas, and its action definition cannot
 * drift apart, and a tool that is not registered has no entry at all — the lookup misses instead
 * of handing back another tool's schema.
 */
interface ToolRegistration {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: ToolEntry['outputSchema'];
  readonly definition: ActionDefinition;
}

export interface MarketplaceToolOptions {
  backendName?: string;
  backendTimeoutMs?: number;
  shutdownSignal?: AbortSignal;
  /** Deprecated source for the legacy `facebook_session` field; reports the marketplace-scope assessment. */
  sessionAssessment?: () => ProviderSessionAssessment;
  /** Marketplace-scope Facebook session state, or `'disabled'` when the marketplace surface is not served by the Facebook backend (#147). */
  marketplaceSessionAssessment?: () => SurfaceSessionStatus;
  /** Messenger-scope Facebook session state, or `'disabled'` when no Messenger browser scope is configured (#147). */
  messengerSessionAssessment?: () => SurfaceSessionStatus;
  /** Per-call host seam for approval grants; receives the validated action request (including the payload digest) so a host can correlate it with its own approval records. Grants must come from the host, never from tool arguments. This service does not issue grants. */
  approvalGrant?: (request: ActionRequest) => unknown;
  authorizer?: ActionAuthorizer;
  conversations?: ConversationBackend;
  /** Backend wired over the read-only experimental `mautrix-meta` provider boundary (#195). Present only behind the explicit-selection + risk-acknowledgement gate; it registers the `messenger_meta_*` tools and nothing else. */
  metaConversations?: MautrixMetaBackend;
  /** The Messenger conversation transport this deployment selected; reported by `marketplace_status` when set. */
  messengerTransport?: 'browser' | 'mautrix-meta';
  shopping?: ShoppingBackend;
  /** ISO 4217 currency of the configured eBay Browse marketplace (#286); reported on the shopping capability row. */
  shoppingMarketplaceCurrency?: string;
  events?: EventsBackend;
  threads?: ThreadsBackend;
}

export function assertWritableToolsHaveAuthorizer(
  tools: ReadonlyArray<{ readonly name: string; readonly definition: ActionDefinition }>,
  authorizer: ActionAuthorizer | undefined
): void {
  for (const { name, definition } of tools) {
    if ((definition.riskClass === 'send' || definition.riskClass === 'high_consequence') && !authorizer) {
      throw new Error(`Tool ${name} requires an authorizer for write actions`);
    }
  }
}

/**
 * The not-configured guard every dispatch branch applies to its surface backend, so the typed
 * `UPSTREAM_ERROR` and its message are declared once instead of restated per branch.
 */
function requireBackend<T>(backend: T | undefined, message: string): T {
  if (!backend) throw new ProviderError('UPSTREAM_ERROR', message);
  return backend;
}

/**
 * Whether a failed approved write was interrupted after its submit was dispatched — a TIMEOUT, or
 * a failure the backend tagged `submit_triggered` — so dispatch reports the shared 'unknown'
 * receipt instead of surfacing a not-submitted failure. Any other failure keeps its typed
 * pre-submit shape. The publish, mark-sold, remove, and messenger-send paths all apply this one
 * run-once rule, so it is stated here once instead of restated per catch block.
 */
function isReconcilableSubmitFailure(error: unknown): boolean {
  return error instanceof ProviderError
    && (error.code === 'TIMEOUT' || error.metadata.submit_triggered === true);
}

export function registerMarketplaceTools(
  server: Server,
  backend: MarketplaceBackend,
  logger: Pick<Console, 'error'> = console,
  options: MarketplaceToolOptions = {}
): void {
  // The messenger conversation tools (draft and send) are gated per capability, not just per surface:
  // a host-injected conversation backend that only serves reads must not be advertised as able to
  // draft or send, because a registered tool whose backend method is absent fails as INTERNAL_ERROR
  // instead of the InvalidParams unknown-tool refusal. The requirement rides on the tool entry
  // itself (messenger_prepare needs prepareDraft, messenger_send needs sendThread), so the gate
  // cannot fall out of step with the registry the way a separate tool-name list could.
  const activeTools = TOOLS.filter((tool) => hasRequiredCapability(tool, options, backend));
  // The registration map is name-keyed. The import-time guard above covers the literal table;
  // this runtime check also protects the derived active set if its construction changes later.
  assertUniqueToolNames(activeTools);
  // The CallTool handler validates a tool's result with the very schema the TOOLS table declares
  // and ListTools advertises, so the pairing cannot drift: a new or renamed tool is validated with
  // its own schema instead of silently inheriting whichever schema an unrelated branch used to fall
  // back to. One registry entry per active tool carries the name, both schemas, and the action
  // definition, so a gated-out tool is simply absent rather than present with an undefined schema.
  const registry = new Map<string, ToolRegistration>(
    activeTools.map((tool) => [
      tool.name,
      {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        definition: tool.definition
      }
    ] as const)
  );
  assertWritableToolsHaveAuthorizer([...registry.values()], options.authorizer);

  const backendName = options.backendName ?? backend.name;
  const backendTimeoutMs = options.backendTimeoutMs ?? 30_000;
  const shutdownSignal = options.shutdownSignal;
  const authorizer = options.authorizer ?? new DenyAllAuthorizer();
  server.registerCapabilities({ tools: {} });
  // Frozen too, like each cached projection: a mutation attempt on this registration's advertised
  // list must fail instead of silently altering its later tools/list responses.
  const advertisedTools = activeTools.map(advertisedTool);
  Object.freeze(advertisedTools);
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: advertisedTools }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const registration = registry.get(request.params.name);
    if (!registration) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    const name = registration.name;
    const schema = registration.inputSchema;

    // Validate here instead of returning an MCP tool-error result for malformed arguments.
    const args = request.params.arguments ?? {};
    const parsed = schema.safeParse(args);
    if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, formatValidationError(parsed.error));

    const definition = registration.definition;
    // The digest here covers the tool's own input. For messenger_prepare that is deliberately the
    // smaller {thread_id, message} input, not the published send digest: prepare is autonomous and
    // consumes no grant, and no approval can ever be requested over this request.
    const actionRequest: ActionRequest = {
      ...definition.scope,
      action: name,
      subjectDigest: subjectDigest(parsed.data)
    };
    let grant: unknown;
    if (definition.riskClass === 'send') {
      try {
        grant = options.approvalGrant?.(actionRequest);
      } catch {
        // A host that cannot produce a grant must never authorize a send; fail closed below.
        grant = undefined;
      }
    }
    const decision = authorizeAction(definition, actionRequest, authorizer, grant);

    const outputSchema = registration.outputSchema;
    let validatedOutput: ToolOutput;
    if (!decision.ok) {
      // Refusals parse against the shared runtime failure schema so the uniform refusal shape
      // does not depend on each tool's success-oriented output schema.
      validatedOutput = runtimeFailureSchema.parse({ ok: false, error: { code: decision.code, message: decision.message } });
    } else {
      // Every dispatch branch runs its backend operation under the same per-request context: the
      // configured backend timeout, the MCP request's own cancellation, and the service shutdown
      // signal. Binding it once here means a branch cannot thread a different timeout or drop one
      // of the two aborts, and the branch itself reads as the operation it performs.
      const runOperation = <T>(operation: (signal: AbortSignal) => T | Promise<T>): Promise<T> =>
        runBackendOperation(operation, backendTimeoutMs, extra.signal, shutdownSignal);
      try {
        let output: unknown;
        if (name === 'marketplace_search') {
          const searchInput = parsed.data as z.infer<typeof searchInputSchema>;
          const page = await runOperation((signal) => backend.search(searchInput, signal));
          // A coverage-carrying page reports its observed-window scope; a host-injected backend that
          // predates #277 returns a bare array, and its result omits `coverage` rather than inheriting
          // a scope, count, or exhaustion claim the backend never made.
          const returnedListings = Array.isArray(page) ? page : page.listings;
          const returnedCoverage: MarketplaceSearchCoverage | undefined = Array.isArray(page) ? undefined : page.coverage;
          const returnedPriceBounds = Array.isArray(page) ? undefined : page.priceBounds;
          // Validate the backend's own returned window against the success contract before any local
          // filtering. A filter must never hide a malformed row or an over-bound page by dropping it
          // first: schema drift fails closed as INTERNAL_ERROR exactly as an unfiltered search does.
          const validatedPage = searchSuccessSchema.parse({
            ok: true,
            backend: backendName,
            listings: returnedListings,
            ...(returnedCoverage !== undefined ? { coverage: returnedCoverage } : {})
          });
          let listings = validatedPage.listings;
          let coverage = validatedPage.coverage;
          // Enforce requested filters and bounds over the validated window; a dropped or trimmed
          // window truncates coverage and voids any provider-confirmation claim. Every requested
          // dimension is reported, and a mixed-currency window declines a bound (#280, #340).
          let filters: MarketplaceSearchFilterReport | undefined;
          const boundsRequested = searchInput.min_price !== undefined || searchInput.max_price !== undefined;
          if (searchInput.filters !== undefined || boundsRequested) {
            const outcome = applyMarketplaceSearchFilters(
              listings,
              searchInput.filters ?? {},
              backend.searchFilterSupport ?? [],
              new Date(),
              {
                ...(searchInput.min_price !== undefined ? { min_price: searchInput.min_price } : {}),
                ...(searchInput.max_price !== undefined ? { max_price: searchInput.max_price } : {})
              },
              returnedPriceBounds
            );
            listings = outcome.listings;
            if (coverage !== undefined && outcome.dropped > 0) {
              coverage = { ...coverage, truncated: true, completeness: 'unknown' };
            }
            filters = { scope: 'observed_window', applied: outcome.applied, unapplied: outcome.unapplied };
          }
          output = {
            ok: true,
            backend: backendName,
            listings,
            ...(coverage !== undefined ? { coverage } : {}),
            ...(filters !== undefined ? { filters } : {})
          };
        } else if (name === 'marketplace_fetch') {
          const listing = await runOperation((signal) => backend.fetch(parsed.data as z.infer<typeof fetchInputSchema>, signal));
          output = listing === null
            ? runtimeFailure('NOT_FOUND', 'No listing matched the supplied identifier.')
            : { ok: true, backend: backendName, listing };
        } else if (name === 'marketplace_saved_listings') {
          // The registration gate already withheld this tool when the backend lacks the method;
          // this check keeps a directly-invoked dispatch path honest about the same boundary.
          const listSavedListings = backend.listSavedListings;
          if (!listSavedListings) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a saved-listings read path.');
          const savedInput = parsed.data as z.infer<typeof savedListingsInputSchema>;
          const page = await runOperation((signal) => listSavedListings.call(backend, savedInput, signal));
          // The window counts saved entries, so the two arrays together may never exceed the
          // requested limit. A page breaking that bound is rejected whole — slicing it here would
          // silently drop bookmarks and desynchronize the cursor against the backend's set.
          if (page.listings.length + page.unavailable_ids.length > savedInput.limit) {
            throw new TypeError('The saved-listings page exceeds the requested window bound.');
          }
          output = { ok: true, backend: backendName, listings: page.listings, unavailable_ids: page.unavailable_ids, next_cursor: page.next_cursor, coverage: page.coverage };
        } else if (name === 'marketplace_seller_info') {
          // The registration gate already withheld this tool when the backend lacks the method;
          // this check keeps a directly-invoked dispatch path honest about the same boundary.
          const getSellerReputation = backend.getSellerReputation;
          if (!getSellerReputation) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a seller-reputation read path.');
          const sellerInput = parsed.data as z.infer<typeof sellerInfoInputSchema>;
          const reputation = await runOperation((signal) => getSellerReputation.call(backend, sellerInput, signal));
          if (reputation === null) {
            output = runtimeFailure('NOT_FOUND', 'No seller reputation observation matched the supplied listing.');
          } else {
            // The result must answer the listing that was asked about. With a URL input the
            // backend owns canonicalization; with an id the echo is checkable right here, and a
            // backend answering for another listing is rejected rather than passed through.
            if (sellerInput.id !== undefined && reputation.listing_id !== sellerInput.id) {
              throw new TypeError('The seller-reputation result names a different listing than the request.');
            }
            output = { ok: true, backend: backendName, reputation };
          }
        } else if (name === 'marketplace_my_listings') {
          // The registration gate already withheld this tool when the backend lacks the method;
          // this check keeps a directly-invoked dispatch path honest about the same boundary.
          const listOwnListings = backend.listOwnListings;
          if (!listOwnListings) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide an own-listings read path.');
          const ownInput = parsed.data as z.infer<typeof ownListingsInputSchema>;
          const page = await runOperation((signal) => listOwnListings.call(backend, ownInput, signal));
          // The window counts own listings; a page wider than the requested limit is rejected whole,
          // never sliced, so the cursor stays aligned with the backend's set.
          if (page.listings.length > ownInput.limit) {
            throw new TypeError('The own-listings page exceeds the requested window bound.');
          }
          // A page answering a status filter with a row of another status contradicts the request.
          // Reject it whole before any digest — filtering locally would invalidate the page's own
          // cursor and observed count, which describe the backend's set, not a filtered slice.
          if (ownInput.status !== undefined && page.listings.some(({ status }) => status !== ownInput.status)) {
            throw new TypeError('The own-listings page contradicts the requested status filter.');
          }
          // The digest is computed here over the served window (id + status) and the owning account,
          // so it is deterministic for the returned page regardless of which backend produced it and
          // never relies on a host backend reproducing the digest formula.
          output = {
            ok: true,
            backend: backendName,
            source: 'own_account',
            account: page.account,
            listings: page.listings,
            observed_count: page.observed_count,
            next_cursor: page.next_cursor,
            coverage: page.coverage,
            digest: subjectDigest({ account: page.account, window: page.listings.map(({ id, status }) => ({ id, status })) })
          };
        } else if (name === 'marketplace_listing_prepare') {
          // No backend call: preparation is local validation and canonicalization. The token is
          // minted first and the current local prospective publish payload (token + canonical
          // listing) is what gets digested, so a later approved publish (#223) authorizes against
          // exactly this digest — never the smaller raw input, and never fields added after
          // authorization. Nothing is sent and no approval is implied.
          const canonicalListing = canonicalizeProspectiveListing(parsed.data as z.infer<typeof listingPrepareInputSchema>);
          const idempotencyToken = randomUUID();
          output = {
            ok: true,
            backend: backendName,
            status: 'draft',
            published: false,
            scheduled: false,
            canonical_listing: canonicalListing,
            idempotency_token: idempotencyToken,
            subject_digest: subjectDigest({ idempotency_token: idempotencyToken, listing: canonicalListing })
          };
        } else if (name === 'marketplace_listing_publish') {
          // The registration gate withheld this tool when the backend lacks the create path; this
          // check keeps a directly-invoked dispatch path honest about the same boundary.
          const publishListing = backend.publishListing;
          if (!publishListing) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a listing publish path.');
          const publishInput = parsed.data as z.infer<typeof listingPublishInputSchema>;
          // The grant was consumed above against subjectDigest(parsed.data) — exactly the digest
          // marketplace_listing_prepare published over { idempotency_token, listing } — so this call is
          // authorized for precisely the approved payload and publishes it whole, adding no field. It
          // runs ONCE: dispatch never resubmits. A submit interrupted after it went out (TIMEOUT, or a
          // failure whose submit was triggered) is reported as unknown — never a guessed success, never a
          // resend. A failure strictly before submit keeps its typed error shape, so the caller learns
          // nothing was published and may seek a fresh approval. Reconciliation before any retry is the
          // caller's own-listing read, and the registration gate guarantees the same backend serves it.
          // The spent grant only closes a blind replay of itself; a retry arrives as a fresh approval,
          // and what keeps it from duplicating the create is the backend's provider-side idempotency
          // boundary on the token (interface contract in backend.ts), not grant consumption.
          let receipt: ListingPublishReceipt;
          try {
            receipt = await runOperation((signal) => publishListing.call(backend, publishInput, signal));
          } catch (error) {
            if (!isReconcilableSubmitFailure(error)) throw error;
            receipt = { status: 'unknown' };
          }
          output = receipt.status === 'published'
            ? { ok: true, backend: backendName, status: 'published', listing_id: receipt.listing_id, url: receipt.url, idempotency_token: publishInput.idempotency_token }
            : { ok: true, backend: backendName, status: 'unknown', listing_id: null, url: null, idempotency_token: publishInput.idempotency_token, reconciliation: 'reconcile_before_retry' };
        } else if (name === 'marketplace_listing_edit') {
          const editListing = backend.editListing;
          if (!editListing) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a listing edit path.');
          const editInput = parsed.data as z.infer<typeof listingEditInputSchema>;
          // The grant binds this exact payload and the edit runs exactly ONCE — dispatch never
          // resubmits: an interrupted submit reports unknown, a pre-submit failure its typed error.
          let receipt: ListingEditReceipt | null;
          try {
            receipt = await runOperation((signal) => editListing.call(backend, editInput, signal));
          } catch (error) {
            if (!isReconcilableSubmitFailure(error)) throw error;
            receipt = { status: 'unknown' };
          }
          // A confirmed edit must name the listing the grant authorized and keep its approved status —
          // an edit never changes status — so a contradictory receipt fails closed, never reported.
          if (receipt !== null && receipt.status === 'edited'
            && (receipt.listing.id !== editInput.listing_id || receipt.listing.status !== editInput.expected.status)) {
            throw new TypeError('The confirmed listing edit does not match the authorized listing.');
          }
          output = receipt === null
            ? runtimeFailure('NOT_FOUND', 'No listing matched the supplied identifier.')
            : receipt.status === 'edited'
              ? { ok: true, backend: backendName, status: 'edited', listing: receipt.listing }
              : { ok: true, backend: backendName, status: 'unknown', listing: null, reconciliation: 'reconcile_before_retry' };
        } else if (name === 'marketplace_listing_mark_sold') {
          // The registration gate withheld this tool when the backend lacks the status-transition path;
          // this check keeps a directly-invoked dispatch path honest about the same boundary.
          const markListingSold = backend.markListingSold;
          if (!markListingSold) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a listing mark-sold path.');
          const markSoldInput = parsed.data as z.infer<typeof markListingSoldInputSchema>;
          // Same run-once contract as marketplace_listing_publish above: the grant was consumed against
          // the digest over { idempotency_token, listing_id }, dispatch never resubmits, a TIMEOUT or
          // submit-triggered failure becomes 'unknown' for reconcile-before-retry, and duplicate
          // protection is the backend's provider-side token idempotency, not grant consumption.
          let receipt: ListingMarkSoldReceipt;
          try {
            receipt = await runOperation((signal) => markListingSold.call(backend, markSoldInput, signal));
          } catch (error) {
            if (!isReconcilableSubmitFailure(error)) throw error;
            receipt = { status: 'unknown' };
          }
          // The receipt must answer the listing the grant authorized: one naming another listing is
          // rejected rather than reported as a confirmed transition, the same guard seller_info applies.
          if (receipt.status === 'marked_sold' && receipt.listing_id !== markSoldInput.listing_id) {
            throw new TypeError('The mark-sold receipt names a different listing than the request.');
          }
          output = receipt.status === 'marked_sold'
            ? { ok: true, backend: backendName, status: 'marked_sold', listing_id: receipt.listing_id, idempotency_token: markSoldInput.idempotency_token }
            : { ok: true, backend: backendName, status: 'unknown', listing_id: null, idempotency_token: markSoldInput.idempotency_token, reconciliation: 'reconcile_before_retry' };
        } else if (name === 'marketplace_listing_remove') {
          // The registration gate withheld this tool when the backend lacks the removal path; this
          // check keeps a directly-invoked dispatch path honest about the same boundary.
          const removeListing = backend.removeListing;
          if (!removeListing) throw new ProviderError('UPSTREAM_ERROR', 'The configured marketplace backend does not provide a listing remove path.');
          const removeInput = parsed.data as z.infer<typeof removeListingInputSchema>;
          // Same run-once contract as marketplace_listing_publish above: the grant was consumed against
          // the digest over { idempotency_token, listing_id }, dispatch never resubmits, a TIMEOUT or
          // submit-triggered failure becomes 'unknown' for reconcile-before-retry, and duplicate
          // protection is the backend's provider-side token idempotency, not grant consumption.
          let receipt: ListingRemoveReceipt;
          try {
            receipt = await runOperation((signal) => removeListing.call(backend, removeInput, signal));
          } catch (error) {
            if (!isReconcilableSubmitFailure(error)) throw error;
            receipt = { status: 'unknown' };
          }
          // The receipt must answer the listing the grant authorized: one naming another listing is
          // rejected rather than reported as a confirmed removal, the same guard seller_info applies.
          if (receipt.status === 'removed' && receipt.listing_id !== removeInput.listing_id) {
            throw new TypeError('The remove receipt names a different listing than the request.');
          }
          output = receipt.status === 'removed'
            ? { ok: true, backend: backendName, status: 'removed', listing_id: receipt.listing_id, idempotency_token: removeInput.idempotency_token }
            : { ok: true, backend: backendName, status: 'unknown', listing_id: null, idempotency_token: removeInput.idempotency_token, reconciliation: 'reconcile_before_retry' };
        } else if (name === 'messenger_threads_list') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          const listing = await runOperation((signal) => conversations.listThreads(parsed.data as z.infer<typeof threadsListInputSchema>, signal));
          // A page-carrying backend reports its coverage; a host-injected backend that predates
          // #151 returns a bare array, and its listing omits `truncated` rather than inheriting a
          // completeness claim the backend never made.
          output = Array.isArray(listing)
            ? { ok: true, backend: backendName, threads: listing }
            : { ok: true, backend: backendName, threads: listing.threads, truncated: listing.truncated };
        } else if (name === 'messenger_thread_read') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          const thread = await runOperation((signal) => conversations.readThread(parsed.data as z.infer<typeof threadReadInputSchema>, signal));
          output = thread === null
            ? runtimeFailure('NOT_FOUND', 'No conversation thread matched the supplied identifier.')
            : {
              ok: true,
              backend: backendName,
              thread_id: thread.thread_id,
              messages: thread.messages,
              ...(thread.coverage ? { coverage: thread.coverage } : {})
            };
        } else if (name === 'messenger_prepare') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          // Token first, complete validated send payload next, digest last: the published
          // subject_digest is computed over that validated payload, so it is exactly what
          // authorizeAction later checks for messenger_send against the same send_input. Digesting
          // the smaller prepare input instead would mismatch every legitimate later send.
          const sendInput = threadSendInputSchema.parse({ ...(parsed.data as z.infer<typeof threadPrepareInputSchema>), idempotency_token: randomUUID() });
          const draft = await runOperation((signal) => conversations.prepareDraft(sendInput, signal));
          if (draft === null) {
            // No thread means no draft: report the same NOT_FOUND messenger_thread_read reports for
            // this thread id rather than a digest no later send could ever be authorized against.
            output = runtimeFailure('NOT_FOUND', 'No conversation thread matched the supplied identifier.');
          } else {
            const renderedMessage = renderDeliveredMessage(sendInput);
            output = {
              ok: true,
              backend: backendName,
              thread_id: sendInput.thread_id,
              status: 'draft',
              sent: false,
              participant: draft.participant,
              draft_message: sendInput.message,
              rendered_message: renderedMessage,
              // Counted from the rendered text so the schema's literal(1) really enforces the
              // exactly-once marker the reconciliation depends on.
              counterparty_marker: {
                included: true,
                token: sendInput.idempotency_token,
                occurrences: renderedMessage.split(sendInput.idempotency_token).length - 1,
                disclosure: 'The rendered draft appends the idempotency token in brackets; the counterparty will see that marker when the message is sent.'
              },
              idempotency_token: sendInput.idempotency_token,
              send_input: sendInput,
              subject_digest: subjectDigest(sendInput)
            };
          }
        } else if (name === 'messenger_send') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          const sendInput = parsed.data as ThreadSendInput;
          // A DOM interaction succeeding is not delivery confirmation, so a resolved send is
          // never reported 'sent' directly; a failure whose submit was already dispatched is
          // likewise never reported as unsent. Both are reconciled with one thread read.
          try {
            await runOperation((signal) => conversations.sendThread(sendInput, signal));
          } catch (error) {
            if (!isReconcilableSubmitFailure(error)) throw error;
          }
          // The single observation reads the thread for the idempotency token bound to this
          // grant; a missing token or a failed read yields 'unknown', and the message is never
          // resent (provider-action-boundaries: any retry is a new approval decision). A read that
          // cannot prove the newest end of the window — an attributed row without a usable
          // timestamp of its own, a scan that did not examine every rendered row, an extraction
          // that cannot report its scan bounds, a page that declares no size for its message set,
          // or rendered rows that are only part of the set the page declares — fails closed, so
          // the reconciliation reports 'unknown' instead of reading a missing token as proof the
          // message was never sent.
          const delivered = await reconcileSentThread(conversations, sendInput, backendTimeoutMs, extra.signal, shutdownSignal);
          output = { ok: true, backend: backendName, thread_id: sendInput.thread_id, status: delivered ? 'sent' : 'unknown' };
        } else if (name === 'consumer_threads_list') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          const listConsumerThreads = conversations.listConsumerThreads;
          if (!listConsumerThreads) throw new ProviderError('UPSTREAM_ERROR', 'The messenger surface is not configured on this deployment.');
          const page = await runOperation((signal) => listConsumerThreads.call(conversations, parsed.data as z.infer<typeof consumerThreadsListInputSchema>, signal));
          output = { ok: true, backend: backendName, threads: page.threads, truncated: page.truncated, coverage: page.coverage };
        } else if (name === 'consumer_threads_search') {
          const conversations = requireBackend(options.conversations, 'The messenger surface is not configured on this deployment.');
          const searchConsumerThreadsMethod = conversations.searchConsumerThreads;
          if (!searchConsumerThreadsMethod) throw new ProviderError('UPSTREAM_ERROR', 'The messenger surface is not configured on this deployment.');
          const page = await runOperation((signal) => searchConsumerThreadsMethod.call(conversations, parsed.data as z.infer<typeof consumerThreadsSearchInputSchema>, signal));
          output = { ok: true, backend: backendName, matches: page.matches, truncated: page.truncated, coverage: page.coverage };
        } else if (name === 'messenger_meta_threads_list') {
          const meta = requireBackend(options.metaConversations, 'The mautrix-meta Messenger transport is not configured on this deployment.');
          const listing = await runOperation((signal) => meta.listThreads(parsed.data as z.infer<typeof threadsListInputSchema>, signal));
          output = { ok: true, backend: meta.name, threads: listing.threads, truncated: listing.truncated };
        } else if (name === 'messenger_meta_thread_read') {
          const meta = requireBackend(options.metaConversations, 'The mautrix-meta Messenger transport is not configured on this deployment.');
          const thread = await runOperation((signal) => meta.readThread(parsed.data as z.infer<typeof threadReadInputSchema>, signal));
          output = thread === null
            ? runtimeFailure('NOT_FOUND', 'No conversation thread matched the supplied identifier.')
            : {
              ok: true,
              backend: meta.name,
              thread_id: thread.thread_id,
              messages: thread.messages,
              ...(thread.coverage ? { coverage: thread.coverage } : {})
            };
        } else if (name === 'messenger_meta_thread_backfill') {
          const meta = requireBackend(options.metaConversations, 'The mautrix-meta Messenger transport is not configured on this deployment.');
          const backfillInput = parsed.data as z.infer<typeof threadBackfillInputSchema>;
          const page = await runOperation((signal) => meta.backfillThread(backfillInput, signal));
          output = page === null
            ? runtimeFailure('NOT_FOUND', 'No conversation thread matched the supplied identifier.')
            : { ok: true, backend: meta.name, thread_id: backfillInput.thread_id, messages: page.messages, coverage: page.coverage };
        } else if (name === 'shopping_search') {
          const shopping = requireBackend(options.shopping, 'The shopping surface is not configured on this deployment.');
          const offers = await runOperation((signal) => shopping.search(parsed.data as z.infer<typeof shoppingSearchInputSchema>, signal));
          output = { ok: true, backend: shopping.name, offers };
        } else if (name === 'shopping_fetch') {
          const shopping = requireBackend(options.shopping, 'The shopping surface is not configured on this deployment.');
          const offer = await runOperation((signal) => shopping.fetch(parsed.data as z.infer<typeof shoppingFetchInputSchema>, signal));
          output = offer === null
            ? runtimeFailure('NOT_FOUND', 'No product offer matched the supplied identifier.')
            : { ok: true, backend: shopping.name, offer };
        } else if (name === 'events_search') {
          const events = requireBackend(options.events, 'The events surface is not configured on this deployment.');
          const page = await runOperation((signal) => events.search(parsed.data as z.infer<typeof eventsSearchInputSchema>, signal));
          // A host-injected backend that predates the #281 page contract returns a bare array;
          // its result omits `coverage` rather than inheriting a claim the backend never made.
          output = Array.isArray(page)
            ? { ok: true, backend: events.name, events: page }
            : { ok: true, backend: events.name, events: page.events, ...(page.coverage ? { coverage: page.coverage } : {}) };
        } else if (name === 'events_fetch') {
          const events = requireBackend(options.events, 'The events surface is not configured on this deployment.');
          const event = await runOperation((signal) => events.fetch(parsed.data as z.infer<typeof eventsFetchInputSchema>, signal));
          output = event === null
            ? runtimeFailure('NOT_FOUND', 'No event matched the supplied identifier.')
            : { ok: true, backend: events.name, event };
        } else if (name === 'threads_posts_list') {
          const threads = requireBackend(options.threads, 'The Threads social surface is not configured on this deployment.');
          const result = await runOperation((signal) => threads.listOwnPosts(parsed.data as z.infer<typeof threadsPostsListInputSchema>, signal));
          output = { ok: true, backend: threads.name, posts: result.posts, truncated: result.truncated };
        } else if (name === 'threads_replies_list') {
          const threads = requireBackend(options.threads, 'The Threads social surface is not configured on this deployment.');
          const repliesInput = parsed.data as z.infer<typeof threadsRepliesListInputSchema>;
          const result = await runOperation((signal) => threads.listReplies(repliesInput, signal));
          output = result === null
            ? runtimeFailure('NOT_FOUND', 'No Threads media matched the supplied identifier.')
            : { ok: true, backend: threads.name, media_id: repliesInput.media_id, replies: result.replies, truncated: result.truncated };
        } else if (name === 'threads_mentions_list') {
          const threads = requireBackend(options.threads, 'The Threads social surface is not configured on this deployment.');
          const result = await runOperation((signal) => threads.listMentions(parsed.data as z.infer<typeof threadsMentionsListInputSchema>, signal));
          output = { ok: true, backend: threads.name, mentions: result.mentions, truncated: result.truncated };
        } else if (name === 'threads_profile_get') {
          const threads = requireBackend(options.threads, 'The Threads social surface is not configured on this deployment.');
          const getOwnProfile = threads.getOwnProfile;
          if (!getOwnProfile) throw new ProviderError('UPSTREAM_ERROR', 'The Threads social surface is not configured on this deployment.');
          const profile = await runOperation((signal) => getOwnProfile.call(threads, signal));
          output = profile === null
            ? runtimeFailure('NOT_FOUND', 'No Threads profile matched the configured account.')
            : { ok: true, backend: threads.name, profile };
        } else {
          const sessionAssessment = options.sessionAssessment;
          const marketplaceSessionAssessment = options.marketplaceSessionAssessment;
          const messengerSessionAssessment = options.messengerSessionAssessment;
          output = {
            ok: true,
            service_version: SERVICE_VERSION,
            schema_version: SCHEMA_VERSION,
            backend: backendName,
            shopping_backend: options.shopping?.name,
            events_backend: options.events?.name,
            threads_backend: options.threads?.name,
            ...(options.messengerTransport !== undefined ? { messenger_transport: options.messengerTransport } : {}),
            ...(sessionAssessment ? { facebook_session: { status: sessionAssessment() } } : {}),
            ...(marketplaceSessionAssessment ? { marketplace_session: { status: marketplaceSessionAssessment() } } : {}),
            ...(messengerSessionAssessment ? { messenger_session: { status: messengerSessionAssessment() } } : {}),
            capabilities: [
              { surface: marketplaceScope.surface, provider: marketplaceScope.provider, backend: backendName },
              { surface: shoppingScope.surface, provider: shoppingScope.provider, backend: options.shopping?.name ?? null,
                ...(options.shoppingMarketplaceCurrency !== undefined ? { currency: options.shoppingMarketplaceCurrency } : {}) },
              { surface: messengerScope.surface, provider: messengerScope.provider, backend: options.conversations?.name ?? null },
              { surface: messengerMetaScope.surface, provider: messengerMetaScope.provider, backend: options.metaConversations?.name ?? null },
              { surface: eventsScope.surface, provider: eventsScope.provider, backend: options.events?.name ?? null },
              { surface: socialScope.surface, provider: socialScope.provider, backend: options.threads?.name ?? null }
            ]
          };
        }
        validatedOutput = outputSchema.parse(output);
      } catch (error) {
        if (extra.signal.aborted || shutdownSignal?.aborted) throw error;
        if (error instanceof SurfaceDisabledError) {
          validatedOutput = runtimeFailureSchema.parse({ ok: false, error: { code: error.code, message: error.message } });
        } else {
          const providerFailure = getProviderFailure(error);
          if (providerFailure && name !== 'marketplace_status') {
            validatedOutput = { ok: false, error: providerFailure };
          } else {
            const requestId = (request as { id?: unknown }).id;
            const idSuffix = requestId !== undefined ? ` [request id: ${String(requestId)}]` : '';
            logger.error(`Marketplace service failure (tool: ${name})${idSuffix}:`, error);
            validatedOutput = runtimeFailure('INTERNAL_ERROR', 'The backend could not complete the request.');
          }
        }
      }
    }
    const serialized = JSON.stringify(validatedOutput);
    return {
      content: [{ type: 'text', text: serialized }],
      structuredContent: validatedOutput,
      isError: 'ok' in validatedOutput && validatedOutput.ok === false
    };
  });
}

/**
 * A tool is available when the wired backend provides the capability its entry declares. An entry
 * without a requirement is always available; an entry with one is registered only while the named
 * method exists on the boundary its requirement names — the conversation backend for `method`,
 * the `mautrix-meta` boundary for `metaMethod`, all named methods on the primary marketplace
 * backend for `marketplaceMethods`, the Threads backend for `threadsMethod` — so a read-only
 * backend is never advertised as able to draft or send, and the experimental tools appear only
 * while a `mautrix-meta` backend is actually wired.
 */
function hasRequiredCapability(tool: ToolEntry, options: MarketplaceToolOptions, backend: MarketplaceBackend): boolean {
  if (!('requires' in tool)) return true;
  const { requires } = tool;
  if ('metaMethod' in requires) return typeof options.metaConversations?.[requires.metaMethod] === 'function';
  if ('marketplaceMethods' in requires) return requires.marketplaceMethods.every((method) => typeof backend[method] === 'function');
  if ('threadsMethod' in requires) return typeof options.threads?.[requires.threadsMethod] === 'function';
  return typeof options.conversations?.[requires.method] === 'function';
}

/** One tool's advertised JSON Schema projection, served verbatim by tools/list. */
export interface AdvertisedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

// The stateless HTTP transport builds a fresh MCP server per POST and re-registers the tools on
// every request (handleMcpRequest in service.ts), so the projection cache must live past a single
// registration: keyed on the static TOOLS entries, each Zod schema converts at most once per
// process and a tools/call never pays the conversion after the first registration (#266).
const advertisedToolCache = new WeakMap<ToolEntry, AdvertisedTool>();

function advertisedTool(tool: ToolEntry): AdvertisedTool {
  let projected = advertisedToolCache.get(tool);
  if (projected === undefined) {
    // One cached projection serves every registration and request, so it is frozen: an in-process
    // consumer that edited it would otherwise rewrite every later tools/list response.
    projected = deepFreeze({
      name: tool.name,
      description: tool.description,
      inputSchema: toMcpObjectSchema(tool.inputSchema, 'input', tool.name),
      outputSchema: toMcpObjectSchema(tool.outputSchema, 'output')
    });
    advertisedToolCache.set(tool, projected);
  }
  return projected;
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function toMcpObjectSchema(schema: z.ZodType, io: 'input' | 'output', toolName?: ToolName): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7', io, unrepresentable: 'any' });
  if (jsonSchema.type === 'object') {
    if (toolName === 'marketplace_search') {
      jsonSchema.description = 'min_price must be less than or equal to max_price.';
    }
    if (io === 'input' && toolName === 'marketplace_fetch') {
      jsonSchema.oneOf = [
        { required: ['id'], not: { required: ['url'] } },
        { required: ['url'], not: { required: ['id'] } }
      ];
    }
    return jsonSchema as Record<string, unknown>;
  }

  const branches = Array.isArray(jsonSchema.anyOf) ? jsonSchema.anyOf : [];
  return { type: 'object', anyOf: branches };
}

function runtimeFailure(code: 'NOT_FOUND' | 'INTERNAL_ERROR', message: string): RuntimeFailure {
  return { ok: false, error: { code, message } };
}

function getProviderFailure(error: unknown): RuntimeFailure['error'] | undefined {
  if (!(error instanceof ProviderError)) return undefined;
  try {
    const parsed = providerErrorSchema.safeParse({ ...error.metadata, code: error.code, message: error.message });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function reconcileSentThread(
  conversations: ConversationBackend,
  sendInput: ThreadSendInput,
  timeoutMs: number,
  requestSignal: AbortSignal,
  shutdownSignal?: AbortSignal
): Promise<boolean> {
  let thread: ConversationThreadMessages | null;
  try {
    thread = await runBackendOperation(
      (signal) => conversations.readThread({ thread_id: sendInput.thread_id }, signal),
      timeoutMs,
      requestSignal,
      shutdownSignal
    );
  } catch (error) {
    if (requestSignal.aborted || shutdownSignal?.aborted) throw error;
    return false;
  }
  if (thread === null) return false;
  return thread.messages.some(({ sender, text }) => sender === 'you' && text.includes(`[${sendInput.idempotency_token}]`));
}

export async function runBackendOperation<T>(
  operation: (signal: AbortSignal) => T | Promise<T>,
  timeoutMs: number,
  requestSignal: AbortSignal,
  shutdownSignal?: AbortSignal
): Promise<T> {
  if (requestSignal.aborted) throw requestSignal.reason ?? new Error('MCP request was cancelled');
  if (shutdownSignal?.aborted) throw shutdownSignal.reason ?? new Error('Service is shutting down');

  const controller = new AbortController();
  const abortFrom = (signal: AbortSignal): void => controller.abort(signal.reason);
  const onRequestAbort = (): void => abortFrom(requestSignal);
  const onShutdownAbort = (): void => shutdownSignal && abortFrom(shutdownSignal);
  const onControllerAbort = (): void => {
    rejectAborted(controller.signal.reason ?? new Error('Backend operation aborted'));
  };
  let rejectAborted!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAborted = reject; });
  controller.signal.addEventListener('abort', onControllerAbort, { once: true });
  requestSignal.addEventListener('abort', onRequestAbort, { once: true });
  shutdownSignal?.addEventListener('abort', onShutdownAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveTimeout!: (error: ProviderError) => void;
  const timeout = new Promise<never>((_, reject) => {
    resolveTimeout = (error) => reject(error);
  });
  const work = Promise.resolve().then(() => {
    if (controller.signal.aborted) throw controller.signal.reason ?? new Error('Backend operation aborted');
    return operation(controller.signal);
  });
  try {
    timer = setTimeout(() => {
      resolveTimeout(new ProviderError('TIMEOUT', 'The backend operation exceeded its deadline.'));
      controller.abort(new Error('Backend operation timed out'));
    }, timeoutMs);
    timer.unref?.();
    return await Promise.race([work, timeout, aborted]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.signal.removeEventListener('abort', onControllerAbort);
    requestSignal.removeEventListener('abort', onRequestAbort);
    shutdownSignal?.removeEventListener('abort', onShutdownAbort);
  }
}

function formatValidationError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid tool arguments';
  const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${path}${issue.message}`;
}
