# Marketplace saved-listing discovery — access research and missing observations (#279)

Issue: [misospace/musebridge#279](https://github.com/misospace/musebridge/issues/279). Parent: #38. Saved listings are buyer bookmarks — listings the signed-in account chose to keep — not listings the account owns, so this is separate from the seller-management umbrella #220.

## 1. What shipped

`marketplace_saved_listings` is a `(facebook, default, marketplace)`-scoped, read-class tool. Input `{ limit?, cursor? }` returns one bounded page `{ ok, backend, listings, unavailable_ids, next_cursor, coverage }`. The page window counts saved entries, so a bookmark is never consumed-and-lost between the saved set and the output:

- `listings` are the canonical `Listing` records — same ids, URLs, and field contract as search and fetch. No second listing shape.
- `unavailable_ids` names the saved entries the page examined whose record could not be read, for example a bookmark whose listing was since removed. This is what lets a caller tell "not saved" from "saved but unavailable"; a live backend must report the ids its own saved cards carried and must never synthesize one.
- `coverage` is `bounded`, `complete`, or `unknown`. `complete` means the provider set behind the page was proven exhausted and is the only coverage that may accompany a final empty remainder. `bounded` means more items (or more unknown) sit behind the window. `unknown` means the backend cannot tell.
- `next_cursor` is an opaque, canonical continuation token: a base64url window offset whose grammar proves canonical form, not issuance — a caller can build a well-formed token for any offset, which is harmless for offset-based reads. It appears only when the backend can offer a continuation that is safe to follow. A complete page never carries one.
- An empty page is a verified-empty result only when `coverage` is `complete`. A cursor that lands at or past the end of a set that shrank mid-pagination yields an empty window with `unknown` coverage, never a false exhaustion claim.

The capability is an optional `listSavedListings` method on `MarketplaceBackend`, and the tool declares `requires: { marketplaceMethods: ['listSavedListings'] }`, so a backend without a validated saved-listings read path keeps the tool unregistered instead of advertising a route it cannot serve. The fixture backend implements it with a synthetic saved set it holds in full by construction — that is the reference implementation and the source of the coverage proofs. The Facebook backend does not implement it, so a `MARKETPLACE_BACKEND=facebook` deployment today does not advertise the tool at all.

## 2. Scope boundaries (what this tool never does)

- No saving or unsaving. Save-state mutation is outside this tool and outside this issue.
- No persistent watch state. Musebridge stores nothing between calls; the cursor is the only pagination state, and it is caller-held.
- No automated item opens and no navigation to a caller-supplied URL. The tool takes no URL parameter at all.
- No general Facebook saved-post expansion (saved posts, Reels, groups). Marketplace saved listings only.
- No login automation, no challenge solving, no routing around blocks. Auth, rate, and challenge states keep the existing typed session errors and fail closed.

## 3. Access paths evaluated

| Path | Status | Evidence |
| --- | --- | --- |
| Official Graph API for Marketplace saved listings | None exists | Meta's Graph API documents no Marketplace item surface for consumer bookmarks; nothing in this repository references one. |
| Sanitized fixture or captured response of a saved-listings page | None exists | `services/marketplace/tests/fixtures/facebook-marketplace/` holds search, item, login, checkpoint, captcha, and empty-layout pages only. No saved page has ever been captured. |
| Muse CLI reference | Suggestive, not proof | Muse archive snapshot `cacbf2a3d6cc51adfbd043ee30c1f062111ab8db`, `connectors/facebook_cli/references/marketplace-buying.md`: saved-listing retrieval accepts a limit and a continuation and returns listing identity plus details. This shows the capability existed behind Muse's authenticated browser flow; it is not evidence of a supported standalone API, and the referenced routes/selectors were not reviewed and are not adopted here. |
| Existing browser machinery (search path) | Available but not sufficient | `FacebookMarketplaceBackend` proves a serialized-profile read flow over `/marketplace/{slug}/search/` and `/marketplace/item/{id}` with fail-closed session handling. It contains no saved-listings route, no saved-card extraction, and no continuation signal, and the saved surface's exact route, layout, and paging behavior have never been observed by this project. |

## 4. Exact missing observations

Nothing about the live saved-listings read path is validated. Before any Facebook implementation may ship, these must each be observed and recorded as sanitized fixtures:

1. The route. Which authenticated path (per-market, account-level, or neither) renders the saved-listings list, and what a request for it returns for an anonymous or challenge-gated session.
2. The listing-card contract. Which accessibility-contract signals identify a saved-listing row, where the item id/href, title, price marker, and location render, and how a saved card differs from a search card (including saved-only affordances such as notification badges and the unsave control, which must never be activated).
3. State and attribution. How a saved listing that is sold, removed, or expired renders, and what account attribution the page carries (the tool reads only the signed-in account's own bookmarks; it never accepts or infers another account).
4. The continuation signal. Whether the list paginates, what the provider's own next-page affordance is (cursor, `page_info`, sentinel end-of-list state), and whether ordering is stable across pages. Absent an observed signal, `coverage` is `bounded` or `unknown` permanently for the Facebook backend — the same rule the consumer menu listing follows (#79), where no pagination signal exists and `complete` is therefore never claimed.
5. Empty versus hidden. What a genuinely empty saved list renders, so an empty result can be a verified empty rather than an assumption.

## 5. Operator-controlled read-only proof (gate for a live implementation)

A live Facebook saved-listings backend may be wired only after an operator — not an automated crawl — performs a read-only proof session and the repository gains sanitized fixtures from it:

1. From the operator's own already-authenticated browser session, open the saved-listings view manually and record the exact route that renders it.
2. Capture the rendered saved-listings page (populated, empty, and with at least one sold/removed item if any exist) and sanitize it into `services/marketplace/tests/fixtures/facebook-marketplace/` with synthetic identifiers, ids, and prices.
3. Record the DOM contract facts from section 4 as a field-semantics addendum to this document, dated, like the #79 and #189 records.
4. Only then implement `listSavedListings` on `FacebookMarketplaceBackend` behind the existing serialized browser session, probe, circuit breaker, and abort/deadline machinery — no second auth system — with the typed fail-closed behavior the search path already has.

## 6. What must not be invented

No route guesses, no DOM selectors copied from another Marketplace surface and "adjusted," no synthesized item ids, no assumed cursor format, and no pagination claim the provider did not prove. An unrecognized saved page is a typed `UPSTREAM_ERROR`, never an empty success. Until section 5 completes, the correct production behavior is what ships today: the tool is registered for backends that hold a validated saved-listings source (the fixture reference) and withheld everywhere else.

## 7. Cross-links

- `services/marketplace/AGENTS.md` — service invariants (tool registry, `requires` gate, fixture-is-default).
- `docs/provider-architecture.md` — new-capability recipe and provider layout.
- `services/marketplace/docs/issue-80-search-validation.md` — precedent for a controlled live-validation record with a completion gate.
- `docs/messenger-consumer-inbox-research.md` and `docs/messenger-personal-search-design.md` — precedent for "no pagination signal observed, so `complete` is never claimed."
- Issue #38 (parent), #220 (seller management — explicitly not this).
