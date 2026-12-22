import {
  fetchInputSchema,
  threadsListInputSchema,
  threadReadInputSchema,
  threadSendInputSchema,
  threadBackfillInputSchema,
  consumerThreadsListInputSchema,
  consumerThreadsSearchInputSchema,
  shoppingFetchInputSchema,
  shoppingSearchInputSchema,
  eventsFetchInputSchema,
  eventsSearchInputSchema,
  threadsMentionsListInputSchema,
  threadsPostsListInputSchema,
  threadsRepliesListInputSchema,
  providerErrorMetadataSchema,
  providerErrorSchema,
  savedListingsInputSchema,
  decodeSavedListingsCursor,
  encodeSavedListingsCursor,
  ownListingsInputSchema,
  ownListingSchema,
  decodeOwnListingsCursor,
  encodeOwnListingsCursor,
  listingPublishInputSchema,
  listingEditInputSchema,
  markListingSoldInputSchema,
  removeListingInputSchema,
  searchInputSchema,
  MAX_LISTING_DESCRIPTION_LENGTH,
  MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH,
  sellerInfoInputSchema,
  type MarketplaceSearchFilterField,
  type Seller,
  type SellerReputation,
  type ConsumerSearchCoverage,
  type ConsumerThread,
  type ConsumerThreadMatch,
  type ConsumerMenuCoverage,
  type ConversationBackfillCoverage,
  type Listing,
  type MarketplaceSearchCoverage,
  type ConversationMessage,
  type ConversationThread,
  type ConversationThreadMessages,
  type ConversationDraft,
  type EventAvailability,
  type EventsSearchCoverage,
  type EditedListing,
  type ListingCondition,
  type OwnListing,
  type OwnListingsAccount,
  type OwnListingsCoverage,
  type OwnListingStatus,
  type ProductOffer,
  type ProviderErrorCode,
  type ProviderErrorMetadata,
  type SavedListingsCoverage,
  type ThreadSendInput,
  type ThreadsPost,
  type ThreadsProfile,
  type ThreadsReply
} from './domain.js';
import { subjectDigest } from './authorization.js';
import { FIXTURE_CONVERSATIONS, FIXTURE_LISTINGS, FIXTURE_OWN_LISTINGS, FIXTURE_OWN_LISTINGS_ACCOUNT, FIXTURE_SAVED_LISTINGS, FIXTURE_SELLER_REPUTATION_OBSERVATIONS } from './fixtures.js';
import { listingMatchesSearchFilters, sortListingsForSearchOrder } from './marketplace-search-filters.js';
import { searchConsumerThreads } from './consumer-thread-search.js';

// Saved-listing discovery (#279): one bounded page of the caller's own saved bookmarks. The
// coverage vocabulary lives in `savedListingsCoverageSchema`; `next_cursor` may be non-null only
// when a safe provider continuation actually exists, and only `complete` claims exhaustion.
// A page window covers saved entries; entries that resolve go in `listings`, and entries whose
// record cannot be read go in `unavailable_ids` — the window never silently swallows a bookmark.
// `listings.length + unavailable_ids.length` never exceeds the requested limit; dispatch rejects
// a backend page that breaks the bound rather than slicing it.
export interface SavedListingsPage {
  listings: Listing[];
  unavailable_ids: string[];
  next_cursor: string | null;
  coverage: SavedListingsCoverage;
}

// Own-listings read (#222): one bounded page of the operator's OWN listings (seller-management
// surface), each carrying a seller-facing status including drafts. The page echoes the owning
// account, the observed set size, a safe continuation only when one exists, and truthful coverage —
// only `complete` claims the filtered set was exhausted. The dispatch layer digests the returned
// window; the backend never supplies the digest.
export interface OwnListingsPage {
  account: OwnListingsAccount;
  listings: OwnListing[];
  observed_count: number;
  next_cursor: string | null;
  coverage: OwnListingsCoverage;
}

// The publish outcome a marketplace backend reports for one approved create (#223). `published` is a
// provider-confirmed create carrying a canonical listing id (and a canonical URL when the provider
// proves one); `unknown` means the submit was dispatched but its outcome was never confirmed. A
// failure that happened strictly BEFORE submit is never reported here — the backend throws a typed
// ProviderError without `submit_triggered`, so dispatch surfaces it as a not-submitted failure. An
// interruption AFTER submit throws TIMEOUT or a `submit_triggered` ProviderError, which dispatch maps
// to `unknown` without resubmitting. The backend never returns `published` for an unconfirmed submit.
export type ListingPublishReceipt =
  | { readonly status: 'published'; readonly listing_id: string; readonly url: string | null }
  | { readonly status: 'unknown' };

// The outcome a marketplace backend reports for one approved edit (#343). `edited` is a
// provider-confirmed edit carrying the updated seller record; `unknown` means the submit was
// dispatched but its outcome was never confirmed. A failure that happened strictly BEFORE submit
// is never reported here — the backend throws a typed ProviderError without `submit_triggered`, so
// dispatch surfaces it as a not-submitted failure — and an interruption AFTER submit throws
// TIMEOUT or a `submit_triggered` ProviderError, which dispatch maps to `unknown` without
// resubmitting. A listing that is not in the operator's own set is null (the tool's NOT_FOUND),
// never a fabricated edit. The backend never returns `edited` for an unconfirmed submit.
export type ListingEditReceipt =
  | { readonly status: 'edited'; readonly listing: EditedListing }
  | { readonly status: 'unknown' };

// The mark-sold outcome a marketplace backend reports for one approved status transition.
// `marked_sold` is a provider-confirmed transition carrying the canonical id of the listing the
// grant authorized; `unknown` means the submit was dispatched but its outcome was never
// confirmed. A failure that happened strictly BEFORE submit is never reported here — the backend
// throws a typed ProviderError without `submit_triggered`, so dispatch surfaces it as a
// not-submitted failure. An interruption AFTER submit throws TIMEOUT or a `submit_triggered`
// ProviderError, which dispatch maps to `unknown` without resubmitting. The backend never returns
// `marked_sold` for an unconfirmed submit.
export type ListingMarkSoldReceipt =
  | { readonly status: 'marked_sold'; readonly listing_id: string }
  | { readonly status: 'unknown' };

// The remove outcome a marketplace backend reports for one approved permanent deletion.
// `removed` is a provider-confirmed deletion carrying the canonical id of the listing the grant
// authorized; `unknown` means the submit was dispatched but its outcome was never confirmed. A
// failure that happened strictly BEFORE submit is never reported here — the backend throws a typed
// ProviderError without `submit_triggered`, so dispatch surfaces it as a not-submitted failure. An
// interruption AFTER submit throws TIMEOUT or a `submit_triggered` ProviderError, which dispatch
// maps to `unknown` without resubmitting. The backend never returns `removed` for an unconfirmed
// submit. Removal is permanent and distinct from the mark-sold transition: it deletes the listing
// rather than changing its status, and it carries its own authorization.
export type ListingRemoveReceipt =
  | { readonly status: 'removed'; readonly listing_id: string }
  | { readonly status: 'unknown' };

// One sanitized seller-page reading (#278): the reputation attributes, the seller identity the
// block was attributed to, and the listing it was read from. The reference lookup ties an
// observation to the listing's own current seller and refuses contradiction rather than serving it.
export interface SellerReputationObservation {
  readonly listing_id: string;
  readonly seller: Seller;
  readonly rating: number | null;
  readonly rating_count: number | null;
  readonly feedback: ReadonlyArray<{ readonly label: string; readonly count: number | null }>;
}

// Listing coverage (#277). A search page carries the truthful observed-window scope, the observed
// card count, a truncation flag, and a provider-exhaustion claim. `completeness` is `unknown` for a
// non-empty window because a single rendered page never proves the provider has no more results;
// only a recognized no-results page may claim `provider_confirmed`. The full semantics and the
// `truncated` rule live in `marketplaceSearchCoverageSchema` in `domain.ts`.
export interface MarketplaceSearchPage {
  listings: Listing[];
  coverage: MarketplaceSearchCoverage;
}

export interface MarketplaceBackend {
  readonly name: string;
  // Which search-filter dimensions this backend's observation path can prove (#280). Dispatch
  // enforces only declared dimensions over the returned window and reports the rest as unapplied;
  // an undeclared dimension never silently drops the backend's own listings.
  readonly searchFilterSupport?: readonly MarketplaceSearchFilterField[];
  // A backend returns the coverage-carrying page, or, if it predates the #277 page contract, a bare
  // listing array. A bare array reports no coverage: the tool omits `coverage` rather than
  // fabricating a scope, count, or exhaustion claim the host backend cannot substantiate.
  search(input: ReturnType<typeof searchInputSchema.parse>, signal: AbortSignal): Promise<MarketplaceSearchPage | Listing[]> | MarketplaceSearchPage | Listing[];
  fetch(input: ReturnType<typeof fetchInputSchema.parse>, signal: AbortSignal): Promise<Listing | null> | Listing | null;
  // Saved-listing read path. Optional on purpose: a backend without a validated saved-listings
  // source keeps the tool unregistered (the `requires` gate reads it off the tool entry) instead
  // of advertising a route it cannot serve. Read-only — saving and unsaving are out of scope.
  listSavedListings?(input: ReturnType<typeof savedListingsInputSchema.parse>, signal: AbortSignal): Promise<SavedListingsPage> | SavedListingsPage;
  // Seller-reputation read path (#278). Optional on purpose: a backend without validated
  // seller-page observations keeps the tool unregistered instead of advertising an unbacked
  // lookup. A returned record names the requested listing and attributes every field to that
  // listing's own seller; an unresolvable input (absent listing, no attributable seller, nothing
  // observed) is null — never a fabricated zero — and a contradiction inside the observation is a
  // typed ProviderError. Read-only and data-minimized: the result carries no profile identifier.
  getSellerReputation?(input: ReturnType<typeof sellerInfoInputSchema.parse>, signal: AbortSignal): Promise<SellerReputation | null> | SellerReputation | null;
  // Own-listings read path (#222). Optional on purpose: the live Facebook seller surface is
  // unvalidated (docs/seller-listing-contract-research.md gates 1-3 pending), so a backend without
  // a validated own-listings source keeps the tool unregistered rather than advertising a route it
  // cannot serve. This read performs no write; the approved publish, mark-sold transition, edit,
  // and removal are the separate `publishListing` (#223), `markListingSold` (#344), `editListing`
  // (#343), and `removeListing` (#345) methods.
  listOwnListings?(input: ReturnType<typeof ownListingsInputSchema.parse>, signal: AbortSignal): Promise<OwnListingsPage> | OwnListingsPage;
  // Approved listing publish (#223) — the surface's create write, beside the mark-sold status
  // transition, the approved edit, and the approved listing remove below. Optional on purpose: a
  // backend without a validated provider create path keeps the tool unregistered rather than
  // advertising a write route it cannot serve. The input is the exact digest-bound prepared payload
  // the single-use grant authorized
  // (`{ idempotency_token, listing }`); the backend publishes it whole and adds or resolves no field
  // after authorization. It returns a `ListingPublishReceipt`: `published` with a canonical id/URL
  // only for a provider-confirmed create, `unknown` when the submit went out but its outcome was
  // unconfirmed. A pre-submit failure throws a typed ProviderError WITHOUT `submit_triggered`
  // (dispatch reports not-submitted); an interruption AFTER submit throws TIMEOUT or a `submit_triggered`
  // ProviderError (dispatch maps to `unknown` and never resubmits). The backend never guesses a result,
  // never solves a challenge/checkpoint/2FA (those throw a session/challenge code for the human flow),
  // and the live Facebook create path is unvalidated (docs/seller-listing-contract-research.md) — so the
  // fixture backend is the reference implementation and no live route, selector, or field may be invented.
  // A backend that implements this method takes on the retry-safety boundary the `unknown` result
  // advertises: the `idempotency_token` must dedupe against provider state that survives a service
  // restart or a second replica, bound to the EXACT payload the grant authorized — a replay of the token
  // with the same payload reconciles to the original create, a replay with a different payload is a
  // typed pre-submit refusal, never a second create and never another payload's receipt. Single-use
  // grant consumption only stops replay of the spent grant; a retry after an `unknown` submit is a
  // fresh approval, and this provider-side boundary is what keeps it from duplicating. A backend whose
  // idempotency state cannot cross a restart cannot establish that boundary and must not implement this
  // method. The shipped fixture models the boundary with a process-lifetime in-memory provider
  // state: it survives backend re-assembly inside one Node process and proves nothing about a real
  // restart or a second replica — acceptable because its creates are synthetic with no external side
  // effect to survive. For a live backend, demonstrating this idempotency across real process
  // boundaries is a mandatory gate (docs/seller-listing-contract-research.md gate 4) before any live
  // write is enabled.
  // Registration additionally requires `listOwnListings`, so publish is never advertised where
  // the documented reconcile-via-own-listings path has no read the caller can actually perform.
  publishListing?(input: ReturnType<typeof listingPublishInputSchema.parse>, signal: AbortSignal): Promise<ListingPublishReceipt> | ListingPublishReceipt;
  // Approved listing edit (#343) — the surface's update write, separate from the create above: it
  // changes the explicitly listed fields of ONE listing the operator already owns, authorized by a
  // single-use grant bound to the exact edit payload. The input is
  // `{ listing_id, operation: 'edit', expected, changes }`: `expected` is the current state — status
  // and `updated_at` from `marketplace_my_listings`, plus the old photo set whenever the photo set
  // changes (that read carries no images, so the caller declares its own current set and the backend
  // re-verifies it) — and `changes` names the fields to change; omitted fields keep their current
  // values, and a new photo set replaces the old set whole, never appends. The
  // backend MUST verify the listing is still in the operator's own set and its current state still
  // matches `expected` before applying anything: a listing that moved on is a typed pre-submit
  // refusal with nothing applied, and a listing not in the operator's own set is null (the tool's
  // NOT_FOUND), never a fabricated edit.
  // That precondition is also this write's declared duplicate boundary: the edit carries no
  // provider-side idempotency token, the grant binds the exact payload, and a repeat of that payload
  // meets a listing whose marker already moved, so it fails closed and applies nothing. Each change
  // sets an absolute value, so a repeat that did slip through would leave the same field values
  // anyway. Single-use grant consumption only closes a replay of the spent grant; a retry after an
  // `unknown` submit arrives as a fresh approval, and this precondition is what keeps that retry
  // from duplicating the edit. To claim that duplicate/stale protection a live backend MUST enforce
  // the precondition at the write boundary — an atomic conditional update or an equivalent proven
  // exclusion covering any outstanding submit — not merely read-then-write; a backend that cannot
  // enforce it there must not implement this method.
  // The reconcile read does NOT make an `unknown` photo edit provably recoverable. The read carries
  // no image set, and the listing's `updated_at` marker is a staleness signal, not causal proof: an
  // advanced marker may have been advanced by an unrelated write while this edit never applied, and
  // an unchanged marker cannot prove an outstanding ambiguous submit will never apply. The backend's
  // photo-set check proves only that a declared candidate differs from the stored set, not that
  // neither candidate matches it. When the actual outcome or the listing's image set stays
  // unverified, the edit stays `unknown`: stop, and reconcile through independently verified state
  // (manual reconciliation is acceptable where evidence is unavailable) rather than treating the
  // write attempt as a read probe or retrying blindly.
  // It returns a `ListingEditReceipt`: `edited` with the updated record only for a
  // provider-confirmed edit, `unknown` when the submit went out but its outcome was unconfirmed.
  // A pre-submit failure throws a typed ProviderError WITHOUT `submit_triggered` (dispatch
  // reports not-submitted); an interruption AFTER submit throws TIMEOUT or a `submit_triggered`
  // ProviderError (dispatch maps to `unknown` and never resubmits).
  // An edit never changes the listing's status — mark-sold and removal are separate actions. The
  // live Facebook edit path is unvalidated (docs/seller-listing-contract-research.md gates 2 and 5
  // pending), so the fixture backend is the reference implementation and no live route, selector,
  // or field may be invented. Registration additionally requires `listOwnListings`, so the edit is
  // never advertised where the own-listings read its expectation and reconciliation point at has
  // no read the caller can actually perform.
  editListing?(input: ReturnType<typeof listingEditInputSchema.parse>, signal: AbortSignal): Promise<ListingEditReceipt | null> | ListingEditReceipt | null;
  // Approved listing mark-sold. Optional on purpose: a backend without a validated provider
  // status-transition path keeps the tool unregistered rather than advertising a write route it
  // cannot serve. The input is `{ idempotency_token, listing_id }`; the grant authorizes
  // `subjectDigest({ idempotency_token, listing_id })`, so the single-use grant binds the exact
  // listing and token the caller intends to mark sold. It returns a `ListingMarkSoldReceipt`:
  // `marked_sold` with the canonical listing id the grant authorized for a provider-confirmed
  // transition, `unknown` when the submit went out but its outcome was unconfirmed. A pre-submit
  // failure throws a typed ProviderError WITHOUT `submit_triggered` (dispatch reports
  // not-submitted); an interruption AFTER submit throws TIMEOUT or a `submit_triggered` ProviderError
  // (dispatch maps to `unknown` and never resubmits). The backend never guesses a result and never
  // solves a challenge/checkpoint/2FA (those throw a session/challenge code for the human flow). The
  // live Facebook status-transition path is unvalidated
  // (docs/seller-listing-contract-research.md) — so the fixture backend is the
  // reference implementation and no live route, selector, or field may be invented. A backend that
  // implements this method takes on the retry-safety boundary the `unknown` result advertises: the
  // `idempotency_token` must dedupe against provider state that survives a service restart or a
  // second replica, bound to the EXACT payload the grant authorized — a replay of the token with the
  // same payload reconciles to the original transition, a replay with a different payload is a typed
  // pre-submit refusal, never a second transition and never another payload's receipt. Single-use
  // grant consumption only stops replay of the spent grant; a retry after an `unknown` submit is a
  // fresh approval, and this provider-side boundary is what keeps it from duplicating. A backend whose
  // idempotency state cannot cross a restart cannot establish that boundary and must not implement
  // this method. The shipped fixture models the boundary with a process-lifetime in-memory provider
  // state: it survives backend re-assembly inside one Node process and proves nothing about a real
  // restart or a second replica — acceptable because its transitions are synthetic with no external
  // side effect to survive. For a live backend, demonstrating this idempotency across real process
  // boundaries is a mandatory gate (docs/seller-listing-contract-research.md gate 4) before any live
  // write is enabled.
  // Registration additionally requires `listOwnListings`, so mark-sold is never advertised where
  // the documented reconcile-via-own-listings path has no read the caller can actually perform.
  markListingSold?(input: ReturnType<typeof markListingSoldInputSchema.parse>, signal: AbortSignal): Promise<ListingMarkSoldReceipt> | ListingMarkSoldReceipt;
  // Approved listing remove. Optional on purpose: a backend without a validated provider removal
  // path keeps the tool unregistered rather than advertising a write route it cannot serve. The
  // input is `{ idempotency_token, listing_id }`; the grant authorizes
  // `subjectDigest({ idempotency_token, listing_id })`, so the single-use grant binds the exact
  // listing and token the caller intends to remove. Removal is a permanent deletion distinct from
  // the mark-sold transition and carries its own action and digest, so a publish, mark-sold, or
  // edit approval never authorizes a remove. It returns a `ListingRemoveReceipt`: `removed` with
  // the canonical listing id the grant authorized for a provider-confirmed deletion, `unknown` when
  // the submit went out but its outcome was unconfirmed. A pre-submit failure throws a typed
  // ProviderError WITHOUT `submit_triggered` (dispatch reports not-submitted); an interruption
  // AFTER submit throws TIMEOUT or a `submit_triggered` ProviderError (dispatch maps to `unknown`
  // and never resubmits). The backend never guesses a result and never solves a
  // challenge/checkpoint/2FA (those throw a session/challenge code for the human flow). The live
  // Facebook removal path is unvalidated (docs/seller-listing-contract-research.md) — so the
  // fixture backend is the reference implementation and no live route, selector, or field may be
  // invented. A backend that implements this method takes on the retry-safety boundary the
  // `unknown` result advertises: the `idempotency_token` must dedupe against provider state that
  // survives a service restart or a second replica, bound to the EXACT payload the grant
  // authorized — a replay of the token with the same payload reconciles to the original removal, a
  // replay with a different payload is a typed pre-submit refusal, never a second removal and
  // never another payload's receipt. Single-use grant consumption only stops replay of the spent
  // grant; a retry after an `unknown` submit is a fresh approval, and this provider-side boundary
  // is what keeps it from duplicating. A backend whose idempotency state cannot cross a restart
  // cannot establish that boundary and must not implement this method. The shipped fixture models
  // the boundary with a process-lifetime in-memory provider state: it survives backend re-assembly
  // inside one Node process and proves nothing about a real restart or a second replica —
  // acceptable because its removals are synthetic with no external side effect to survive. For a
  // live backend, demonstrating this idempotency across real process boundaries is a mandatory
  // gate (docs/seller-listing-contract-research.md gate 4) before any live write is enabled.
  // Registration additionally requires `listOwnListings`, so remove is never advertised where the
  // documented reconcile-via-own-listings path has no read the caller can actually perform.
  removeListing?(input: ReturnType<typeof removeListingInputSchema.parse>, signal: AbortSignal): Promise<ListingRemoveReceipt> | ListingRemoveReceipt;
}

// The strong identifier decides identity: an id outranks a URL, a URL outranks a bare name, and a
// kind present on one side demands the same kind on the other. A display name present on both must
// agree, so a reputation block labeled for a different name is never read as the same seller.
function sameSellerIdentity(a: Seller, b: Seller): boolean {
  if (a.name !== undefined && b.name !== undefined && a.name !== b.name) return false;
  if (a.id !== undefined || b.id !== undefined) return a.id !== undefined && a.id === b.id;
  if (a.url !== undefined || b.url !== undefined) return a.url !== undefined && b.url !== undefined && canonicalHttpUrl(a.url) === canonicalHttpUrl(b.url);
  return a.name !== undefined && a.name === b.name;
}

function observationsAgree(a: SellerReputationObservation, b: SellerReputationObservation): boolean {
  return a.rating === b.rating
    && a.rating_count === b.rating_count
    && JSON.stringify(a.feedback) === JSON.stringify(b.feedback);
}

// Listing coverage (#151). A thread listing is a bounded recent window, so it carries an
// explicit `truncated` indicator: true when more threads are known or plausibly exist beyond
// the returned window, false only when the provider set behind this listing was exhausted.
export interface ConversationThreadListPage {
  threads: ConversationThread[];
  truncated: boolean;
}

export interface ConversationBackend {
  readonly name: string;
  // A backend may return the coverage-carrying page or, if it predates #151, a bare thread
  // array. A bare array reports no coverage: the tool then omits `truncated` rather than
  // fabricating a completeness claim the host backend cannot substantiate.
  listThreads(input: ReturnType<typeof threadsListInputSchema.parse>, signal: AbortSignal): Promise<ConversationThreadListPage | ConversationThread[]> | ConversationThreadListPage | ConversationThread[];
  readThread(input: ReturnType<typeof threadReadInputSchema.parse>, signal: AbortSignal): Promise<ConversationThreadMessages | null> | ConversationThreadMessages | null;
  /** Conversation-scoped draft context for a proposed send, or null when no such thread exists. Never sends and never records a message. */
  prepareDraft(input: ReturnType<typeof threadSendInputSchema.parse>, signal: AbortSignal): Promise<ConversationDraft | null> | ConversationDraft | null;
  sendThread(input: ReturnType<typeof threadSendInputSchema.parse>, signal: AbortSignal): Promise<void> | void;
  // Personal-inbox consumer discovery (#79), over the verified homepage header menu source. Both
  // methods are optional on the interface on purpose: a backend that does not implement them
  // keeps the consumer tools unregistered (the `requires` gate reads them off the tool entries)
  // instead of advertised and failing at dispatch. Coverage semantics live in `ConsumerMenuCoverage`.
  listConsumerThreads?(input: ReturnType<typeof consumerThreadsListInputSchema.parse>, signal: AbortSignal): Promise<ConsumerThreadListPage> | ConsumerThreadListPage;
  /** Search is the same single listing load filtered in memory — the query is never typed into the provider and the search layer adds no request. */
  searchConsumerThreads?(input: ReturnType<typeof consumerThreadsSearchInputSchema.parse>, signal: AbortSignal): Promise<ConsumerThreadSearchPage> | ConsumerThreadSearchPage;
}

// The verified menu observation, bounded and deduplicated. `coverage.complete` is `false` for the
// Facebook backend permanently — the menu exposes no pagination signal — and `true` for the
// fixture backend, which holds its whole synthetic list by construction.
export interface ConsumerThreadListPage {
  threads: ConsumerThread[];
  truncated: boolean;
  coverage: ConsumerMenuCoverage;
}

export interface ConsumerThreadSearchPage {
  matches: ConsumerThreadMatch[];
  truncated: boolean;
  coverage: ConsumerSearchCoverage;
}

// Cross-site shopping surface (#48). HTTP-API-backed, no browser session; `name` is the
// configured backend kind ('ebay'), while each offer carries its own `provider` value.
export interface ShoppingBackend {
  readonly name: string;
  search(input: ReturnType<typeof shoppingSearchInputSchema.parse>, signal: AbortSignal): Promise<ProductOffer[]> | ProductOffer[];
  fetch(input: ReturnType<typeof shoppingFetchInputSchema.parse>, signal: AbortSignal): Promise<ProductOffer | null> | ProductOffer | null;
}

// Events availability surface (#50). HTTP-API-backed and strictly read-only; `name` is the
// configured backend kind ('ticketmaster'), while each event carries its own `provider` value.
// `coverage` (#281) is present only when grounded in validated page metadata — the provider's
// own echoed `page` container, or the fixture's exhaustive in-memory set — never fabricated.
export interface EventsSearchPage {
  events: EventAvailability[];
  coverage?: EventsSearchCoverage;
}

export interface EventsBackend {
  readonly name: string;
  // A backend may return the coverage-carrying page or, if it predates the #281 page contract,
  // a bare event array. A bare array reports no coverage: the tool omits `coverage` rather than
  // fabricating a completeness claim the host backend cannot substantiate.
  search(input: ReturnType<typeof eventsSearchInputSchema.parse>, signal: AbortSignal): Promise<EventsSearchPage | EventAvailability[]> | EventsSearchPage | EventAvailability[];
  fetch(input: ReturnType<typeof eventsFetchInputSchema.parse>, signal: AbortSignal): Promise<EventAvailability | null> | EventAvailability | null;
}

// Cross-site Threads (Meta) social surface (#84). HTTP-API-backed, strictly read-only;
// `name` is the configured backend kind ('threads'), while each post/reply carries its
// own `provider: 'threads'` value. No DMs, no saved items, no keyword search, no
// external profile discovery, no browser session — fail closed on missing credentials
// (#46/#38).
export interface ThreadsPostPage {
  posts: ThreadsPost[];
  truncated: boolean;
}

export interface ThreadsReplyPage {
  replies: ThreadsReply[];
  truncated: boolean;
}

// Mentions (#189): public posts by other profiles that tagged the app-scoped operator,
// read over `GET /{threads-user-id}/mentions` (`threads_basic` + `threads_manage_mentions`).
// Items are Threads media objects, so the page carries `ThreadsPost`-shaped entries whose
// `threads_user_id` is the mentioning author.
export interface ThreadsMentionPage {
  mentions: ThreadsPost[];
  truncated: boolean;
}

export interface ThreadsBackend {
  readonly name: string;
  listOwnPosts(input: ReturnType<typeof threadsPostsListInputSchema.parse>, signal: AbortSignal): Promise<ThreadsPostPage> | ThreadsPostPage;
  listReplies(input: ReturnType<typeof threadsRepliesListInputSchema.parse>, signal: AbortSignal): Promise<ThreadsReplyPage | null> | ThreadsReplyPage | null;
  listMentions(input: ReturnType<typeof threadsMentionsListInputSchema.parse>, signal: AbortSignal): Promise<ThreadsMentionPage> | ThreadsMentionPage;
  // Own-account profile read (#283). Optional like the other per-capability gates: a backend
  // without a validated profile read simply does not advertise the tool. Never takes a
  // caller-selected id — the account is whichever one the backend is configured for.
  getOwnProfile?(signal: AbortSignal): Promise<ThreadsProfile | null> | ThreadsProfile | null;
}

// The experimental `mautrix-meta` Messenger transport (#195). Deliberately a *separate*
// interface from `ConversationBackend`, not an extension of it: the transport's whole
// point is that it carries no write capability, so a type that shares `ConversationBackend`
// would inherit `prepareDraft`/`sendThread` and invite someone to implement them. The
// tools for this surface declare their requirement against `MautrixMetaBackend` methods
// only, and no write-class tool declares one, so no write can ever be wired through this
// boundary without a new declaration the reviewer would see.
//
// The interface is the provider boundary Musebridge speaks: an isolated, separately
// deployed AGPL service (see `docs/mautrix-meta-transport-evaluation.md` §7 option 3),
// never in-process AGPL code. Musebridge persists nothing here — message rows are
// returned in memory, bounded, and never indexed to disk.
export interface ConversationBackfillPage {
  messages: ConversationMessage[];
  coverage: ConversationBackfillCoverage;
}

export interface MautrixMetaBackend {
  readonly name: string;
  // The bounded inbox-window listing, same coverage rule as the browser conversation
  // listing: `truncated` true means more threads are known or plausibly exist beyond the
  // returned window; false only when the provider set behind this listing was exhausted.
  listThreads(input: ReturnType<typeof threadsListInputSchema.parse>, signal: AbortSignal): Promise<ConversationThreadListPage> | ConversationThreadListPage;
  // The newest-end window of one thread. `coverage.window` is 'tail' with the same meaning
  // as the browser read (#146): the newest end is established by the rows' own timestamps,
  // never by ordering alone. Null means the thread does not exist; a read that cannot
  // establish its window fails closed with a typed ProviderError instead.
  readThread(input: ReturnType<typeof threadReadInputSchema.parse>, signal: AbortSignal): Promise<ConversationThreadMessages | null> | ConversationThreadMessages | null;
  // One older-message window behind the tail (#195 backfill). Truthful coverage is the
  // contract: `has_more_before` is the provider's own range signal, `truncated` is the
  // window truth for the caller, and a range the provider could not prove exhausted is
  // never reported complete. Null means the thread does not exist (the tool's NOT_FOUND);
  // an empty page with `has_more_before: false` means the thread exists and nothing older
  // than the bound was found — never a fabricated exhaustion for an absent thread.
  backfillThread(input: ReturnType<typeof threadBackfillInputSchema.parse>, signal: AbortSignal): Promise<ConversationBackfillPage | null> | ConversationBackfillPage | null;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly metadata: ProviderErrorMetadata;

  constructor(code: ProviderErrorCode, message: string, metadata: ProviderErrorMetadata = {}) {
    const parsedMetadata = providerErrorMetadataSchema.safeParse(metadata);
    const parsed = providerErrorSchema.safeParse({ ...metadata, code, message });
    if (!parsedMetadata.success || !parsed.success) throw new TypeError('Invalid ProviderError fields');
    super(parsed.data.message);
    this.name = 'ProviderError';
    this.code = parsed.data.code;
    this.metadata = parsedMetadata.data;
  }
}

export class SurfaceDisabledError extends Error {
  readonly code = 'SURFACE_DISABLED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'SurfaceDisabledError';
  }
}

// The delivery form that binds the grant's idempotency token into the delivered text, so a
// timed-out send can be reconciled against the thread (matched by the token substring).
export function renderDeliveredMessage(input: ThreadSendInput): string {
  return `${input.message} [${input.idempotency_token}]`;
}

// One create the fixture's synthetic provider persisted for an approved publish (#223): the digest of
// the exact payload the create was authorized for, plus the seller-side record the publish put into
// the own-listings state. Exported because the provider-state seam below is part of the constructor
// signature a host or test may type against.
export interface FixturePublishedListing {
  readonly payload_digest: string;
  readonly record: OwnListing;
  // The prepared content the create carried (#343): the edit contract's description/condition/
  // images seed from it, so an omitted edit field keeps the value the publish actually submitted.
  readonly content?: {
    readonly description: string;
    readonly condition?: ListingCondition;
    readonly images: readonly string[];
  };
}

// One edited seller record (#343): the updated own-listing record `marketplace_my_listings`
// serves, plus the content fields the edit contract owns, which the read's public schema does not
// carry. Stored in the backend's edit state keyed by listing id, so an edit outlives the backend
// instance it was applied through — within one process, exactly like the create store.
export interface FixtureEditedListing {
  readonly record: OwnListing;
  readonly description: string;
  readonly condition?: ListingCondition;
  readonly images: readonly string[];
}

// One mark-sold transition the fixture's synthetic provider persisted for an approved status
// change: the digest of the exact payload the transition was authorized for, plus the listing id
// the transition applied to. Exported because the provider-state seam below is part of the
// constructor signature a host or test may type against.
export interface FixtureMarkSoldListing {
  readonly payload_digest: string;
  readonly listing_id: string;
}

// One remove the fixture's synthetic provider persisted for an approved permanent deletion (#345):
// the digest of the exact payload the removal was authorized for, plus the listing id the removal
// deleted. Exported because the provider-state seam below is part of the constructor signature a
// host or test may type against.
export interface FixtureRemovedListing {
  readonly payload_digest: string;
  readonly listing_id: string;
}

// One status override the fixture's synthetic provider recorded for an approved mark-sold
// transition: the new status and the instant the transition happened. The instant is captured once
// at the transition, so repeated reads of unchanged state return the same window digest. Exported
// because the provider-state seam below is part of the constructor signature a host or test may type
// against.
export interface FixtureListingStatusOverride {
  readonly status: OwnListingStatus;
  readonly updated_at: string;
}

// One synthetic provider's whole own-listing state (#223, #343, #344, #345): the creates it persisted,
// the edits it applied, the approved transitions it applied, the status overrides those transitions
// wrote, and the approved permanent removals it applied. All live in one object, so a provider's
// state has one lifetime: a provider that isolates its creates isolates its edits, transitions,
// overrides, and removals with them, and an independently initialized provider can neither inherit
// another provider's edit, transition, or removal nor serve another provider's override or removal
// for a listing id that happens to collide. Exported because the state seam below is part of the
// constructor signature a host or test may type against.
export class FixtureProviderState {
  readonly publishedListings = new Map<string, FixturePublishedListing>();
  readonly editedListings = new Map<string, FixtureEditedListing>();
  readonly markSoldTokens = new Map<string, FixtureMarkSoldListing>();
  readonly listingStatusOverrides = new Map<string, FixtureListingStatusOverride>();
  readonly removeTokens = new Map<string, FixtureRemovedListing>();
  readonly removedListingIds = new Set<string>();
}

// The provider state every FixtureBackend that does not inject one shares, so provider state
// outlives the backend instance it was created through and a reassembled service reconciles a
// replayed token to the original create or transition instead of minting a duplicate. That holds
// within one Node process only: this ephemeral synthetic state dies with the process and is never
// shared with a second replica, so it simulates backend reconstruction, not the restart-durable
// provider state the interface contract requires of a live backend before any live write is enabled.
const DEFAULT_PROVIDER_STATE = new FixtureProviderState();

function toEditedListing(edited: FixtureEditedListing): EditedListing {
  return {
    ...edited.record,
    description: edited.description,
    ...(edited.condition !== undefined ? { condition: edited.condition } : {}),
    images: [...edited.images]
  };
}

// The declared old photo set binds content, not order: the same photos listed in another order are
// the same set, so an equivalent declaration never refuses an edit as stale state.
function samePhotoSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((photo, index) => photo === sortedB[index]);
}

export class FixtureBackend implements MarketplaceBackend, ConversationBackend {
  readonly name = 'fixture';
  // The synthetic catalog holds condition and posting time for its entries by construction, so the
  // fixture is the reference implementation for those dimensions. It models no delivery fact at all.
  readonly searchFilterSupport = ['conditions', 'max_age_days', 'sort'] as const;
  // Per-instance store of messages 'you' sent through sendThread; fixture data is never mutated.
  private readonly sentMessages = new Map<string, ConversationMessage[]>();
  // The fixture's edit clock, advanced past every marker it has already minted.
  private lastEditTimestampMs = 0;

  constructor(
    private readonly listings: readonly Listing[] = FIXTURE_LISTINGS,
    private readonly sellerReputations: readonly SellerReputationObservation[] = FIXTURE_SELLER_REPUTATION_OBSERVATIONS,
    // The synthetic provider's whole own-listing state (#223, #343, #344, #345): the creates it
    // persisted, the edits it applied, the approved transitions it applied, the status overrides
    // those transitions wrote, and the approved permanent removals it applied, in one object so
    // the provider's state cannot be split across stores of different lifetimes. It defaults to
    // the shared process-wide provider state, so the default wiring keeps token idempotency and
    // the reconcile read across a backend re-creation within one process; inject one to give a
    // provider its own state.
    private readonly providerState: FixtureProviderState = DEFAULT_PROVIDER_STATE
  ) {}

  search(input: ReturnType<typeof searchInputSchema.parse>, _signal: AbortSignal): MarketplaceSearchPage {
    const query = input.query.toLowerCase();
    const location = input.location.toLowerCase();

    // The observation is the text/location search itself; the caller's price bounds are applied
    // afterwards, like the browser path where a price filter drops already-valid cards. So
    // `observed_cards` counts every text/location match and `truncated` covers both price-bound
    // and limit drops — a set emptied by the price filter is a truncated window, never a
    // provider-confirmed no-results.
    const observed = this.listings.filter((listing) => {
      const matchesText = listing.title.toLowerCase().includes(query) || listing.description.toLowerCase().includes(query);
      const matchesLocation = listing.location.toLowerCase().includes(location);
      return matchesText && matchesLocation;
    });

    const matching = observed.filter((listing) => {
      const matchesMin = input.min_price === undefined || (listing.price !== null && listing.price >= input.min_price);
      const matchesMax = input.max_price === undefined || (listing.price !== null && listing.price <= input.max_price);
      return matchesMin && matchesMax;
    });

    // The fixture holds its whole synthetic set, so a requested filter is enforced before the limit
    // slice and the window holds the best-matching entries rather than whatever the catalog order
    // happened to surface first. Dispatch re-applies the same rule and owns the reported scope.
    const now = new Date();
    const requestedFilters = input.filters;
    const filtered = requestedFilters === undefined
      ? matching
      : matching.filter((listing) => listingMatchesSearchFilters(listing, requestedFilters, now));
    const ordered = input.filters?.sort === undefined
      ? filtered
      : sortListingsForSearchOrder(input.filters.sort, filtered);

    // `completeness` keeps the public rule: any non-empty window is `unknown` — holding the set in
    // full is not the provider signal the contract requires — and only a window that observed zero
    // cards, the fixture's recognized no-results equivalent, claims `provider_confirmed`.
    // Filtering above stays over the full stored text; a search listing is a contract preview
    // (#284), so each returned description is clipped to the preview bound and marked as such.
    const listings = ordered.slice(0, input.limit).map((listing) => ({
      ...listing,
      description: listing.description.slice(0, MAX_LISTING_PREVIEW_DESCRIPTION_LENGTH),
      description_coverage: 'preview' as const
    }));
    const truncated = observed.length > listings.length;
    return {
      listings,
      coverage: {
        scope: 'observed_window',
        observed_cards: observed.length,
        truncated,
        completeness: observed.length === 0 ? 'provider_confirmed' : 'unknown'
      }
    };
  }

  fetch(input: ReturnType<typeof fetchInputSchema.parse>, _signal: AbortSignal): Listing | null {
    const canonicalTarget = input.id === undefined ? canonicalHttpUrl(input.url!) : undefined;
    const found = this.listings.find((listing) => canonicalTarget === undefined
      ? listing.id === input.id
      : canonicalHttpUrl(listing.url) === canonicalTarget) ?? null;
    if (!found) return null;
    // The fixture holds its whole synthetic listing by construction, so a description under the
    // cap is complete detail, not a window — the same proof behind the fixture read coverage (#284).
    return {
      ...found,
      description: found.description.slice(0, MAX_LISTING_DESCRIPTION_LENGTH),
      description_coverage: found.description.length > MAX_LISTING_DESCRIPTION_LENGTH ? 'truncated' as const : 'observed_full' as const
    };
  }

  // The fixture holds its whole synthetic saved set by construction: deduplicated by listing id
  // (first occurrence wins), then windowed, so the cursor offset counts saved entries. A saved
  // entry with no catalog record is reported in `unavailable_ids`, never silently dropped — then
  // 'complete' stays truthful: every saved entry to the end of the held set was examined and the
  // unresolvable ones are named. A cursor landing at or past the end — only possible if the set
  // shrank between pages — returns an empty window with 'unknown' coverage: rows may have left
  // the set unobserved, so no exhaustion is claimed.
  listSavedListings(input: ReturnType<typeof savedListingsInputSchema.parse>, _signal: AbortSignal): SavedListingsPage {
    const savedEntries: string[] = [];
    const seen = new Set<string>();
    for (const savedId of FIXTURE_SAVED_LISTINGS) {
      if (seen.has(savedId)) continue;
      seen.add(savedId);
      savedEntries.push(savedId);
    }
    const offset = input.cursor === undefined ? 0 : decodeSavedListingsCursor(input.cursor);
    const window = savedEntries.slice(offset, offset + input.limit);
    const listings: Listing[] = [];
    const unavailable_ids: string[] = [];
    for (const savedId of window) {
      const listing = this.listings.find(({ id }) => id === savedId);
      if (listing) listings.push(listing);
      else unavailable_ids.push(savedId);
    }
    if (window.length === 0) {
      return { listings: [], unavailable_ids: [], next_cursor: null, coverage: offset === 0 ? 'complete' : 'unknown' };
    }
    const hasMore = offset + window.length < savedEntries.length;
    return {
      listings,
      unavailable_ids,
      next_cursor: hasMore ? encodeSavedListingsCursor(offset + window.length) : null,
      coverage: hasMore ? 'bounded' : 'complete'
    };
  }

  // The reference seller-reputation lookup (#278): resolve the listing locally, attribute the
  // stored observations to the listing's own current seller, and publish only facts an
  // observation carries. No listing, no attributable seller, and nothing observed are null
  // (NOT_FOUND); contradictions within the observations — a seller mismatch, ambiguous ratings,
  // an unverified zero, an out-of-scale rating — are typed upstream errors, never averaged,
  // defaulted, or served for another seller.
  getSellerReputation(input: ReturnType<typeof sellerInfoInputSchema.parse>, _signal: AbortSignal): SellerReputation | null {
    const listing = input.id !== undefined
      ? this.listings.find(({ id }) => id === input.id)
      : this.listings.find(({ url }) => canonicalHttpUrl(url) === canonicalHttpUrl(input.url!));
    if (!listing || listing.seller === null) return null;
    const observations = this.sellerReputations.filter((observation) => observation.listing_id === listing.id);
    if (observations.length === 0) return null;
    for (const observation of observations) {
      if (!sameSellerIdentity(listing.seller, observation.seller)) {
        throw new ProviderError('UPSTREAM_ERROR', 'The seller-reputation observation is attributed to a different seller than the listing.');
      }
    }
    const first = observations[0]!;
    for (const other of observations.slice(1)) {
      if (!observationsAgree(first, other)) {
        throw new ProviderError('UPSTREAM_ERROR', 'The seller-reputation observations for this listing contradict each other.');
      }
    }
    // A zero publishes only when the empty state itself was verified: a rating without a
    // positive count, or attributes beside a zero count, is an unverified zero.
    if (first.rating !== null && (first.rating_count === null || first.rating_count === 0)) {
      throw new ProviderError('UPSTREAM_ERROR', 'The seller rating has no verified positive rating count behind it.');
    }
    if (first.rating_count === 0 && first.feedback.length > 0) {
      throw new ProviderError('UPSTREAM_ERROR', 'Feedback attributes contradict the verified zero rating count.');
    }
    // The contract pins the scale to 0–5; an out-of-scale observation carries units this contract
    // never reinterprets, so it fails closed as drift.
    if (first.rating !== null && (first.rating < 0 || first.rating > 5)) {
      throw new ProviderError('UPSTREAM_ERROR', 'The seller rating falls outside the pinned 0 to 5 scale.');
    }
    return {
      listing_id: listing.id,
      seller_name: listing.seller.name ?? first.seller.name ?? null,
      rating: first.rating,
      rating_count: first.rating_count,
      feedback: first.feedback.map(({ label, count }) => ({ label, count }))
    };
  }

  // The reference own-listings read (#222): the fixture holds its whole synthetic own set — the seeded
  // seller records plus every create its publishListing made, in creation order — by construction, so
  // the filtered count and exhaustion are exact and a listing an approved publish created is
  // discoverable through this read, which is what the reconcile-before-retry contract promises. A
  // status filter narrows the held set before windowing; a cursor landing at or past the end (only
  // possible if the set shrank between pages) yields an empty window with 'unknown' coverage, never a
  // false completion. The window never exceeds the requested limit, and the dispatch layer computes the
  // digest. An applied edit (#343) replaces the record it names, status overrides from approved
  // mark-sold transitions are applied so the reconcile read reflects the transition, and listings
  // an approved remove deleted are absent so the reconcile read reflects the deletion; the
  // caller's next expectation check sees the new `updated_at`.
  listOwnListings(input: ReturnType<typeof ownListingsInputSchema.parse>, _signal: AbortSignal): OwnListingsPage {
    const held = this.heldOwnListings();
    const matching = input.status === undefined
      ? held
      : held.filter((listing) => listing.status === input.status);
    const offset = input.cursor === undefined ? 0 : decodeOwnListingsCursor(input.cursor);
    const window = matching.slice(offset, offset + input.limit);
    if (window.length === 0) {
      return { account: FIXTURE_OWN_LISTINGS_ACCOUNT, listings: [], observed_count: matching.length, next_cursor: null, coverage: offset === 0 ? 'complete' : 'unknown' };
    }
    const hasMore = offset + window.length < matching.length;
    return {
      account: FIXTURE_OWN_LISTINGS_ACCOUNT,
      listings: [...window],
      observed_count: matching.length,
      next_cursor: hasMore ? encodeOwnListingsCursor(offset + window.length) : null,
      coverage: hasMore ? 'bounded' : 'complete'
    };
  }

  // The reference approved publish (#223): a synthetic provider create keyed by the caller's
  // idempotency token AND bound to the exact authorized payload. A replay of the token carrying the
  // same payload — a fresh grant re-presenting the same prepared listing after an unknown submit —
  // reconciles to the original create rather than minting a duplicate; a replay of the token under a
  // DIFFERENT payload is refused as a typed pre-submit error, so a separately approved changed payload
  // can never return an unrelated prior receipt. Each create lands in the own-listings state this
  // backend serves, so the reconcile read can discover it. It holds the create set in full by
  // construction, so it confirms and returns a canonical id and URL; it contacts no provider and
  // navigates nothing. Pre-submit failures and post-submit unknown outcomes are exercised through
  // injected backends, exactly as messenger_send's timeout path is.
  publishListing(input: ReturnType<typeof listingPublishInputSchema.parse>, _signal: AbortSignal): ListingPublishReceipt {
    const payloadDigest = subjectDigest({ idempotency_token: input.idempotency_token, listing: input.listing });
    const existing = this.providerState.publishedListings.get(input.idempotency_token);
    if (existing) {
      if (existing.payload_digest !== payloadDigest) {
        throw new ProviderError('UPSTREAM_ERROR', 'The idempotency token is already bound to a different listing payload.');
      }
      // A replay confirms only a create this provider still holds: an approved remove deleted the
      // listing permanently, so a 'published' receipt would contradict that deletion.
      if (!this.heldOwnListings().some(({ id }) => id === existing.record.id)) {
        throw new ProviderError('UPSTREAM_ERROR', 'The recorded create does not name a listing this provider holds.');
      }
      return { status: 'published', listing_id: existing.record.id, url: existing.record.url };
    }
    const listing_id = `fixture-published-${String(this.providerState.publishedListings.size + 1).padStart(3, '0')}`;
    const url = `https://example.com/marketplace/listing/${listing_id}`;
    const record = ownListingSchema.parse({
      id: listing_id,
      status: 'active',
      title: input.listing.title,
      price: input.listing.price,
      currency: input.listing.currency,
      location: input.listing.location,
      url,
      posted_at: new Date().toISOString(),
      updated_at: null
    });
    this.providerState.publishedListings.set(input.idempotency_token, {
      payload_digest: payloadDigest,
      record,
      // The prepared content the edit contract seeds from (#343): an omitted edit field keeps the
      // value this publish actually submitted.
      content: {
        description: input.listing.description,
        ...(input.listing.condition !== undefined ? { condition: input.listing.condition } : {}),
        images: [...input.listing.images]
      }
    });
    return { status: 'published', listing_id, url };
  }

  // The reference approved edit (#343): a synthetic provider update over the operator's own
  // listing. It resolves the current record from the own-listings state (seeded records, created
  // publishes, and every edit this provider state holds), verifies the listing is still owned and
  // its current state still matches the approved expectation before applying anything — a mismatch
  // is a typed stale-state refusal and nothing is edited — then applies exactly the changed fields
  // (omitted fields keep their current values) and replaces the photo set with the new one, never
  // appending to it. A listing not in the operator's own set is null (the tool's NOT_FOUND), never
  // a fabricated edit. Each applied edit lands in the own-listings state `listOwnListings` serves
  // with an advanced `updated_at`, so the reconcile read discovers it and the next expectation
  // check sees the new state. The read carries no image set, and the reconcile read's marker is a
  // staleness signal, not causal proof: an unrelated write may have advanced it while this edit
  // never applied, so when the outcome or the image set stays unverified the edit stays `unknown`
  // until independently verified state reconciles it. It contacts no provider and navigates nothing.
  editListing(input: ReturnType<typeof listingEditInputSchema.parse>, _signal: AbortSignal): ListingEditReceipt | null {
    const current = this.currentOwnListing(input.listing_id);
    if (!current) return null;
    // Verify the approved expectation before applying anything: a listing whose state moved
    // (another edit, a status transition, a changed photo set) fails closed, never edited.
    if (current.record.status !== input.expected.status || current.record.updated_at !== input.expected.updated_at) {
      throw new ProviderError('UPSTREAM_ERROR', 'The listing state no longer matches the approved expectation, so nothing was edited.');
    }
    if (input.expected.images !== undefined && !samePhotoSet(current.images, input.expected.images)) {
      throw new ProviderError('UPSTREAM_ERROR', 'The listing photo set no longer matches the approved expectation, so nothing was edited.');
    }
    const { changes } = input;
    const record = ownListingSchema.parse({
      ...current.record,
      ...(changes.title !== undefined ? { title: changes.title } : {}),
      ...(changes.price !== undefined ? { price: changes.price } : {}),
      ...(changes.currency !== undefined ? { currency: changes.currency } : {}),
      ...(changes.location !== undefined ? { location: changes.location } : {}),
      updated_at: this.nextEditTimestamp(current.record.updated_at)
    });
    const edited: FixtureEditedListing = {
      record,
      description: changes.description !== undefined ? changes.description : current.description,
      ...(changes.condition !== undefined
        ? { condition: changes.condition }
        : current.condition !== undefined ? { condition: current.condition } : {}),
      images: changes.images !== undefined ? [...changes.images] : [...current.images]
    };
    this.providerState.editedListings.set(input.listing_id, edited);
    return { status: 'edited', listing: toEditedListing(edited) };
  }

  // The reference approved mark-sold: a synthetic provider status transition keyed by the caller's
  // idempotency token AND bound to the exact authorized payload. A replay of the token carrying the
  // same payload — a fresh grant re-presenting the same transition after an unknown submit —
  // reconciles to the original transition rather than minting a duplicate; a replay of the token under a
  // DIFFERENT payload is refused as a typed pre-submit error, so a separately approved changed payload
  // can never return an unrelated prior receipt. Each transition lands in the own-listings state this
  // backend serves through a status override, so the reconcile read can discover it. It holds the
  // transition set in full by construction, so it confirms and returns a canonical listing id; it
  // contacts no provider and navigates nothing. Pre-submit failures and post-submit unknown outcomes
  // are exercised through injected backends, exactly as publishListing's timeout path is.
  markListingSold(input: ReturnType<typeof markListingSoldInputSchema.parse>, _signal: AbortSignal): ListingMarkSoldReceipt {
    const payloadDigest = subjectDigest({ idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    const existing = this.providerState.markSoldTokens.get(input.idempotency_token);
    if (existing) {
      if (existing.payload_digest !== payloadDigest) {
        throw new ProviderError('UPSTREAM_ERROR', 'The idempotency token is already bound to a different mark-sold payload.');
      }
      // A replay confirms only a transition this provider holds for the requested listing: a receipt
      // for a listing this provider does not hold would claim a transition it never made.
      if (!this.heldOwnListings().some(({ id }) => id === existing.listing_id)) {
        throw new ProviderError('UPSTREAM_ERROR', 'The recorded transition does not name a listing this provider holds.');
      }
      return { status: 'marked_sold', listing_id: existing.listing_id };
    }
    const held = this.heldOwnListings();
    const listing = held.find(({ id }) => id === input.listing_id);
    if (!listing) {
      throw new ProviderError('UPSTREAM_ERROR', 'The listing does not exist in the own-listings state.');
    }
    if (listing.status !== 'active') {
      throw new ProviderError('UPSTREAM_ERROR', 'Only an active listing can be marked sold.');
    }
    this.providerState.markSoldTokens.set(input.idempotency_token, { payload_digest: payloadDigest, listing_id: input.listing_id });
    this.providerState.listingStatusOverrides.set(input.listing_id, { status: 'sold', updated_at: new Date().toISOString() });
    return { status: 'marked_sold', listing_id: input.listing_id };
  }

  // The fixture's monotonic edit clock: an applied edit's `updated_at` advances past the marker it
  // replaced, so two edits inside one millisecond still differ and a stale expectation stays stale.
  private nextEditTimestamp(previous: string | null): string {
    const previousMs = previous === null ? 0 : Date.parse(previous);
    const floor = Number.isNaN(previousMs) ? 0 : previousMs;
    const next = Math.max(Date.now(), this.lastEditTimestampMs + 1, floor + 1);
    this.lastEditTimestampMs = next;
    return new Date(next).toISOString();
  }

  // The reference approved remove (#345): a synthetic provider permanent deletion keyed by the
  // caller's idempotency token AND bound to the exact authorized payload. A replay of the token
  // carrying the same payload — a fresh grant re-presenting the same removal after an unknown
  // submit — reconciles to the original removal rather than deleting a second time; a replay of the
  // token under a DIFFERENT payload is refused as a typed pre-submit error, so a separately approved
  // changed payload can never return an unrelated prior receipt. Each removal deletes the listing
  // from the own-listings state this backend serves, so the reconcile read can discover the deletion
  // (the listing is simply absent). It holds the removal set in full by construction, so it confirms
  // and returns a canonical listing id; it contacts no provider and navigates nothing. Pre-submit
  // failures and post-submit unknown outcomes are exercised through injected backends, exactly as
  // markListingSold's timeout path is.
  removeListing(input: ReturnType<typeof removeListingInputSchema.parse>, _signal: AbortSignal): ListingRemoveReceipt {
    const payloadDigest = subjectDigest({ idempotency_token: input.idempotency_token, listing_id: input.listing_id });
    const existing = this.providerState.removeTokens.get(input.idempotency_token);
    if (existing) {
      if (existing.payload_digest !== payloadDigest) {
        throw new ProviderError('UPSTREAM_ERROR', 'The idempotency token is already bound to a different listing-remove payload.');
      }
      // A replay confirms only a removal this provider recorded: unlike a mark-sold transition the
      // listing is intentionally no longer held once removed, so the recorded token IS the evidence
      // the deletion happened. A provider that never recorded this token falls through to the fresh
      // path below and fails closed on a listing it does not hold.
      return { status: 'removed', listing_id: existing.listing_id };
    }
    const held = this.heldOwnListings();
    const listing = held.find(({ id }) => id === input.listing_id);
    if (!listing) {
      throw new ProviderError('UPSTREAM_ERROR', 'The listing does not exist in the own-listings state.');
    }
    this.providerState.removeTokens.set(input.idempotency_token, { payload_digest: payloadDigest, listing_id: input.listing_id });
    this.providerState.removedListingIds.add(input.listing_id);
    return { status: 'removed', listing_id: input.listing_id };
  }

  // One view of the held own-set with applied edits composed, mark-sold status overrides applied,
  // and approved removals dropped, shared by listOwnListings and the write methods so the views of
  // provider state cannot drift. An edit (#343) replaces the record it names; a status override
  // (#344) then sets status and `updated_at` when it differs from the composed record's; a removed
  // listing leaves the held set entirely — removal is a permanent deletion, not a status the
  // seller-facing vocabulary carries.
  private heldOwnListings(): OwnListing[] {
    return [...FIXTURE_OWN_LISTINGS, ...[...this.providerState.publishedListings.values()].map(({ record }) => record)]
      .filter(({ id }) => !this.providerState.removedListingIds.has(id))
      .map((listing) => {
        const edited = this.providerState.editedListings.get(listing.id);
        return this.withStatusOverride(edited !== undefined ? edited.record : listing);
      });
  }

  // Compose a mark-sold status override (#344) onto a record when it changes the status, so the
  // held-own view and the edit's expectation check read the same state and cannot drift.
  private withStatusOverride(listing: OwnListing): OwnListing {
    const override = this.providerState.listingStatusOverrides.get(listing.id);
    return override !== undefined && override.status !== listing.status
      ? { ...listing, status: override.status, updated_at: override.updated_at }
      : listing;
  }

  // The fixture's current own-listing record for one id. Membership is established first — a seeded
  // seller record (whose synthetic content starts empty: they never carried description, condition,
  // or images) or a create this provider state holds (whose content seeds from the prepared listing
  // the create carried), and neither when an approved removal deleted the listing — and only then
  // are an applied edit and any mark-sold status override composed on top, so the expectation check
  // sees exactly the state the reconcile read serves. An id outside this provider state's own set is
  // not the operator's (the edit's NOT_FOUND), even when the edit store holds an entry for it.
  private currentOwnListing(id: string): FixtureEditedListing | null {
    // A removed listing has left the held own set, so it stays outside membership even though the
    // underlying seeded or published record still exists.
    if (this.providerState.removedListingIds.has(id)) return null;
    const seeded = FIXTURE_OWN_LISTINGS.find((listing) => listing.id === id);
    const published = [...this.providerState.publishedListings.values()].find(({ record }) => record.id === id);
    if (seeded === undefined && published === undefined) return null;
    const edited = this.providerState.editedListings.get(id);
    if (edited !== undefined) return { ...edited, record: this.withStatusOverride(edited.record) };
    if (seeded !== undefined) return { record: this.withStatusOverride(seeded), description: '', images: [] };
    return {
      record: this.withStatusOverride(published!.record),
      description: published!.content?.description ?? '',
      ...(published!.content?.condition !== undefined ? { condition: published!.content.condition } : {}),
      images: published!.content ? [...published!.content.images] : []
    };
  }

  listThreads(input: ReturnType<typeof threadsListInputSchema.parse>, _signal: AbortSignal): ConversationThreadListPage {
    // The fixture holds every synthetic conversation, so truncation is exactly the rows the
    // caller's limit left out (#151).
    return {
      threads: FIXTURE_CONVERSATIONS.slice(0, input.limit).map(({ thread }) => thread),
      truncated: FIXTURE_CONVERSATIONS.length > input.limit
    };
  }

  readThread(input: ReturnType<typeof threadReadInputSchema.parse>, _signal: AbortSignal): ConversationThreadMessages | null {
    const conversation = FIXTURE_CONVERSATIONS.find(({ thread }) => thread.thread_id === input.thread_id);
    const sent = this.sentMessages.get(input.thread_id);
    if (!conversation && !sent) return null;
    const messages = [...(conversation?.messages ?? []), ...(sent ?? [])];
    // The fixture holds the whole synthetic conversation, so its newest end is complete by
    // construction: that completeness is the proof behind the tail window.
    return {
      thread_id: input.thread_id,
      messages,
      coverage: { window: 'tail', scanned_rows: messages.length, truncated: false }
    };
  }

  prepareDraft(input: ReturnType<typeof threadSendInputSchema.parse>, _signal: AbortSignal): ConversationDraft | null {
    const conversation = FIXTURE_CONVERSATIONS.find(({ thread }) => thread.thread_id === input.thread_id);
    // An unknown thread is an absent resource, not a provider failure: it returns null so the tool
    // reports NOT_FOUND exactly as messenger_thread_read does for the same thread id.
    if (!conversation) return null;
    // Search a reversed copy so drafting never mutates the shared fixture arrays, and never records
    // a message: a prepared draft is not a send.
    const lastCounterparty = [...conversation.messages].reverse().find(({ sender }) => sender === 'other');
    return {
      participant: lastCounterparty?.sender_name ?? conversation.thread.participants?.[0] ?? null
    };
  }

  sendThread(input: ReturnType<typeof threadSendInputSchema.parse>, _signal: AbortSignal): void {
    const messages = this.sentMessages.get(input.thread_id) ?? [];
    messages.push({ sender: 'you' as const, text: renderDeliveredMessage(input) });
    this.sentMessages.set(input.thread_id, messages);
  }

  // Personal-inbox consumer discovery (#79). The fixture holds its whole synthetic list by
  // construction, so its menu window is complete by construction — the same reasoning behind the
  // fixture read coverage — and its `truncated` is exactly the rows the caller's limit left out.
  // The search matches over the FULL synthetic list; the limit only caps each tool's return.
  private observedConsumerThreads(): ConsumerThread[] {
    return FIXTURE_CONVERSATIONS.map(({ thread }) => ({
      thread_id: thread.thread_id,
      route: 'plain' as const,
      ...(thread.participants ? { participants: thread.participants } : {}),
      ...(thread.preview ? { preview: thread.preview } : {})
    }));
  }

  listConsumerThreads(input: ReturnType<typeof consumerThreadsListInputSchema.parse>, _signal: AbortSignal): ConsumerThreadListPage {
    const observed = this.observedConsumerThreads();
    return {
      threads: observed.slice(0, input.limit),
      truncated: observed.length > input.limit,
      coverage: { threads_observed: observed.length, window: 'recent-load', complete: true }
    };
  }

  searchConsumerThreads(input: ReturnType<typeof consumerThreadsSearchInputSchema.parse>, _signal: AbortSignal): ConsumerThreadSearchPage {
    const observed = this.observedConsumerThreads();
    const outcome = searchConsumerThreads({ threads: observed, query: input.query });
    const matches = outcome.matches.slice(0, input.limit);
    return {
      matches,
      truncated: outcome.matches.length > matches.length,
      coverage: {
        threads_observed: observed.length,
        window: 'recent-load',
        complete: true,
        searchable_fields: outcome.searchableFields
      }
    };
  }
}

export function canonicalHttpUrl(value: string): string {
  const url = new URL(value);
  url.hash = '';
  return url.href;
}
