import { Buffer } from 'node:buffer';
import { z } from 'zod';
import { SERVICE_VERSION } from './version.js';
import { PROVIDER_SESSION_ASSESSMENTS } from './browser.js';
import { THREADS_MENTIONS_MIN_SINCE_UNIX, mentionsSinceUnixSeconds } from './threads.js';

export const SCHEMA_VERSION = '1.27.0';
export { SERVICE_VERSION };
export const MAX_QUERY_LENGTH = 256;
export const MAX_LOCATION_LENGTH = 256;
export const MAX_LISTING_ID_LENGTH = 128;
export const MAX_THREAD_ID_LENGTH = 128;
export const MAX_BACKEND_NAME_LENGTH = 64;
export const MAX_PROVIDER_ERROR_MESSAGE_LENGTH = 256;
export const MAX_PROVIDER_ACTION_LENGTH = 128;
export const MAX_THREADS_TEXT_LENGTH = 2000;
export const MAX_THREADS_MEDIA_URLS = 6;
// Per-URL length bound shared by the media-URL schema and the mapper's allowlist check, so
// the two cannot drift. Internal: only the predicate is exported for the mapper.
const MAX_THREADS_MEDIA_URL_LENGTH = 2048;
export const MAX_THREADS_REPLY_COUNT = 20;
// The public window bounds of the conversation read surfaces. A provider page may be larger
// than the window Musebridge returns, but the returned window never exceeds these bounds:
// the provider backends compose the caller-facing window against exactly these numbers, so a
// provider page can never turn into an output-validation failure. The mautrix-meta transport
// (#195) composes its window against the same two constants, so its page bound and the public
// window stay in step.
export const MAX_THREAD_LIST_COUNT = 20;
export const MAX_THREAD_READ_MESSAGE_COUNT = 50;

export const PROVIDER_ERROR_CODES = [
  'AUTH_EXPIRED',
  'LOGIN_REQUIRED',
  'CAPTCHA_REQUIRED',
  'SESSION_INVALID',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'TIMEOUT'
] as const;

export const backendNameSchema = z.string().min(1).max(MAX_BACKEND_NAME_LENGTH).regex(/\S/);

// The wire-URL shape every URL-bearing field shares: bounded length, parseable as an absolute
// URL, HTTP(S)-scheme-looking, no userinfo admitted by the syntax check itself. Each schema
// layers its own policy refinement (transport, host allowlist) on top of this one chain, so
// the shared checks cannot drift apart between fields.
const wireHttpUrlSchema = (maxLength: number) => z.string().max(maxLength).url()
  .regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s/@]+(?:[/?#][^\s]*)?$/)
  .meta({ format: 'uri' });

const httpUrlSchema = wireHttpUrlSchema(2048).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Must be an HTTP(S) URL');

// Fetch-by-reference inputs all carry the same contract: a provider item id or the item's
// provider URL, exactly one of the two, never both and never neither. The id grammar differs
// per provider surface; the surrounding shape and its arity rule are stated once here.
const fetchByReferenceInput = (idSchema: z.ZodString) => z.object({
  id: idSchema.optional(),
  url: httpUrlSchema.optional()
}).strict().refine((input) => Number(input.id !== undefined) + Number(input.url !== undefined) === 1, {
  message: 'Provide exactly one of id or url'
});

// The provider-item-id grammar shared by the surfaces whose ids are plain opaque tokens
// (Facebook listing, Ticketmaster event, seller lookup). eBay's fetch grammar is its own
// because Browse also issues RESTful `v1|...|...` ids.
const providerItemIdSchema = z.string().min(1).max(MAX_LISTING_ID_LENGTH).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

// Length-bounded so a wire field carrying one stays finitely sized: the date-time shape
// itself allows unbounded fractional digits, which would defeat any byte cap sized on it.
const isoDateTimeSchema = z.string().datetime({ offset: true }).max(64);

// The thread-id grammar, owned beside the schema that enforces it, so the tool contract and the
// provider-route validation cannot drift. (In-page extractors restate it by necessity: an
// evaluate() function cannot close over module scope.)
export const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const threadIdSchema = z.string().trim().min(1).max(MAX_THREAD_ID_LENGTH).regex(THREAD_ID_PATTERN);

/** The grammar plus the length bound, exactly as the route builders must apply it to a provider-supplied id. */
export function isValidThreadId(value: string): boolean {
  return value.length <= MAX_THREAD_ID_LENGTH && THREAD_ID_PATTERN.test(value);
}

const listingIdSchema = z.string().min(1).max(MAX_LISTING_ID_LENGTH);

export const sellerSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(128).optional(),
  url: httpUrlSchema.optional()
}).strict();

// Listing description bounds (#284). A search listing carries a bounded preview of at most
// MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH characters; a fetched listing may carry the full observed
// detail description up to MAX_LISTING_DESCRIPTION_LENGTH, the single documented fetch bound,
// with meaningful newlines preserved. Every listing description states its coverage:
//   `preview`        — search result; a bounded preview, never a claim about the full description.
//   `observed_full`  — the whole observed detail description is returned: no local clipping at
//                      the cap and no provider collapse affordance hiding more of it.
//   `truncated`      — more detail was observed or disclosed than this record returns (the cap
//                      clipped it, or a visible "See more" toggle discloses hidden text).
//   `unknown`        — the detail description region could not be observed at all, so no
//                      completeness claim is possible.
// The field is optional so a host-injected backend that predates it is still valid output; an
// absent field is unknown coverage, never a claim of completeness. Declaring `preview` carries
// the preview bound itself: a preview description longer than MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH
// fails output validation even though the fetch-wide cap is larger. `marketplace_search` output
// applies the preview bound to every listing regardless of declared coverage (searchListingSchema),
// because a search result is a preview by contract, so a host-injected search backend cannot carry
// oversized detail text with or without a coverage label. Fetch keeps the wider cap.
export const MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH = 280;
export const MAX_LISTING_DESCRIPTION_LENGTH = 2000;
export const LISTING_DESCRIPTION_COVERAGE = ['preview', 'observed_full', 'truncated', 'unknown'] as const;
export type ListingDescriptionCoverage = typeof LISTING_DESCRIPTION_COVERAGE[number];

export type Seller = z.infer<typeof sellerSchema>;

// Listing condition (#276), additive in schema 1.12.0. Three states, never conflated:
// the field is absent when no condition was structurally observed (search cards, backends
// predating the field, pages without a condition row — absence is never 'new'); 'unknown'
// when a condition row was observed but its value could not be attributed or recognized;
// a normalized value only when a known condition label is structurally attributable to the
// row. Seller prose in title/description is never a condition source.
export const LISTING_CONDITIONS = ['new', 'used_like_new', 'used_good', 'used_fair', 'used', 'refurbished', 'unknown'] as const;
export const listingConditionSchema = z.enum(LISTING_CONDITIONS);
export type ListingCondition = typeof LISTING_CONDITIONS[number];

// Upper-case 3-letter currency shape for every served unit (#315); prepared and own listings add
// an ISO 4217 registry refine, so the consumer contract alone still admits a code like `ABC`.
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const currencyCodeSchema = z.string().regex(CURRENCY_CODE_PATTERN, 'Must be an upper-case 3-letter currency code');

const listingShape = {
  id: z.string().min(1).max(MAX_LISTING_ID_LENGTH),
  url: httpUrlSchema,
  title: z.string().min(1).max(256),
  price: z.number().finite().nonnegative().nullable(),
  currency: currencyCodeSchema,
  location: z.string().min(1).max(MAX_LOCATION_LENGTH),
  posted_at: isoDateTimeSchema.nullable(),
  updated_at: isoDateTimeSchema.nullable(),
  description: z.string().max(MAX_LISTING_DESCRIPTION_LENGTH),
  description_coverage: z.enum(LISTING_DESCRIPTION_COVERAGE).optional(),
  images: z.array(httpUrlSchema).max(6),
  seller: sellerSchema.nullable(),
  state: z.enum(['active', 'sold', 'pending', 'removed', 'unknown']),
  condition: listingConditionSchema.optional()
};

export const listingSchema = z.object(listingShape).strict().refine(
  (listing) => listing.description_coverage !== 'preview'
    || listing.description.length <= MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH,
  {
    message: `A description with "preview" coverage must be at most ${MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH} characters`,
    path: ['description']
  }
);

export type Listing = z.infer<typeof listingSchema>;

// `marketplace_search` output boundary: every search result is a preview by contract, so the
// 280-character bound applies regardless of the declared coverage label. Without it a
// host-injected search backend that omits the optional coverage field could return up to the
// fetch-wide cap as a "preview". The bound sits on `description` itself, not on a refine:
// refines are invisible to `z.toJSONSchema`, so a refined bound would advertise the fetch-wide
// cap in `tools/list` while enforcing 280 at runtime. The structural max keeps the advertised
// schema and the enforced bound identical; the hard cap also satisfies the `preview`-labeled
// rule of `listingSchema`, so no second check is needed here.
export const searchListingSchema = z.object({
  ...listingShape,
  description: z.string().max(MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH)
}).strict();

const conversationThreadIdSchema = threadIdSchema;

export const conversationThreadSchema = z.object({
  thread_id: conversationThreadIdSchema,
  participants: z.array(z.string().min(1).max(128)).max(8).optional(),
  preview: z.string().min(1).max(280).optional(),
  item_id: listingIdSchema.optional()
}).strict();

export const conversationMessageSchema = z.object({
  sender: z.enum(['you', 'other']).optional(),
  sender_name: z.string().min(1).max(128).optional(),
  text: z.string().min(1).max(2000),
  sent_at: isoDateTimeSchema.optional()
}).strict();

export type ConversationThread = z.infer<typeof conversationThreadSchema>;
export type ConversationMessage = z.infer<typeof conversationMessageSchema>;

// Read-window coverage (#146). A conversation read is a bounded window, not the whole thread, so
// it must say which end the window is anchored at and whether older messages were left out.
// `window: 'tail'` states the window's newest end was established by the explicit timestamps
// carried on the message rows — never by DOM order, whose deployed ordering is unvalidated — and
// that the rendered rows were provably the whole message set the page declared; a read that
// cannot establish either fails closed with a typed upstream error instead of returning a
// window. `truncated: true` states that older messages existed outside the returned window, so
// an absent token in the window is not proof the message is unsent. `scanned_rows` counts the
// rows the read examined: rendered message rows on the browser backend, messages on the
// fixture backend, which holds the whole synthetic conversation by construction. Optional on the
// read result: a host-injected backend that predates this additive field may omit it rather than
// fail output validation.
export const conversationReadCoverageSchema = z.object({
  window: z.literal('tail'),
  scanned_rows: z.number().int().nonnegative(),
  truncated: z.boolean()
}).strict();

export type ConversationReadCoverage = z.infer<typeof conversationReadCoverageSchema>;
export type ConversationThreadMessages = {
  thread_id: string;
  messages: ConversationMessage[];
  coverage?: ConversationReadCoverage;
};

// Cross-site shopping contract (#48). `productOffer` is a sibling of `listing`, not a
// replacement: Facebook tools keep the deployed `listing` contract, and a later comparison
// layer unions the two. Facts only — deal scoring stays consumer-side.
export const productConditionSchema = z.enum(['new', 'used', 'refurbished', 'unknown']);
export const productAvailabilitySchema = z.enum(['in_stock', 'out_of_stock', 'preorder', 'unknown']);

// Shipping-estimate provenance (#287), additive in schema 1.18.0; per-value semantics live in
// README and docs/provider-architecture.md. Invariants: `shipping_cost` is never a guaranteed landed
// total; `provider_confirmed` requires the selected option's usable CALCULATED figure AND its own
// matching `shipToLocationUsedForEstimate` echo (CALCULATED alone names only the cost type); and
// this disclosure never carries the configured or echoed country or postal code.
export const shippingEstimateProvenanceSchema = z.enum(['none', 'requested_unverified', 'provider_confirmed']);
export const shippingServiceCountSchema = z.enum(['none', 'single', 'ambiguous']);

export const shippingEvidenceSchema = z.object({
  destination: shippingEstimateProvenanceSchema,
  service: shippingServiceCountSchema
}).strict();

export type ShippingEvidence = z.infer<typeof shippingEvidenceSchema>;

export const productOfferSchema = z.object({
  provider: z.literal('ebay'),
  id: listingIdSchema,
  product_id: listingIdSchema.nullable(),
  url: httpUrlSchema,
  title: z.string().min(1).max(256),
  price: z.number().finite().nonnegative().nullable(),
  currency: currencyCodeSchema,
  condition: productConditionSchema,
  availability: productAvailabilitySchema,
  shipping_cost: z.number().finite().nonnegative().nullable(),
  shipping_currency: currencyCodeSchema.nullable(),
  // Optional and additive: a backend that predates destination-aware shipping omits it rather than
  // failing output validation, and the eBay backend always emits it so every estimate is classified.
  shipping_evidence: shippingEvidenceSchema.optional(),
  location: z.string().max(MAX_LOCATION_LENGTH).nullable(),
  seller: sellerSchema.nullable(),
  posted_at: isoDateTimeSchema.nullable(),
  updated_at: isoDateTimeSchema.nullable(),
  images: z.array(httpUrlSchema).max(6),
  state: z.enum(['active', 'sold', 'pending', 'removed', 'unknown'])
}).strict();

export type ProductOffer = z.infer<typeof productOfferSchema>;

export const shoppingSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(MAX_QUERY_LENGTH).regex(/\S/),
  min_price: z.number().finite().nonnegative().optional(),
  max_price: z.number().finite().nonnegative().optional(),
  limit: z.number().int().min(1).max(20).default(10)
}).strict().refine((input) => {
  return input.min_price === undefined || input.max_price === undefined || input.min_price <= input.max_price;
}, { message: 'min_price must be less than or equal to max_price', path: ['max_price'] });

export const shoppingFetchInputSchema = fetchByReferenceInput(
  // A legacy item id, or eBay's RESTful item id (v1|legacy|variation) exactly as Browse
  // search returns it — the only form that addresses a specific variation.
  z.string().min(1).max(MAX_LISTING_ID_LENGTH).regex(/^(?:v1\|[A-Za-z0-9][A-Za-z0-9._-]{0,60}\|[A-Za-z0-9][A-Za-z0-9._-]{0,60}|[A-Za-z0-9][A-Za-z0-9._-]*)$/)
);

export type ShoppingSearchInput = z.infer<typeof shoppingSearchInputSchema>;
export type ShoppingFetchInput = z.infer<typeof shoppingFetchInputSchema>;

// Evidence-backed search filters (#280). A filter dimension is enforced only where the configured
// backend structurally observes the underlying fact; the result report names what was applied to the
// observed window instead of implying provider-side filtering or provider-wide ranking. The condition
// vocabulary is #276 without 'unknown': a demanded filter value must be one a listing can be proven
// to hold. `max_age_days` is measured against `posted_at` only, so a listing without an observed
// posting time never satisfies it. `delivery` has no structured observation on any Phase 1 backend,
// so it is always reported unapplied rather than inferred from seller prose.
export const FILTERABLE_LISTING_CONDITIONS = ['new', 'used_like_new', 'used_good', 'used_fair', 'used', 'refurbished'] as const;
export const MARKETPLACE_DELIVERY_MODES = ['pickup', 'shipping', 'either'] as const;
export const MARKETPLACE_SORT_ORDERS = ['relevance', 'newest', 'price_asc', 'price_desc'] as const;
export const MARKETPLACE_SEARCH_FILTER_FIELDS = ['conditions', 'max_age_days', 'delivery', 'sort'] as const;
export type MarketplaceSearchFilterField = typeof MARKETPLACE_SEARCH_FILTER_FIELDS[number];
export type MarketplaceSortOrder = typeof MARKETPLACE_SORT_ORDERS[number];

export const marketplaceSearchFiltersSchema = z.object({
  conditions: z.array(z.enum(FILTERABLE_LISTING_CONDITIONS)).min(1).max(FILTERABLE_LISTING_CONDITIONS.length).optional(),
  max_age_days: z.number().int().min(1).max(3650).optional(),
  delivery: z.enum(MARKETPLACE_DELIVERY_MODES).optional(),
  sort: z.enum(MARKETPLACE_SORT_ORDERS).optional()
}).strict();
export type MarketplaceSearchFilters = z.infer<typeof marketplaceSearchFiltersSchema>;

export const searchInputSchema = z.object({
  query: z.string().trim().min(1).max(MAX_QUERY_LENGTH).regex(/\S/),
  location: z.string().trim().min(1).max(MAX_LOCATION_LENGTH).regex(/\S/),
  min_price: z.number().finite().nonnegative().optional(),
  max_price: z.number().finite().nonnegative().optional(),
  filters: marketplaceSearchFiltersSchema.optional(),
  limit: z.number().int().min(1).max(20).default(5)
}).strict().refine((input) => {
  return input.min_price === undefined || input.max_price === undefined || input.min_price <= input.max_price;
}, { message: 'min_price must be less than or equal to max_price', path: ['max_price'] });

export const fetchInputSchema = fetchByReferenceInput(providerItemIdSchema);

export const statusInputSchema = z.object({}).strict();

export const threadsListInputSchema = z.object({
  limit: z.number().int().min(1).max(20).default(10)
}).strict();

export const threadReadInputSchema = z.object({
  thread_id: conversationThreadIdSchema
}).strict();

export type ThreadsListInput = z.infer<typeof threadsListInputSchema>;
export type ThreadReadInput = z.infer<typeof threadReadInputSchema>;

// Shared outbound shapes so a prepared draft and a sent message can never drift apart.
// oxlint-disable-next-line no-control-regex -- rejecting control characters is the contract itself
const outboundMessageSchema = z.string().min(1).max(2000).regex(/^[^\u0000-\u001F\u007F]+$/, 'message must not contain control characters');
// Shared by messenger prepare/send and marketplace listing prepare/publish: the same token grammar
// binds a prepared payload to its later approved action, so a #223 publish carries the token #222
// minted and digests identically to the prepare payload the grant was approved over.
export const idempotencyTokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/);

// Messenger send contract (#63). The idempotency token is embedded in the sent message so a
// timed-out send can be reconciled against the thread before any retry (never resent blindly).
export const threadSendInputSchema = z.object({
  thread_id: conversationThreadIdSchema,
  message: outboundMessageSchema,
  idempotency_token: idempotencyTokenSchema
}).strict();

export type ThreadSendInput = z.infer<typeof threadSendInputSchema>;

// Messenger prepare contract (#62). The tool mints the idempotency token first, builds and
// validates the complete send payload, and only then digests that payload, so the published
// subject_digest is exactly what a later messenger_send authorization is checked against. It
// sends nothing and grants no approval.
export const threadPrepareInputSchema = z.object({
  thread_id: conversationThreadIdSchema,
  message: outboundMessageSchema
}).strict();

export type ThreadPrepareInput = z.infer<typeof threadPrepareInputSchema>;

/** Conversation-scoped draft context for a proposed send: the counterparty the draft would address,
 * or null when no counterparty name is attributed. Deliberately carries no thread id — the send
 * target is the caller's validated input, so a backend can never redirect a prepared send. */
export interface ConversationDraft {
  readonly participant: string | null;
}

export const runtimeErrorCodeSchema = z.enum([
  ...PROVIDER_ERROR_CODES,
  'NOT_FOUND',
  'INTERNAL_ERROR',
  'APPROVAL_REQUIRED',
  'ACTION_FORBIDDEN',
  'SURFACE_DISABLED'
]);

export const providerErrorMetadataSchema = z.object({
  action_required: z.string().min(1).max(MAX_PROVIDER_ACTION_LENGTH).optional(),
  login_url: httpUrlSchema.optional(),
  retry_after: z.number().int().nonnegative().optional(),
  // True only when a send was interrupted after its submit (Enter) was dispatched, so the
  // caller cannot categorically report the message as unsent.
  submit_triggered: z.boolean().optional()
}).strict();

export const providerErrorSchema = z.object({
  code: z.enum(PROVIDER_ERROR_CODES),
  message: z.string().min(1).max(MAX_PROVIDER_ERROR_MESSAGE_LENGTH),
  ...providerErrorMetadataSchema.shape
}).strict();

const runtimeErrorSchema = z.object({
  code: runtimeErrorCodeSchema,
  message: z.string().min(1).max(MAX_PROVIDER_ERROR_MESSAGE_LENGTH),
  ...providerErrorMetadataSchema.shape
}).strict();

export const runtimeFailureSchema = z.object({
  ok: z.literal(false),
  error: runtimeErrorSchema
}).strict();

// Search-window coverage (#277). A Marketplace search is one bounded observation of the rendered
// page — no scrolling, no pagination — so the result must say what it actually covers rather than
// presenting an unqualified list. `scope: 'observed_window'` is that statement: the listing is the
// rendered window, not the provider's whole inventory. `observed_cards` counts the listing cards the
// observation saw (before any scan cap dropped them). `truncated` is true when the window withheld
// rows it could have surfaced — a local scan/card cap that dropped observed cards, or a limit /
// dedupe / price filter that dropped a structurally valid card — and false only when nothing
// qualified was left behind. `completeness` answers a different question than `truncated`:
// `provider_confirmed` is claimed only when the provider itself confirmed the set was exhausted
// (a recognized no-results page), never merely because fewer than `limit` listings were returned;
// any other window is `unknown`, because a bounded page carries no evidence that no further results
// exist. This is additive (schema 1.14.0): a backend that predates it returns a bare listing array
// and the tool omits `coverage` rather than fabricating a claim the backend never made.
export const marketplaceSearchCoverageSchema = z.object({
  scope: z.literal('observed_window'),
  observed_cards: z.number().int().nonnegative(),
  truncated: z.boolean(),
  completeness: z.enum(['unknown', 'provider_confirmed'])
}).strict();

export type MarketplaceSearchCoverage = z.infer<typeof marketplaceSearchCoverageSchema>;

// Filter enforcement report (#280, additive in schema 1.19.0). Presence mirrors the request: a
// caller that asked for `filters` gets back which requested dimensions were enforced against the
// observed window and which this backend cannot observe at all. An unapplied dimension is reported,
// never silently ignored, and never quietly downgraded to a weaker filter. `scope` restates that a
// local filter or sort covers the observed window only, not the whole-market search or the
// provider's own ranking.
export const marketplaceSearchFilterReportSchema = z.object({
  scope: z.literal('observed_window'),
  applied: z.array(z.enum(MARKETPLACE_SEARCH_FILTER_FIELDS)).max(MARKETPLACE_SEARCH_FILTER_FIELDS.length),
  unapplied: z.array(z.enum(MARKETPLACE_SEARCH_FILTER_FIELDS)).max(MARKETPLACE_SEARCH_FILTER_FIELDS.length)
}).strict();
export type MarketplaceSearchFilterReport = z.infer<typeof marketplaceSearchFilterReportSchema>;

export const searchSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  listings: z.array(searchListingSchema).max(20),
  coverage: marketplaceSearchCoverageSchema.optional(),
  filters: marketplaceSearchFilterReportSchema.optional()
}).strict();

export const fetchSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  listing: listingSchema
}).strict();

export const facebookSessionSchema = z.object({
  status: z.enum(PROVIDER_SESSION_ASSESSMENTS)
}).strict();

/**
 * The per-surface session states `marketplace_status` reports (#147): the three browser
 * assessments plus `disabled`, which means no Facebook browser scope drives that surface at all
 * — distinct from `session_unknown`, an existing scope whose profile was never assessed.
 */
export const SURFACE_SESSION_STATUSES = [...PROVIDER_SESSION_ASSESSMENTS, 'disabled'] as const;
export type SurfaceSessionStatus = typeof SURFACE_SESSION_STATUSES[number];

export const surfaceSessionSchema = z.object({
  status: z.enum(SURFACE_SESSION_STATUSES)
}).strict();

export const capabilitySchema = z.object({
  surface: z.enum(['marketplace', 'shopping', 'messenger', 'messenger_meta', 'events', 'social']),
  provider: z.enum(['facebook', 'ebay', 'ticketmaster', 'threads']),
  backend: backendNameSchema.nullable(),
  // The deployment's configured Browse marketplace currency (#286); only the shopping row carries it.
  currency: currencyCodeSchema.optional()
}).strict();

export const statusSuccessSchema = z.object({
  ok: z.literal(true),
  service_version: z.literal(SERVICE_VERSION),
  schema_version: z.literal(SCHEMA_VERSION),
  backend: backendNameSchema,
  /** Deprecated alias of the marketplace-scope assessment for pre-1.7 consumers; when `marketplace_session` reports `disabled` this keeps the legacy browser-derived value. */
  facebook_session: facebookSessionSchema.optional(),
  /** Marketplace-scope Facebook session state, or `disabled` when the marketplace surface is not served by the Facebook backend (#147). */
  marketplace_session: surfaceSessionSchema.optional(),
  /** Messenger-scope Facebook session state, or `disabled` when no Messenger browser scope is configured (#147). */
  messenger_session: surfaceSessionSchema.optional(),
  shopping_backend: backendNameSchema.optional(),
  events_backend: backendNameSchema.optional(),
  threads_backend: backendNameSchema.optional(),
  /** Which Messenger conversation transport this deployment selected (#195). Absent on pre-1.11 hosts; `browser` is the default, `mautrix-meta` only ever appears behind the explicit selection + risk-acknowledgement gate. */
  messenger_transport: z.enum(['browser', 'mautrix-meta']).optional(),
  capabilities: z.array(capabilitySchema).min(1)
}).strict();

export const searchOutputSchema = z.union([searchSuccessSchema, runtimeFailureSchema]);
export const fetchOutputSchema = z.union([fetchSuccessSchema, runtimeFailureSchema]);

export const shoppingSearchSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  offers: z.array(productOfferSchema).max(20)
}).strict();

export const shoppingFetchSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  offer: productOfferSchema
}).strict();

export const shoppingSearchOutputSchema = z.union([shoppingSearchSuccessSchema, runtimeFailureSchema]);
export const shoppingFetchOutputSchema = z.union([shoppingFetchSuccessSchema, runtimeFailureSchema]);

// Cross-site events availability surface (#50). Read-only, sibling to `productOffer`: the
// Discovery API reports event-level on-sale status and price ranges only, never seat-level
// inventory, so `sold_out` is deliberately not produced by the live provider.
export const eventStatusSchema = z.enum(['on_sale', 'off_sale', 'sold_out', 'cancelled', 'postponed', 'rescheduled', 'unknown']);

// A confirmed local calendar date (#282), validated as a real proleptic date (leap-aware)
// without ever parsing in the server timezone: each component must survive a UTC round trip.
export const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a YYYY-MM-DD date').refine((value) => {
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}, 'Must be a valid calendar date');

// How much of an event's start time the provider actually confirmed (#282): a validated
// offset instant, a local calendar date with no usable time, or neither.
export const eventTimePrecisionSchema = z.enum(['instant', 'date', 'unknown']);
export type EventTimePrecision = z.infer<typeof eventTimePrecisionSchema>;

export const eventAvailabilitySchema = z.object({
  provider: z.literal('ticketmaster'),
  id: listingIdSchema,
  url: httpUrlSchema,
  name: z.string().min(1).max(256),
  starts_at: isoDateTimeSchema.nullable(),
  timezone: z.string().min(1).max(64).nullable(),
  status: eventStatusSchema,
  price_min: z.number().finite().nonnegative().nullable(),
  price_max: z.number().finite().nonnegative().nullable(),
  currency: currencyCodeSchema.nullable(),
  venue: z.string().min(1).max(256).nullable(),
  location: z.string().max(MAX_LOCATION_LENGTH).nullable(),
  on_sale_start: isoDateTimeSchema.nullable(),
  on_sale_end: isoDateTimeSchema.nullable(),
  classifications: z.array(z.string().min(1).max(64)).max(6),
  images: z.array(httpUrlSchema).max(6),
  local_date: calendarDateSchema.nullable().optional(),
  time_precision: eventTimePrecisionSchema.optional()
}).strict().superRefine((event, ctx) => {
  // Consistency applies only when timing fields are present; local_date is never required to match starts_at's local day.
  if (event.time_precision === 'instant' && event.starts_at === null) {
    ctx.addIssue({ code: 'custom', message: 'time_precision instant requires starts_at', path: ['time_precision'] });
  }
  if (event.time_precision === 'date' && !(event.starts_at === null && typeof event.local_date === 'string')) {
    ctx.addIssue({ code: 'custom', message: 'time_precision date requires starts_at null and local_date present', path: ['time_precision'] });
  }
  if (event.time_precision === 'unknown' && !(event.starts_at === null && (event.local_date === null || event.local_date === undefined))) {
    ctx.addIssue({ code: 'custom', message: 'time_precision unknown requires starts_at null and no confirmed local_date', path: ['time_precision'] });
  }
});

export type EventAvailability = z.infer<typeof eventAvailabilitySchema>;

// Events search filters (#281). The Discovery API reads `countryCode` as an ISO 3166-1
// alpha-2 country code and `stateCode` as a 2-3 letter uppercase state/province code
// (US states and Canadian provinces are 2 letters; Australian states/territories are 3).
// Values are validated before any request; a rejected value never reaches the provider.
// `classification` is a bounded classification NAME (segment, genre, sub-genre, type, or
// sub-type) mapped to the documented `classificationName` filter.
const MAX_CLASSIFICATION_LENGTH = 64;

// The documented `sort` values for events search are wire strings like `date,asc`. The
// public contract keeps friendly snake_case names; the provider maps them one-to-one.
// `relevance_desc` is Discovery's own default direction (best match first, per the issue
// proposal); ascending relevance is never exposed.
export const eventsSearchSortSchema = z.enum(['date_asc', 'date_desc', 'relevance_desc']);
export type EventsSearchSort = z.infer<typeof eventsSearchSortSchema>;

// Discovery's documented deep-paging bound: `size * page < 1000` on the 0-based upstream
// `page`. The public `page` keeps that same 0 base (the Muse caller paginates 0-based),
// so `page * limit` is directly the upstream record offset.
const MAX_EVENTS_SEARCH_DEPTH = 1000;

// Typed pagination/coverage read from the provider's own `page` container (or the fixture's
// exhaustive in-memory set). Never a fabricated cursor: only a validated, echoed page number
// is reported. `total_results`/`total_pages` never claim inventory or seat availability.
export const eventsSearchCoverageSchema = z.object({
  page: z.number().int().min(0),
  page_size: z.number().int().min(1),
  total_results: z.number().int().nonnegative(),
  total_pages: z.number().int().nonnegative(),
  has_more: z.boolean()
}).strict();

export const eventsSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(MAX_QUERY_LENGTH).regex(/\S/),
  city: z.string().trim().min(1).max(MAX_LOCATION_LENGTH).optional(),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a YYYY-MM-DD date').optional(),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a YYYY-MM-DD date').optional(),
  limit: z.number().int().min(1).max(20).default(10),
  country_code: z.string().trim().regex(/^[A-Z]{2}$/, 'Must be an ISO 3166-1 alpha-2 country code').optional(),
  state_code: z.string().trim().regex(/^[A-Z]{2,3}$/, 'Must be a 2-3 letter uppercase state or province code').optional(),
  classification: z.string().trim().min(1).max(MAX_CLASSIFICATION_LENGTH).regex(/\S/).optional(),
  sort: eventsSearchSortSchema.optional(),
  page: z.number().int().min(0).optional()
}).strict()
  .refine((input) => input.start_date === undefined || input.end_date === undefined || input.start_date <= input.end_date, { message: 'start_date must be on or before end_date', path: ['end_date'] })
  .refine((input) => input.page === undefined || input.page * input.limit < MAX_EVENTS_SEARCH_DEPTH, { message: 'Requested page is beyond the provider deep-paging limit: page x limit must stay below 1000', path: ['page'] });

export const eventsFetchInputSchema = fetchByReferenceInput(providerItemIdSchema);

export type EventsSearchInput = z.infer<typeof eventsSearchInputSchema>;
export type EventsSearchCoverage = z.infer<typeof eventsSearchCoverageSchema>;
export type EventsFetchInput = z.infer<typeof eventsFetchInputSchema>;

// `coverage` is additive (schema 1.13.0): present only when the backend can ground it in
// validated page metadata, absent when the provider response carried no readable page
// container. It is never a fabricated cursor or inventory claim.
export const eventsSearchSuccessSchema = z.object({ ok: z.literal(true), backend: backendNameSchema, events: z.array(eventAvailabilitySchema).max(20), coverage: eventsSearchCoverageSchema.optional() }).strict();
export const eventsFetchSuccessSchema = z.object({ ok: z.literal(true), backend: backendNameSchema, event: eventAvailabilitySchema }).strict();
export const eventsSearchOutputSchema = z.union([eventsSearchSuccessSchema, runtimeFailureSchema]);
export const eventsFetchOutputSchema = z.union([eventsFetchSuccessSchema, runtimeFailureSchema]);

// Cross-site Threads (Meta) social contract. Read-only sibling of `productOffer` and
// `eventAvailability`: facts only, mirroring the documented endpoints
// (`GET /{threads-user-id}/threads`, `GET /{media-id}/replies`,
// `GET /{threads-user-id}/mentions`, `GET /{threads-user-id}`). Own posts, reply trees for
// verified media ids, own mentions (#189), and the configured account's own profile (#283) —
// no DMs, no saved items, no keyword search, no external profile discovery, no publishing (#84/#46).
//
// `media_type` maps the API's documented enum one-to-one and falls through to `UNKNOWN`
// for anything else. Counts (`reply_count`, `like_count`) stay `null` when the API
// omits a parseable number — Number(null) and Number('') are both 0, so a missing or
// empty bound must be rejected before coercion, not defaulted to "free" / zero.
// `posted_at` accepts the documented ISO 8601-with-offset shape; a missing or
// non-parseable timestamp is `null` rather than a guessed instant. `text` follows the same
// absence-is-null rule: Meta permits image/carousel posts with no caption, so a captionless
// post is a legitimate record with `text: null` (never `''`, never a guess) rather than schema
// drift that would fail a whole page. `threads_user_id` is the provider's stable `owner.id`,
// nullable when absent — never a mutable `username` handle relabelled as an id.
// `media_urls` are bounded to `MAX_THREADS_MEDIA_URLS` and accepted only on the official
// Threads web hosts or the official Meta media CDN hosts, over HTTPS — no fabricated
// values, no guessed navigation targets, no cross-host URLs. The host policy is two layers:
// permalinks stay on the strict exact-host allowlist (`isThreadsHost`), media URLs use the
// wider display-URL allowlist (`isOfficialMediaHost`) and are dropped, never rewritten,
// when the provider returns a host outside it.
const threadsMediaTypeSchema = z.enum(['TEXT_POST', 'IMAGE', 'VIDEO', 'CAROUSEL_ALBUM', 'REPOST_FACADE', 'UNKNOWN']);
const threadsDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a YYYY-MM-DD date').refine((value) => {
  // A date-shaped string is not necessarily a calendar date: `2025-99-99` or `2025-02-30`
  // must be rejected rather than forwarded to the provider. Round-trip through UTC and
  // require every component to survive, so rollover dates fail closed.
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}, 'Must be a valid calendar date');

const threadsMediaUrlSchema = wireHttpUrlSchema(MAX_THREADS_MEDIA_URL_LENGTH)
  .refine(isOfficialThreadsMediaUrl, 'Must be an https URL on threads.net, threads.com, or an official Meta media CDN host');

const threadsPermalinkSchema = wireHttpUrlSchema(2048).refine((value) => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return isThreadsHost(host);
  } catch {
    return false;
  }
}, 'Must be an https URL on threads.net or threads.com');

// Exact-match host allowlist, never a suffix match: `threads.com.evil.example` and
// `threads.net.attacker.example` must not pass. `threads.net` / `www.threads.net` are the
// legacy roots and `threads.com` / `www.threads.com` are Meta's primary web hosts since April
// 2025; both are accepted so an official permalink is never rejected for its host.
// This is the *permalink* allowlist and it stays verbatim for `threadsPermalinkSchema`.
// Validation only — the host is never rewritten, because rewriting would fabricate a
// navigation target the provider did not return.
function isThreadsHost(host: string): boolean {
  if (host === 'threads.net' || host === 'www.threads.net') return true;
  if (host === 'threads.com' || host === 'www.threads.com') return true;
  return false;
}

// The *media URL* allowlist, deliberately wider than `isThreadsHost`:
//   * A permalink is a navigation target the provider published. It stays exact-host
//     strict, because a permalink on a host we cannot vouch for is schema drift and fails
//     the page.
//   * A media URL is a display artifact, not a load-bearing fact, and real `media_url` /
//     `thumbnail_url` values are expected to be served from Meta's media CDNs. Those roots
//     are added on top of the exact Threads hosts; a media URL on any other host is dropped
//     by the mapper (see `mapMediaUrls`) — never returned, rewritten, or substituted — while
//     this strict schema keeps any unapproved URL out of the contract entirely.
// The CDN match is a dotted-suffix match on a known root, so `notcdninstagram.com` and
// `scontent.cdninstagram.com.evil.example` both fail it.
function isOfficialMediaHost(host: string): boolean {
  if (isThreadsHost(host)) return true;
  if (host === 'cdninstagram.com' || host.endsWith('.cdninstagram.com')) return true;
  if (host === 'fbcdn.net' || host.endsWith('.fbcdn.net')) return true;
  return false;
}

// The single media-URL acceptance rule, shared by `threadsMediaUrlSchema` and the mapper's
// filter so the two can never diverge: only the schema (which also pins the zod shape and
// max-length contract) and this predicate — not the internal schema object itself — leave
// this module.
export function isOfficialThreadsMediaUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_THREADS_MEDIA_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    return isOfficialMediaHost(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export const threadsPostSchema = z.object({
  provider: z.literal('threads'),
  id: listingIdSchema,
  threads_user_id: z.string().min(1).max(64).nullable(),
  permalink: threadsPermalinkSchema,
  text: z.string().min(1).max(MAX_THREADS_TEXT_LENGTH).nullable(),
  media_type: threadsMediaTypeSchema,
  media_urls: z.array(threadsMediaUrlSchema).max(MAX_THREADS_MEDIA_URLS),
  reply_count: z.number().int().nonnegative().nullable(),
  like_count: z.number().int().nonnegative().nullable(),
  posted_at: isoDateTimeSchema.nullable()
}).strict();

export const threadsReplySchema = z.object({
  provider: z.literal('threads'),
  id: listingIdSchema,
  media_id: listingIdSchema,
  permalink: threadsPermalinkSchema,
  threads_user_id: z.string().min(1).max(64).nullable(),
  text: z.string().min(1).max(MAX_THREADS_TEXT_LENGTH).nullable(),
  media_type: threadsMediaTypeSchema,
  media_urls: z.array(threadsMediaUrlSchema).max(MAX_THREADS_MEDIA_URLS),
  posted_at: isoDateTimeSchema.nullable()
}).strict();

export type ThreadsPost = z.infer<typeof threadsPostSchema>;
export type ThreadsReply = z.infer<typeof threadsReplySchema>;

export const threadsPostsListInputSchema = z.object({
  limit: z.number().int().min(1).max(20).default(10),
  since: threadsDateSchema.optional()
}).strict();

export const threadsRepliesListInputSchema = z.object({
  media_id: listingIdSchema
}).strict();

export type ThreadsPostsListInput = z.infer<typeof threadsPostsListInputSchema>;
export type ThreadsRepliesListInput = z.infer<typeof threadsRepliesListInputSchema>;

export const threadsPostsListSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  posts: z.array(threadsPostSchema).max(MAX_THREADS_REPLY_COUNT),
  truncated: z.boolean()
}).strict();

export const threadsRepliesListSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  media_id: listingIdSchema,
  replies: z.array(threadsReplySchema).max(MAX_THREADS_REPLY_COUNT),
  truncated: z.boolean()
}).strict();

export const threadsPostsListOutputSchema = z.union([threadsPostsListSuccessSchema, runtimeFailureSchema]);
export const threadsRepliesListOutputSchema = z.union([threadsRepliesListSuccessSchema, runtimeFailureSchema]);

// Mentions (#189): public posts by OTHER profiles that tagged the app-scoped operator.
// A mention is a Threads media object — the same shape `GET /{threads-user-id}/mentions`
// returns as the user-posts endpoints — so items reuse `threadsPostSchema` verbatim.
// `threads_user_id` on a mention is the mentioning author's stable `owner.id`, not the
// operator's. Input keeps the posts calendar-date contract for tool-argument consistency,
// but `since` carries the mentions endpoint's documented lower bound: the endpoint documents
// `since` as a Unix timestamp that must be >= 1688540400, so a date whose UTC-midnight
// timestamp falls below that bound is rejected as InvalidParams here, before any request;
// the client converts accepted dates to the endpoint's timestamp type.
export const threadsMentionsListInputSchema = z.object({
  limit: z.number().int().min(1).max(20).default(10),
  since: threadsDateSchema.refine(
    (value) => {
      try {
        mentionsSinceUnixSeconds(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: `Must not be earlier than the mentions endpoint minimum timestamp ${THREADS_MENTIONS_MIN_SINCE_UNIX} (2023-07-05T07:00:00Z), i.e. 2023-07-06 or later as a UTC calendar date` }
  ).optional()
}).strict();

export const threadsMentionsListSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  mentions: z.array(threadsPostSchema).max(MAX_THREADS_REPLY_COUNT),
  truncated: z.boolean()
}).strict();

export const threadsMentionsListOutputSchema = z.union([threadsMentionsListSuccessSchema, runtimeFailureSchema]);

export type ThreadsMentionsListInput = z.infer<typeof threadsMentionsListInputSchema>;

// Own-account profile (#283): `GET /{threads-user-id}?fields=id,username,name,
// threads_profile_picture_url,threads_biography,is_verified` over the existing `threads_basic`
// scope. The endpoint can only serve the token's own app-scoped account, and the connector keeps
// it that way: the input takes no arguments, so no caller can select another account's id or
// username, and the live mapper refuses a response whose `id` is not the configured user id.
// `id` and `username` are the stable account anchor; `display_name`, `biography`, and
// `is_verified` are optional provider metadata — a field the provider did not return (or sent in
// an unreadable shape, including text past its length bound) is `null` (unknown), never invented
// and never truncated. The live mapper calls the exported bounds directly so schema and mapper
// cannot drift on what "unreadable" means. `profile_picture_url` is a display artifact like post
// media: it passes only the media-URL allowlist over HTTPS and is dropped to `null` when the
// provider returns a URL outside it — never rewritten, never substituted.
export const MAX_THREADS_PROFILE_NAME_LENGTH = 200;
export const MAX_THREADS_BIOGRAPHY_LENGTH = 2000;

export const threadsProfileSchema = z.object({
  provider: z.literal('threads'),
  id: z.string().min(1).max(64),
  username: z.string().min(1).max(64),
  display_name: z.string().min(1).max(MAX_THREADS_PROFILE_NAME_LENGTH).nullable(),
  biography: z.string().min(1).max(MAX_THREADS_BIOGRAPHY_LENGTH).nullable(),
  profile_picture_url: threadsMediaUrlSchema.nullable(),
  is_verified: z.boolean().nullable()
}).strict();

export type ThreadsProfile = z.infer<typeof threadsProfileSchema>;

export const threadsProfileGetInputSchema = z.object({}).strict();

export const threadsProfileGetSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  profile: threadsProfileSchema
}).strict();

export const threadsProfileGetOutputSchema = z.union([threadsProfileGetSuccessSchema, runtimeFailureSchema]);

export const statusOutputSchema = statusSuccessSchema;
export const threadsListOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    backend: backendNameSchema,
    threads: z.array(conversationThreadSchema).max(MAX_THREAD_LIST_COUNT),
    // Listing coverage (#151). `truncated: true` means more threads exist (or may exist) beyond
    // this bounded recent window — the verified cursor chain carried more ids than the cap or
    // limit returned, or the bounded DOM fallback could not see past its own collection bound.
    // `truncated: false` means the provider set behind this listing was proven exhausted.
    // The field is absent only for a host-injected backend that predates this additive field and
    // still returns a bare thread array; an absent field is unknown coverage, never a claim that
    // the listing is complete.
    truncated: z.boolean().optional()
  }).strict(),
  runtimeFailureSchema
]);
export const threadReadOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    backend: backendNameSchema,
    thread_id: conversationThreadIdSchema,
    messages: z.array(conversationMessageSchema).max(MAX_THREAD_READ_MESSAGE_COUNT),
    coverage: conversationReadCoverageSchema.optional()
  }).strict(),
  runtimeFailureSchema
]);

// Backfill window (#195). The experimental mautrix-meta transport's only history capability is
// paging older messages behind the tail window, so the contract is the paging itself: `before` is
// an exclusive upper bound (messages strictly older than it) and the result is a bounded window
// with truthful coverage, never an implied-complete history. `scanned_rows` counts the provider
// rows the read examined. `has_more_before` is the provider's own range disclosure (the pinned
// mautrix-meta paging exposes exactly this signal) composed with the window the caller
// receives: true means older messages are known to exist before the returned window, so it is
// also true when the cap dropped rows, because the dropped rows are older messages that sit
// before that window. False only when the provider proved the range exhausted and the cap left
// nothing out.
// `truncated` is the window truth for the caller (#151 rule): true when the provider range held
// more rows than the returned window kept — always true when `has_more_before` is true — false
// only when the range is exhausted and the cap left nothing out. Messages are chronological
// oldest-to-newest, the same order `messenger_thread_read` returns.
export const MAX_BACKFILL_MESSAGE_COUNT = 50;

/**
 * Reports whether an ISO 8601 instant names a whole millisecond. The backfill bound crosses
 * the wire as Unix milliseconds, which is the unit the transport pages on, so a bound with a
 * finer fraction would be rounded by the wire and the echoed bound would no longer be the
 * bound the window was cut at. Such a bound is refused instead of being rounded silently.
 */
function isMillisecondInstant(value: string): boolean {
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  return fraction.length <= 3;
}

export const threadBackfillInputSchema = z.object({
  thread_id: conversationThreadIdSchema,
  before: isoDateTimeSchema.refine(isMillisecondInstant, {
    message: 'before must be a whole-millisecond ISO 8601 instant'
  }),
  limit: z.number().int().min(1).max(MAX_BACKFILL_MESSAGE_COUNT).default(25)
}).strict();

export type ThreadBackfillInput = z.infer<typeof threadBackfillInputSchema>;

export const conversationBackfillCoverageSchema = z.object({
  window: z.literal('backfill'),
  before: isoDateTimeSchema,
  scanned_rows: z.number().int().nonnegative(),
  has_more_before: z.boolean(),
  truncated: z.boolean()
}).strict();

export type ConversationBackfillCoverage = z.infer<typeof conversationBackfillCoverageSchema>;

export const threadBackfillSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  thread_id: conversationThreadIdSchema,
  messages: z.array(conversationMessageSchema).max(MAX_BACKFILL_MESSAGE_COUNT),
  coverage: conversationBackfillCoverageSchema
}).strict();

export const threadBackfillOutputSchema = z.union([threadBackfillSuccessSchema, runtimeFailureSchema]);

// 'sent' means delivered or reconciled-confirmed; 'unknown' means the outcome was never
// confirmed after a timeout. Unconfirmed sends are reported as unknown, not as failure
// or success (provider-action-boundaries: timeout and resend semantics).
export const sendDeliveryStatusSchema = z.enum(['sent', 'unknown']);

export const sendSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  thread_id: conversationThreadIdSchema,
  status: sendDeliveryStatusSchema
}).strict();

export const sendOutputSchema = z.union([sendSuccessSchema, runtimeFailureSchema]);

// Prepared draft envelope (#62). `status: 'draft'` and `sent: false` are literals so no consumer
// can read a prepared draft as a delivery or an authorization; `send_input` is the exact object a
// later messenger_send will be authorized against, and `subject_digest` its digest. `rendered_message`
// is bounded at 2131 — a 2000-character message plus one space, the opening bracket, a 128-character
// token, and the closing bracket.
export const prepareDraftCounterpartyMarkerSchema = z.object({
  included: z.literal(true),
  token: idempotencyTokenSchema,
  // Exactly one bracketed marker, so a later reconciliation can never match an ambiguous text.
  occurrences: z.literal(1),
  disclosure: z.string().min(1).max(320)
}).strict();

export const prepareSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  thread_id: conversationThreadIdSchema,
  status: z.literal('draft'),
  sent: z.literal(false),
  participant: z.string().min(1).max(128).nullable(),
  draft_message: outboundMessageSchema,
  rendered_message: z.string().min(1).max(2131),
  counterparty_marker: prepareDraftCounterpartyMarkerSchema,
  idempotency_token: idempotencyTokenSchema,
  send_input: threadSendInputSchema,
  subject_digest: z.string().regex(/^[0-9a-f]{64}$/, 'subject_digest must be a lowercase sha-256 hex digest')
}).strict();

export const prepareOutputSchema = z.union([prepareSuccessSchema, runtimeFailureSchema]);

// Personal-inbox consumer discovery (#79, evidence record merged in docs/
// messenger-personal-search-design.md). The verified source is the Facebook homepage header
// Messenger menu: one region-scoped chats grid whose rows each carry one provider-supplied
// same-origin thread route — plain `/messages/t/{key}` or E2EE `/messages/e2ee/t/{key}` — plus
// provider-rendered per-row fields. `route` preserves the provider's own route provenance: an
// E2EE-surfaced key is never rewritten to the plain path. The 2026-10-31 field-semantics record
// attributes the row's rendered text structurally: the first text span is the participant/thread
// label (`participants`), the second is the message snippet (`preview`), while the row's
// presence label and its timestamp (the single `abbr`) are excluded — they are not allowlisted
// search fields and are never flattened into one. Any row whose text shape does not match that
// contract is structure drift and fails the whole observation closed (#186 review).
export const consumerThreadSchema = z.object({
  thread_id: conversationThreadIdSchema,
  route: z.enum(['plain', 'e2ee']),
  participants: z.array(z.string().min(1).max(128)).max(8).optional(),
  preview: z.string().min(1).max(280).optional()
}).strict();

export type ConsumerThread = z.infer<typeof consumerThreadSchema>;

// Menu-window coverage (#79). The menu source exposes no pagination signal — no `page_info` was
// ever observed on it — so `complete` is `false` permanently for the Facebook backend: the
// listing covers only the observed recent menu window, a partial scan is never labelled
// comprehensive, and an empty result is a window-scoped negative ("no match in the observed
// window"), never authoritative absence. `truncated` stays cap-truthful (#151 rule): true when
// the verified observation carried more threads than the bounded return window kept. The fixture
// backend, which holds its whole synthetic list by construction, reports `complete: true`.
export const consumerMenuCoverageSchema = z.object({
  threads_observed: z.number().int().nonnegative(),
  window: z.literal('recent-load'),
  complete: z.boolean()
}).strict();

export type ConsumerMenuCoverage = z.infer<typeof consumerMenuCoverageSchema>;

export const consumerThreadsListInputSchema = z.object({
  limit: z.number().int().min(1).max(20).default(10)
}).strict();

export type ConsumerThreadsListInput = z.infer<typeof consumerThreadsListInputSchema>;

export const consumerThreadsListOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    backend: backendNameSchema,
    threads: z.array(consumerThreadSchema).max(20),
    truncated: z.boolean(),
    coverage: consumerMenuCoverageSchema
  }).strict(),
  runtimeFailureSchema
]);

export const consumerThreadsSearchInputSchema = z.object({
  // Strict query input: trimmed, bounded, non-blank, and free of control characters — the same
  // character discipline as the outbound message contract, documented in the tool contract (#79).
  query: z.string().trim().min(1).max(MAX_QUERY_LENGTH)
    // oxlint-disable-next-line no-control-regex -- rejecting control characters is the contract itself
    .regex(/^[^\u0000-\u001F\u007F]+$/, 'query must not contain control characters')
    .regex(/\S/),
  limit: z.number().int().min(1).max(20).default(10)
}).strict();

export type ConsumerThreadsSearchInput = z.infer<typeof consumerThreadsSearchInputSchema>;

// The searched field set is part of the result: `matched_on` names the allowlisted fields that
// matched per thread, and `coverage.searchable_fields` names the fields the query was matched
// against at all, so a caller always knows what an empty result means.
export const consumerThreadMatchSchema = consumerThreadSchema.extend({
  matched_on: z.array(z.enum(['participants', 'preview'])).min(1)
}).strict();

export type ConsumerThreadMatch = z.infer<typeof consumerThreadMatchSchema>;

export const consumerSearchCoverageSchema = consumerMenuCoverageSchema.extend({
  searchable_fields: z.array(z.enum(['participants', 'preview'])).max(2)
}).strict();

export type ConsumerSearchCoverage = z.infer<typeof consumerSearchCoverageSchema>;

export const consumerThreadsSearchOutputSchema = z.union([
  z.object({
    ok: z.literal(true),
    backend: backendNameSchema,
    matches: z.array(consumerThreadMatchSchema).max(20),
    truncated: z.boolean(),
    coverage: consumerSearchCoverageSchema
  }).strict(),
  runtimeFailureSchema
]);
// Saved-listing discovery (#279). The caller's own saved Marketplace bookmarks, read back as
// canonical `Listing` records — never a second listing shape, and never a save/unsave write.
// A page is bounded with truthful coverage: `next_cursor` carries an opaque continuation only when
// the backend can offer one that is safe to follow; an empty listing array with a null cursor is
// only a verified-empty result when coverage says the provider set behind it was exhausted.
// A saved bookmark whose record the backend cannot read is reported in `unavailable_ids` instead
// of vanishing, so a caller can tell "not saved" from "saved but unavailable".
export const MAX_SAVED_LISTINGS_WINDOW = 20;
export const MAX_SAVED_LISTINGS_CURSOR_LENGTH = 32;

// The continuation token: an opaque window offset, base64url without padding. The grammar demands
// a canonical round-trip (pattern, decoded decimal offset, and re-encode equality), so an edited
// or foreign token fails fast as malformed arguments instead of reaching a backend, and every
// accepted cursor decodes to a safe offset. The grammar proves canonical form, not issuance: a
// caller can build a well-formed token for any offset, which is harmless for offset-based reads.
const SAVED_LISTINGS_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function isSavedListingsCursor(value: string): boolean {
  if (!SAVED_LISTINGS_CURSOR_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  if (!/^(?:0|[1-9][0-9]*)$/.test(decoded) || !Number.isSafeInteger(Number(decoded))) return false;
  return Buffer.from(decoded, 'utf8').toString('base64url') === value;
}

export function encodeSavedListingsCursor(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError('Saved-listings cursor offset must be a non-negative safe integer');
  }
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

export function decodeSavedListingsCursor(value: string): number {
  // Input validation admits only canonical cursors, so a failure here is a backend or dispatch bug,
  // not caller input.
  if (!isSavedListingsCursor(value)) throw new TypeError('Unrecognized saved-listings cursor');
  return Number(Buffer.from(value, 'base64url').toString('utf8'));
}

export const savedListingsInputSchema = z.object({
  limit: z.number().int().min(1).max(MAX_SAVED_LISTINGS_WINDOW).default(10),
  cursor: z.string().max(MAX_SAVED_LISTINGS_CURSOR_LENGTH)
    .refine(isSavedListingsCursor, 'cursor must be an opaque continuation token from a previous marketplace_saved_listings result')
    .optional()
}).strict();

export type SavedListingsInput = z.infer<typeof savedListingsInputSchema>;

// `complete` means the provider set behind this page was proven exhausted; `bounded` means the
// page is a window with more items (or more unknown) behind it; `unknown` means the backend cannot
// tell whether anything remains. A complete page never carries a continuation.
export const savedListingsCoverageSchema = z.enum(['bounded', 'complete', 'unknown']);
export type SavedListingsCoverage = z.infer<typeof savedListingsCoverageSchema>;

export const savedListingsSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  listings: z.array(listingSchema).max(MAX_SAVED_LISTINGS_WINDOW),
  // Saved ids the window examined but could not resolve to a Listing. The window is at most
  // MAX_SAVED_LISTINGS_WINDOW saved entries, so this bound is provable without dropping any.
  unavailable_ids: z.array(listingIdSchema).max(MAX_SAVED_LISTINGS_WINDOW),
  next_cursor: z.string().max(MAX_SAVED_LISTINGS_CURSOR_LENGTH).nullable(),
  coverage: savedListingsCoverageSchema
}).strict().superRefine((page, ctx) => {
  if (page.listings.length + page.unavailable_ids.length > MAX_SAVED_LISTINGS_WINDOW) {
    ctx.addIssue({ code: 'custom', message: 'a page may examine at most 20 saved entries across listings and unavailable_ids combined', path: ['listings'] });
  }
  if (page.next_cursor !== null && !isSavedListingsCursor(page.next_cursor)) {
    ctx.addIssue({ code: 'custom', message: 'next_cursor must be a canonical opaque continuation token', path: ['next_cursor'] });
  }
  if (page.coverage === 'complete' && page.next_cursor !== null) {
    ctx.addIssue({ code: 'custom', message: 'a complete page cannot carry a continuation cursor', path: ['next_cursor'] });
  }
});

export const savedListingsOutputSchema = z.union([savedListingsSuccessSchema, runtimeFailureSchema]);

// Bounded seller reputation lookup (#278). A caller names one listing — canonical id or a URL
// carrying exactly the item identifier the existing fetch path resolves — and receives only the
// reputation attributes a supported observation attributes to that listing's own seller. The
// shape follows the Muse archive's seller-info contract (rating, number of ratings, feedback
// attributes) minus every profile identifier: no seller id, no seller URL, no contact field, no
// follower graph, and never an inferred trust score or people search.
export const MAX_SELLER_FEEDBACK_LABELS = 8;

// `rating` is pinned to a 0-to-5 star scale so a published number always means the same unit:
// an observation whose scale cannot be proven to be this one stays `null`, and a live scale is
// confirmed by the proof gate in docs/marketplace-seller-reputation-research.md — never
// reinterpreted to fit here. Field nullness is the unknown/verified-empty distinction: a null
// `rating_count` was never observed; a `rating_count` of 0 is a structurally observed empty
// state, and `feedback` lists only attribute rows the observation carried.
const sellerFeedbackAttributeSchema = z.object({
  label: z.string().min(1).max(64),
  count: z.number().int().nonnegative().nullable()
}).strict();

export const sellerReputationSchema = z.object({
  listing_id: listingIdSchema,
  seller_name: z.string().min(1).max(128).nullable(),
  rating: z.number().finite().min(0).max(5).nullable(),
  rating_count: z.number().int().nonnegative().nullable(),
  feedback: z.array(sellerFeedbackAttributeSchema).max(MAX_SELLER_FEEDBACK_LABELS)
}).strict()
  // An average exists only over a known positive number of ratings: a rating beside a missing
  // or zero rating count is an unverified zero and never publishes. A rating count of 0 is a
  // structurally observed empty state, so non-empty feedback beside it is a contradiction. This
  // mirrors FixtureBackend.getSellerReputation, which rejects the same observation as
  // "verified empty reputation contradicts non-empty feedback", so an injected backend cannot
  // publish what the reference path refuses.
  .superRefine((value, ctx) => {
    if (value.rating !== null && (value.rating_count === null || value.rating_count === 0)) {
      ctx.addIssue({ code: 'custom', message: 'a rating requires a verified positive rating_count', path: ['rating'] });
    }
    if (value.rating_count === 0 && value.feedback.length > 0) {
      ctx.addIssue({ code: 'custom', message: 'a verified-empty rating count contradicts non-empty feedback', path: ['feedback'] });
    }
  });

export type SellerReputation = z.infer<typeof sellerReputationSchema>;

export const sellerInfoInputSchema = fetchByReferenceInput(providerItemIdSchema);

export type SellerInfoInput = z.infer<typeof sellerInfoInputSchema>;

export const sellerInfoSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  reputation: sellerReputationSchema
}).strict();

export const sellerInfoOutputSchema = z.union([sellerInfoSuccessSchema, runtimeFailureSchema]);

// Own-listings read (#222). The operator's OWN Marketplace listings — the seller-management
// surface — as one bounded page. This is distinct from saved-listing discovery (#279, the caller's
// saved bookmarks) and from seller reputation (#278): these are listings the account itself
// created, including drafts the public `Listing` contract never carries. `status` is the
// seller-facing lifecycle (active/pending/sold/draft), never a consumer `state`; a draft has no
// public URL until published, so its `url` is null, and a currency the observation could not
// establish stays null rather than guessed. The page echoes the owning account identity,
// the size of the observed set, a safe continuation cursor, truthful coverage, and a sha-256 digest
// of the returned window the caller can reconcile against on a later read. Read-only: no write.
export const MAX_OWN_LISTINGS_WINDOW = 20;
export const MAX_OWN_LISTINGS_CURSOR_LENGTH = 32;

export const OWN_LISTING_STATUSES = ['active', 'pending', 'sold', 'draft'] as const;
export const ownListingStatusSchema = z.enum(OWN_LISTING_STATUSES);
export type OwnListingStatus = typeof OWN_LISTING_STATUSES[number];

// The seller surface speaks real ISO 4217 currencies, not any three-letter token: `ABC` is
// ISO-4217-shaped but carries no currency, so a prospective publish would digest and later authorize
// a unit no provider can price — the #222 rule that unknown currency semantics stay explicit rather
// than guessed. Kept as an explicit constant mirroring the ISO 4217 registry (ICU's
// `Intl.supportedValuesOf('currency')`), so validation is deterministic and needs no runtime locale
// data; like ICU it excludes pseudo/test codes (`XXX`, `XTS`), metal and fund unit-of-account codes
// (`XAU`, `CLF`, `MXV`) that are not pricing currencies, and fabricated tokens. Validation only — a
// code is never rewritten. Shared by the own-listings read and the prepare input + canonical payload
// so the read, the submission, and the digest-bound draft cannot drift apart.
const ISO_4217_CURRENCIES: ReadonlySet<string> = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD',
  'AWG', 'AZN', 'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF',
  'BMD', 'BND', 'BOB', 'BRL', 'BSD', 'BTN', 'BWP', 'BYN',
  'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY', 'COP', 'CRC',
  'CUC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD',
  'EGP', 'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL',
  'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL',
  'HRK', 'HTG', 'HUF', 'IDR', 'ILS', 'INR', 'IQD', 'IRR',
  'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KMF',
  'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR',
  'LRD', 'LSL', 'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK',
  'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR',
  'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD', 'OMR',
  'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR',
  'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG',
  'SEK', 'SGD', 'SHP', 'SLE', 'SLL', 'SOS', 'SRD', 'SSP',
  'STN', 'SVC', 'SYP', 'SZL', 'THB', 'TJS', 'TMT', 'TND',
  'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX', 'USD',
  'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD',
  'XCG', 'XDR', 'XOF', 'XPF', 'XSU', 'YER', 'ZAR', 'ZMW',
  'ZWG', 'ZWL'
]);

/** True for an exact, upper-case ISO 4217 code in the registry. Case is not folded here: the prepare
 *  input canonicalizes a caller's lower-case entry to upper case before this is consulted. */
export function isIso4217Currency(value: unknown): boolean {
  return typeof value === 'string' && ISO_4217_CURRENCIES.has(value);
}

export const ownListingSchema = z.object({
  id: listingIdSchema,
  status: ownListingStatusSchema,
  title: z.string().min(1).max(256),
  price: z.number().finite().nonnegative().nullable(),
  // Same currency registry as the prepared listing, so an own-listing read and a prospective publish
  // state the same unit for the same field. The regex keeps the canonical upper-case shape in the
  // public schema; the refine refuses a well-formed-but-unsupported code such as `ABC`. Null is the
  // explicit unknown: a backend that could not observe the unit reports null instead of failing the
  // whole page, and prepare still requires a supported code, so a null never reaches a publish.
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be an upper-case 3-letter ISO 4217 code').refine(isIso4217Currency, 'currency must be a supported ISO 4217 currency code').nullable(),
  location: z.string().min(1).max(MAX_LOCATION_LENGTH),
  url: httpUrlSchema.nullable(),
  posted_at: isoDateTimeSchema.nullable(),
  updated_at: isoDateTimeSchema.nullable()
}).strict().superRefine((listing, ctx) => {
  // A draft is unpublished, so it carries no public URL; a backend serving both is a contradiction
  // the shared contract refuses rather than passes through.
  if (listing.status === 'draft' && listing.url !== null) {
    ctx.addIssue({ code: 'custom', message: 'a draft listing cannot carry a public url', path: ['url'] });
  }
});

export type OwnListing = z.infer<typeof ownListingSchema>;

// The owning-account identity echo, data-minimized to a display handle: no contact field and no
// inferred trust score. A backend that cannot attribute an account still echoes nulls, never a guess.
export const ownListingsAccountSchema = z.object({
  id: z.string().min(1).max(128).nullable(),
  name: z.string().min(1).max(128).nullable()
}).strict();
export type OwnListingsAccount = z.infer<typeof ownListingsAccountSchema>;

// Same opaque offset grammar as the saved-listings continuation: a canonical base64url decimal
// offset that must round-trip, so an edited or foreign token fails fast as malformed arguments. The
// grammar proves canonical form, not issuance.
const OWN_LISTINGS_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function isOwnListingsCursor(value: string): boolean {
  if (!OWN_LISTINGS_CURSOR_PATTERN.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  if (!/^(?:0|[1-9][0-9]*)$/.test(decoded) || !Number.isSafeInteger(Number(decoded))) return false;
  return Buffer.from(decoded, 'utf8').toString('base64url') === value;
}

export function encodeOwnListingsCursor(offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new TypeError('Own-listings cursor offset must be a non-negative safe integer');
  }
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

export function decodeOwnListingsCursor(value: string): number {
  // Input validation admits only canonical cursors, so a failure here is a backend or dispatch bug.
  if (!isOwnListingsCursor(value)) throw new TypeError('Unrecognized own-listings cursor');
  return Number(Buffer.from(value, 'base64url').toString('utf8'));
}

export const ownListingsInputSchema = z.object({
  limit: z.number().int().min(1).max(MAX_OWN_LISTINGS_WINDOW).default(10),
  status: ownListingStatusSchema.optional(),
  cursor: z.string().max(MAX_OWN_LISTINGS_CURSOR_LENGTH)
    .refine(isOwnListingsCursor, 'cursor must be an opaque continuation token from a previous marketplace_my_listings result')
    .optional()
}).strict();

export type OwnListingsInput = z.infer<typeof ownListingsInputSchema>;

// `complete` means the owning account's filtered set was proven exhausted; `bounded` means the
// window has more items (or more unknown) behind it; `unknown` means the backend cannot tell.
export const ownListingsCoverageSchema = z.enum(['bounded', 'complete', 'unknown']);
export type OwnListingsCoverage = z.infer<typeof ownListingsCoverageSchema>;

export const ownListingsSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  // Provenance echo: these are the operator's own-account listings, observed as a bounded window.
  source: z.literal('own_account'),
  account: ownListingsAccountSchema,
  listings: z.array(ownListingSchema).max(MAX_OWN_LISTINGS_WINDOW),
  // The size of the filtered set the observation is drawn from, so a bounded window says how much
  // it covers; a backend holding the whole set by construction reports the exhaustive count.
  observed_count: z.number().int().nonnegative(),
  next_cursor: z.string().max(MAX_OWN_LISTINGS_CURSOR_LENGTH).nullable(),
  coverage: ownListingsCoverageSchema,
  digest: z.string().regex(/^[0-9a-f]{64}$/, 'digest must be a lowercase sha-256 hex digest')
}).strict().superRefine((page, ctx) => {
  if (page.next_cursor !== null && !isOwnListingsCursor(page.next_cursor)) {
    ctx.addIssue({ code: 'custom', message: 'next_cursor must be a canonical opaque continuation token', path: ['next_cursor'] });
  }
  if (page.coverage === 'complete' && page.next_cursor !== null) {
    ctx.addIssue({ code: 'custom', message: 'a complete page cannot carry a continuation cursor', path: ['next_cursor'] });
  }
  // The served window is a subset of the observed set, so it can never be larger. A `complete` page
  // may legitimately be smaller (a later page of a set partly read already), and the schema cannot
  // know the cursor's offset, so this bound is the relation it can always prove.
  if (page.listings.length > page.observed_count) {
    ctx.addIssue({ code: 'custom', message: 'a page cannot serve more listings than its observed set contains', path: ['observed_count'] });
  }
});

export const ownListingsOutputSchema = z.union([ownListingsSuccessSchema, runtimeFailureSchema]);

// Side-effect-free listing preparation (#222). Validates and canonicalizes a PROSPECTIVE listing
// entirely locally — no provider call, no write, no publish, no scheduling. Risk class `prepare`:
// it needs no approval grant and grants none, and it must never claim a listing is published or
// scheduled. It mirrors `messenger_prepare`: mint an idempotency token, canonicalize the payload,
// then digest the current local prospective publish payload (token included) so a later approved
// publish (#223) is authorized against exactly this digest, never the smaller raw input. The digest
// binds the locally prepared payload, not a provider-complete create form: while #221's field
// inventory is pending, #223 must not silently add or resolve write fields after authorization.
// Currency is upper-cased and validated against the ISO 4217 registry above, so a well-formed but
// unsupported code such as `ABC` is refused rather than canonicalized; text fields are trimmed and
// whitespace-run collapsed. No image is fetched and no provider route is contacted.
// A prospective listing's images are display artifacts the later publish (#223) carries to the
// provider, so they are accepted only on the Meta media CDN roots Marketplace photos are served from:
// an arbitrary host, an insecure scheme, or a provider/navigation URL would otherwise enter the
// digest-bound payload an approval authorizes. Exact host or dotted suffix on a known root, https
// only, so `fbcdn.net.evil.example`, `notfbcdn.net`, and any `http://` form are refused. Narrower
// than the Threads surface's media allowlist, which also accepts that surface's permalink hosts.
const MAX_SELLER_IMAGE_URL_LENGTH = 2048;
const MAX_SELLER_IMAGE_URLS = 6;
const SELLER_IMAGE_HOST_ROOTS = ['fbcdn.net', 'cdninstagram.com'] as const;

/** The single image-URL acceptance rule for the seller surface, shared by the input and canonical
 *  schemas so the two cannot drift. Validation only: a host is never rewritten. */
export function isSellerImageUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_SELLER_IMAGE_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return SELLER_IMAGE_HOST_ROOTS.some((root) => host === root || host.endsWith(`.${root}`));
  } catch {
    return false;
  }
}

const sellerImageUrlSchema = z.string().max(MAX_SELLER_IMAGE_URL_LENGTH).url().regex(/^[Hh][Tt][Tt][Pp][Ss]:\/\/[^\s/@]+(?:[/?#][^\s]*)?$/).meta({ format: 'uri' })
  .refine(isSellerImageUrl, `images must be https URLs on ${SELLER_IMAGE_HOST_ROOTS.join(' or ')}`);

export const listingPrepareInputSchema = z.object({
  title: z.string().trim().min(1).max(256).regex(/\S/),
  price: z.number().finite().nonnegative().nullable(),
  // Case-insensitive entry (canonicalize upper-cases it), but the refined membership check refuses a
  // well-formed-but-unsupported code so the digest-bound payload never guesses a currency (#222).
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'currency must be a 3-letter ISO 4217 code').refine((value) => isIso4217Currency(value.toUpperCase()), 'currency must be a supported ISO 4217 currency code'),
  location: z.string().trim().min(1).max(MAX_LOCATION_LENGTH).regex(/\S/),
  description: z.string().trim().max(280).optional(),
  condition: listingConditionSchema.optional(),
  images: z.array(sellerImageUrlSchema).max(MAX_SELLER_IMAGE_URLS).optional()
}).strict();

export type ListingPrepareInput = z.infer<typeof listingPrepareInputSchema>;

// The canonical prospective listing: a draft with no id and no public URL, the exact object a later
// publish would carry. `status: 'draft'` is a literal so a caller can never read it as a live listing.
export const preparedListingSchema = z.object({
  status: z.literal('draft'),
  title: z.string().min(1).max(256),
  price: z.number().finite().nonnegative().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be an upper-case 3-letter ISO 4217 code').refine(isIso4217Currency, 'currency must be a supported ISO 4217 currency code'),
  location: z.string().min(1).max(MAX_LOCATION_LENGTH),
  description: z.string().max(280),
  condition: listingConditionSchema.optional(),
  images: z.array(sellerImageUrlSchema).max(MAX_SELLER_IMAGE_URLS)
}).strict();

export type PreparedListing = z.infer<typeof preparedListingSchema>;

/** Canonicalize a validated prospective listing: trim and run-collapse text, upper-case currency,
 *  default an absent description and image set. Pure and local; it contacts no provider. */
export function canonicalizeProspectiveListing(input: ListingPrepareInput): PreparedListing {
  const collapse = (value: string): string => value.trim().replace(/\s+/g, ' ');
  return {
    status: 'draft',
    title: collapse(input.title),
    price: input.price,
    currency: input.currency.trim().toUpperCase(),
    location: collapse(input.location),
    description: input.description === undefined ? '' : collapse(input.description),
    ...(input.condition !== undefined ? { condition: input.condition } : {}),
    images: input.images ?? []
  };
}

export const listingPrepareSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  status: z.literal('draft'),
  published: z.literal(false),
  scheduled: z.literal(false),
  canonical_listing: preparedListingSchema,
  idempotency_token: idempotencyTokenSchema,
  subject_digest: z.string().regex(/^[0-9a-f]{64}$/, 'subject_digest must be a lowercase sha-256 hex digest')
}).strict();

export const listingPrepareOutputSchema = z.union([listingPrepareSuccessSchema, runtimeFailureSchema]);

// Approved marketplace listing publish (#223). The input is exactly the prepare-published payload —
// `{ idempotency_token, listing }` where `listing` is the canonical `PreparedListing` #222 returned —
// so dispatch's `subjectDigest(parsed.data)` reproduces prepare's `subject_digest` and the single-use
// grant authorizes precisely this publish. `listing` reuses `preparedListingSchema` unchanged, and no
// field is added or resolved after authorization: publish ships the approved listing whole, never the
// raw #222 input. Risk class `send` — it needs a single-use approval grant and never self-issues one.
export const listingPublishInputSchema = z.object({
  idempotency_token: idempotencyTokenSchema,
  listing: preparedListingSchema
}).strict();

export type ListingPublishInput = z.infer<typeof listingPublishInputSchema>;

// Publish outcome vocabulary. `published` is a provider-confirmed create carrying a canonical listing
// id (and a canonical URL when the provider proves one); `unknown` means the submit was dispatched but
// its outcome was never confirmed, so the caller reconciles against own-listing state before any retry
// and never blind-resubmits. An ambiguous submit is never reported as a guessed success or failure.
export const listingPublishStatusSchema = z.enum(['published', 'unknown']);
export type ListingPublishStatus = z.infer<typeof listingPublishStatusSchema>;

export const listingPublishSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  status: listingPublishStatusSchema,
  // Canonical provider identity, proven only when `status` is `published`.
  listing_id: z.string().min(1).max(MAX_LISTING_ID_LENGTH).nullable(),
  url: httpUrlSchema.nullable(),
  // Echo of the token the grant was bound to, so the caller reconciles this publish later.
  idempotency_token: idempotencyTokenSchema,
  // Only on an unconfirmed submit: the required next step, and the reason a retry is a new approval.
  // A confirmed publish has nothing left to reconcile, so it must not carry the directive.
  reconciliation: z.literal('reconcile_before_retry').optional()
}).strict().superRefine((result, ctx) => {
  if (result.status === 'published') {
    if (result.listing_id === null) {
      ctx.addIssue({ code: 'custom', message: 'a published result must carry a canonical provider listing id', path: ['listing_id'] });
    }
    if (result.reconciliation !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'a confirmed publish has nothing to reconcile before retry', path: ['reconciliation'] });
    }
  }
  if (result.status === 'unknown') {
    if (result.listing_id !== null || result.url !== null) {
      ctx.addIssue({ code: 'custom', message: 'an unknown result cannot name a listing identity it did not confirm', path: ['listing_id'] });
    }
    if (result.reconciliation !== 'reconcile_before_retry') {
      ctx.addIssue({ code: 'custom', message: 'an unknown result must tell the caller to reconcile before any retry', path: ['reconciliation'] });
    }
  }
});

export const listingPublishOutputSchema = z.union([listingPublishSuccessSchema, runtimeFailureSchema]);

// Approved listing edit (#343). The seller surface's update write, separate from the publish
// above: it changes the explicitly listed fields of ONE listing the operator already owns, and a
// single-use approval grant binds the exact edit payload — the listing id, the explicit operation
// marker, the expected current state — `status`/`updated_at` from `marketplace_my_listings`, plus the
// old photo set a replacement declares — and the changed fields only. Omitted fields keep their
// current values, and an explicit new photo set replaces the old set whole, never appends to it: the
// own-listings read carries no images, so the old set is the caller's own current one (prepared or
// previously-edited photos) that the payload carries beside the new set, covering the replacement.
// The backend re-verifies the listing's ownership and current
// state before applying anything — and to claim that duplicate/stale protection it MUST enforce
// the check at the write boundary (an atomic conditional update or an equivalent proven exclusion
// covering any outstanding submit), not merely read-then-write — so a stale expectation fails
// closed instead of editing a listing that moved on. Risk class `send` — it needs a single-use
// approval grant and never self-issues one. Mark-sold and removal are separate actions and are
// never conflated with edit; an edit never changes the listing's status.
export const LISTING_EDIT_FIELDS = ['title', 'price', 'currency', 'location', 'description', 'condition', 'images'] as const;

// The canonical seller-text form the edit contract stores: trimmed with internal whitespace runs
// collapsed to single spaces — the same form `canonicalizeProspectiveListing` produces — so the
// value the grant authorizes is exactly the value an edit stores and no field is resolved after
// authorization. The edit input schema enforces this form directly (prepare canonicalizes a
// prospective listing before it is ever digested; an edit fragment arrives already canonical).
export function isCanonicalSellerText(value: string): boolean {
  return value === value.trim().replace(/\s+/g, ' ');
}

// The explicitly changed fields, each optional: presence means "change to this", absence means
// "keep the current value". A change set must name at least one field — an edit with no changed
// fields is refused rather than a write that reports a no-op success. The bounds, the currency
// rule, and the image rule mirror the prepare input, so an edit can never carry a value the
// prospective-listing contract refuses; `images` is the complete replacement photo set, not an
// addition to the current one.
const listingEditChangesSchema = z.object({
  title: z.string().trim().min(1).max(256).regex(/\S/).refine(isCanonicalSellerText).optional(),
  price: z.number().finite().nonnegative().nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be an upper-case 3-letter ISO 4217 code').refine(isIso4217Currency, 'currency must be a supported ISO 4217 currency code').optional(),
  location: z.string().trim().min(1).max(MAX_LOCATION_LENGTH).regex(/\S/).refine(isCanonicalSellerText).optional(),
  description: z.string().trim().max(280).refine(isCanonicalSellerText).optional(),
  condition: listingConditionSchema.optional(),
  images: z.array(sellerImageUrlSchema).max(MAX_SELLER_IMAGE_URLS).optional()
}).strict().refine((changes) => LISTING_EDIT_FIELDS.some((field) => changes[field] !== undefined), {
  message: 'an edit must change at least one field',
  path: ['changes']
});

export type ListingEditChanges = z.infer<typeof listingEditChangesSchema>;

// The caller's expectation of the listing's current state. `status` and `updated_at` are read from
// `marketplace_my_listings`, and the backend verifies both before applying anything; a mismatch is a
// typed stale-state refusal, never an edit applied to a listing that moved on. `images` is the old
// photo set a replacement declares — required when `changes.images` is present, so the approved
// payload always states both sides of a photo replacement. It is optional otherwise, and a declared
// set is verified as the listing's current photo set either way, so a stale declaration still fails
// closed. The own-listings read carries no image set, so the caller supplies the set currently on
// the listing (the photos it was prepared/published with, or the record a prior edit returned) and
// the backend re-verifies it order-independently: the same photos listed in another order are the
// same set, not stale state.
// After an unconfirmed photo edit the caller still holds both candidate sets, so this field stays
// answerable on a retry under fresh approval — but the reconcile read's `updated_at` is a
// staleness signal, not proof this edit landed, so when the outcome or the image set stays
// unverified the edit stays `unknown` until independently verified state reconciles it.
const listingEditExpectedSchema = z.object({
  status: ownListingStatusSchema,
  updated_at: isoDateTimeSchema.nullable(),
  images: z.array(sellerImageUrlSchema).max(MAX_SELLER_IMAGE_URLS).optional()
}).strict();

export type ListingEditExpected = z.infer<typeof listingEditExpectedSchema>;

// The exact edit payload a single-use grant authorizes: the listing id, the explicit operation
// marker (the payload names the operation it approves, so it can never be re-presented as another
// operation's payload), the expected current state, and the changed fields. Dispatch digests this
// whole input, so the grant binds the listing, the expectation, and the change set together — a
// change to any of them invalidates the grant.
export const listingEditInputSchema = z.object({
  listing_id: listingIdSchema,
  operation: z.literal('edit'),
  expected: listingEditExpectedSchema,
  changes: listingEditChangesSchema
}).strict().superRefine((input, ctx) => {
  if (input.changes.images !== undefined && input.expected.images === undefined) {
    ctx.addIssue({ code: 'custom', message: 'a photo-set replacement must declare the old photo set it replaces', path: ['expected', 'images'] });
  }
});

export type ListingEditInput = z.infer<typeof listingEditInputSchema>;

// The updated seller record a confirmed edit returns: the own-listing fields
// `marketplace_my_listings` serves, plus the content fields the edit contract owns (`description`,
// `condition`, `images`), which the own-listings read's public schema does not carry. It reuses
// the own-listing contract's bounds and its draft-cannot-carry-a-url rule, so an edited record
// never contradicts the read.
export const editedListingSchema = z.object({
  id: listingIdSchema,
  status: ownListingStatusSchema,
  title: z.string().min(1).max(256),
  price: z.number().finite().nonnegative().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be an upper-case 3-letter ISO 4217 code').refine(isIso4217Currency, 'currency must be a supported ISO 4217 currency code').nullable(),
  location: z.string().min(1).max(MAX_LOCATION_LENGTH),
  url: httpUrlSchema.nullable(),
  posted_at: isoDateTimeSchema.nullable(),
  updated_at: isoDateTimeSchema.nullable(),
  description: z.string().max(280),
  condition: listingConditionSchema.optional(),
  images: z.array(sellerImageUrlSchema).max(MAX_SELLER_IMAGE_URLS)
}).strict().superRefine((listing, ctx) => {
  if (listing.status === 'draft' && listing.url !== null) {
    ctx.addIssue({ code: 'custom', message: 'a draft listing cannot carry a public url', path: ['url'] });
  }
});

export type EditedListing = z.infer<typeof editedListingSchema>;

// Edit outcome vocabulary, mirroring the publish contract (#223). `edited` is a provider-confirmed
// edit carrying the updated record; `unknown` means the submit was dispatched but its outcome was
// never confirmed, so the caller reconciles against own-listing state before any retry and never
// blind-resubmits. An ambiguous submit is never reported as a guessed success or failure. A
// photo-changing edit that lands here is not provably recoverable by the reconcile read alone:
// the read carries no image set, and its `updated_at` marker is a staleness signal, not causal
// proof — an unrelated write may have advanced the marker while this edit never applied, and an
// unchanged marker cannot prove an outstanding ambiguous submit will never apply. When the actual
// outcome or the listing's image set stays unverified, it stays `unknown`: stop and reconcile
// through independently verified state rather than treating the write attempt as a read probe.
export const listingEditStatusSchema = z.enum(['edited', 'unknown']);
export type ListingEditStatus = z.infer<typeof listingEditStatusSchema>;

export const listingEditSuccessSchema = z.object({
  ok: z.literal(true),
  backend: backendNameSchema,
  status: listingEditStatusSchema,
  // The updated seller record, proven only when `status` is `edited`.
  listing: editedListingSchema.nullable(),
  // Only on an unconfirmed submit: the required next step. A confirmed edit has nothing left to
  // reconcile, so it must not carry the directive.
  reconciliation: z.literal('reconcile_before_retry').optional()
}).strict().superRefine((result, ctx) => {
  if (result.status === 'edited') {
    if (result.listing === null) {
      ctx.addIssue({ code: 'custom', message: 'an edited result must carry the updated listing record', path: ['listing'] });
    }
    if (result.reconciliation !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'a confirmed edit has nothing to reconcile before retry', path: ['reconciliation'] });
    }
  }
  if (result.status === 'unknown') {
    if (result.listing !== null) {
      ctx.addIssue({ code: 'custom', message: 'an unknown result cannot name a listing state it did not confirm', path: ['listing'] });
    }
    if (result.reconciliation !== 'reconcile_before_retry') {
      ctx.addIssue({ code: 'custom', message: 'an unknown result must tell the caller to reconcile before any retry', path: ['reconciliation'] });
    }
  }
});

// Approved marketplace listing mark-sold. The input is `{ idempotency_token, listing_id }`:
// the grant authorizes `subjectDigest({ idempotency_token, listing_id })`, binding the exact
// listing and token the caller intends to mark sold. Risk class `send` — it needs a single-use
// approval grant and never self-issues one.
export const markListingSoldInputSchema = z.object({
  idempotency_token: idempotencyTokenSchema,
  listing_id: listingIdSchema
}).strict();

export type MarkListingSoldInput = z.infer<typeof markListingSoldInputSchema>;

// Mark-sold outcome vocabulary. `marked_sold` is a provider-confirmed status transition carrying a
// canonical listing id; `unknown` means the submit was dispatched but its outcome was never confirmed,
// so the caller reconciles against own-listing state before any retry and never blind-resubmits.
export const markListingSoldStatusSchema = z.enum(['marked_sold', 'unknown']);
export type MarkListingSoldStatus = z.infer<typeof markListingSoldStatusSchema>;

// The success contract shared by the two approved writes that target one listing by id
// (#344, #345), stated once: `ok`, the configured backend, the outcome status, the canonical
// listing id proven only when the result is confirmed, the echoed idempotency token, and the
// reconcile-before-retry directive that only an unknown submit may carry. The cross-field
// invariant is one rule per outcome: a confirmed result must carry the canonical identity and
// nothing to reconcile, and an unknown result must name no identity — only the directive. Only
// the confirmed outcome's vocabulary and its drift-message wording differ per action; the
// publish contract (#223) additionally proves a canonical URL, so its schema stays explicit.
function listingTargetWriteSuccessSchema<const Confirmed extends 'marked_sold' | 'removed'>(options: {
  readonly confirmedStatus: Confirmed;
  /** The action's own wording for the confirmed outcome, as the schema's drift message states it. */
  readonly confirmedNoun: string;
}) {
  return z.object({
    ok: z.literal(true),
    backend: backendNameSchema,
    status: z.enum([options.confirmedStatus, 'unknown'] as const),
    listing_id: z.string().min(1).max(MAX_LISTING_ID_LENGTH).nullable(),
    idempotency_token: idempotencyTokenSchema,
    reconciliation: z.literal('reconcile_before_retry').optional()
  }).strict().superRefine((result, ctx) => {
    if (result.status === options.confirmedStatus) {
      if (result.listing_id === null) {
        ctx.addIssue({ code: 'custom', message: `a ${options.confirmedStatus} result must carry a canonical provider listing id`, path: ['listing_id'] });
      }
      if (result.reconciliation !== undefined) {
        ctx.addIssue({ code: 'custom', message: `a confirmed ${options.confirmedNoun} has nothing to reconcile before retry`, path: ['reconciliation'] });
      }
    }
    if (result.status === 'unknown') {
      if (result.listing_id !== null) {
        ctx.addIssue({ code: 'custom', message: 'an unknown result cannot name a listing identity it did not confirm', path: ['listing_id'] });
      }
      if (result.reconciliation !== 'reconcile_before_retry') {
        ctx.addIssue({ code: 'custom', message: 'an unknown result must tell the caller to reconcile before any retry', path: ['reconciliation'] });
      }
    }
  });
}

export const markListingSoldSuccessSchema = listingTargetWriteSuccessSchema({ confirmedStatus: 'marked_sold', confirmedNoun: 'mark-sold' });

export const listingEditOutputSchema = z.union([listingEditSuccessSchema, runtimeFailureSchema]);
export const markListingSoldOutputSchema = z.union([markListingSoldSuccessSchema, runtimeFailureSchema]);

// Approved marketplace listing remove. The input is `{ idempotency_token, listing_id }`:
// the grant authorizes `subjectDigest({ idempotency_token, listing_id })`, binding the exact
// listing and token the caller intends to remove. Removal is a permanent deletion distinct from
// the mark-sold transition, so it carries its own action and digest and never reuses the
// mark-sold or publish authorization. Risk class `send` — it needs a single-use approval grant
// and never self-issues one.
export const removeListingInputSchema = z.object({
  idempotency_token: idempotencyTokenSchema,
  listing_id: listingIdSchema
}).strict();

export type RemoveListingInput = z.infer<typeof removeListingInputSchema>;

// Remove outcome vocabulary. `removed` is a provider-confirmed permanent deletion carrying a
// canonical listing id; `unknown` means the submit was dispatched but its outcome was never
// confirmed, so the caller reconciles against own-listing state before any retry and never
// blind-resubmits.
export const removeListingStatusSchema = z.enum(['removed', 'unknown']);
export type RemoveListingStatus = z.infer<typeof removeListingStatusSchema>;

export const removeListingSuccessSchema = listingTargetWriteSuccessSchema({ confirmedStatus: 'removed', confirmedNoun: 'removal' });

export const removeListingOutputSchema = z.union([removeListingSuccessSchema, runtimeFailureSchema]);

export type RuntimeFailure = z.infer<typeof runtimeFailureSchema>;
export type ProviderErrorCode = typeof PROVIDER_ERROR_CODES[number];
export type ProviderErrorMetadata = z.infer<typeof providerErrorMetadataSchema>;
