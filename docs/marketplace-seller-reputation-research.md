# Marketplace seller reputation lookup — access research and missing observations (#278)

Issue: [misospace/musebridge#278](https://github.com/misospace/musebridge/issues/278). Parent: #38; read-only complement #42 and #43. The gap: the listing seller schema carries only optional id/name/url and `marketplace_fetch` has no reputation/feedback capability, so a buyer cannot enrich a suspicious or promising listing without contacting its seller.

Status: **the gated fixture reference implementation ships; the live Facebook path stays blocked pending the operator-controlled proof in section 5.**

## 1. What shipped

`marketplace_seller_info` is a `(facebook, default, marketplace)`-scoped, read-class tool. Input is exactly one of `{ id }` or `{ url }` — the same bounded identifier grammar as `marketplace_fetch`; the URL is only resolved to its item identifier and is never fetched from the caller's origin. Output is `{ ok, backend, reputation }`, where `reputation` is `{ listing_id, seller_name, rating, rating_count, feedback }`.

Data minimization is the contract: the result carries no seller id, no seller URL, no contact field, no follower graph, and no inferred trust score. The only accepted input is a listing identity — arbitrary profile URLs and people-search-by-name are not inputs at all.

Field nullness is the unknown/verified-empty distinction. A `null` field was never structurally observed; `rating_count: 0` is a structurally observed empty state (a rendered "no ratings yet"), and `feedback` lists only attribute rows an observation carried. The rating scale is pinned to 0–5 stars by the schema so a published number always means the same unit; an observation whose scale cannot be proven to be this one stays `null`, never reinterpreted. A rating beside a missing or zero `rating_count` is an unverified zero and cannot pass the success schema.

The capability is an optional `getSellerReputation` method on `MarketplaceBackend`, and the tool declares `requires: { marketplaceMethods: ['getSellerReputation'] }`, so a backend without a validated seller-reputation read path keeps the tool unregistered instead of advertising a lookup it cannot serve. The fixture backend implements it over a synthetic sanitized observation set — one full observation (rating 4.8, 26 ratings, Positive 25 / Negative 1) and one verified-empty observation (null rating, verified zero count, no attributes) — and that reference implementation is the source of the identity and truthfulness proofs. Contradictions inside the observations are typed upstream errors, never averaged, defaulted, or served for another seller: a seller-attribution mismatch (an observation must belong to the listing's own current seller; ids outrank urls outrank bare names, and a display-name conflict fails), ambiguous ratings (disagreeing observations for one listing), an unverified zero (a rating or attributes beside a zero/missing count), or an out-of-scale rating. Dispatch passes a result through, rejects an id request answered for a different listing as `INTERNAL_ERROR`, and maps an unresolvable input to `NOT_FOUND`.

The Facebook backend does not implement the method, so a `MARKETPLACE_BACKEND=facebook` deployment does not advertise the tool at all. No checked-in sanitized observation of a Facebook seller-reputation page exists: `services/marketplace/tests/fixtures/facebook-marketplace/` holds search, item, login, checkpoint, captcha, and layout pages only — no seller-page or rating fixture has ever been captured. No selectors may be created from guesses, live accounts must never be probed, the existing login/challenge/deadline/origin gates apply unchanged, and no second browser or auth subsystem may be added.

## 2. Scope boundaries (what this tool never does)

- No contact harvesting, follower graph, profile-page scraping, or inferred trust score. Facts the observation carries, nothing derived.
- No seller search or people search by name. The only accepted input is a listing identity.
- No navigation to a caller-supplied origin. The URL input is resolved to an item id, and a live implementation rebuilds every route from the configured base.
- No invented rating scale, no defaulting an unobserved rating or count to zero, no averaging of contradictory observations.
- No save/unsave-style mutation of provider state and no messaging: reading reputation never contacts the seller.
- No login automation, no challenge solving, no routing around blocks. Auth, rate, and challenge states keep the existing typed session errors and fail closed.

## 3. Access paths evaluated

| Path | Status | Evidence |
| --- | --- | --- |
| Official Meta Graph API for consumer Marketplace seller reputation | None exists | Meta's Graph API documents no consumer Marketplace seller-rating surface; nothing in this repository references one. |
| Sanitized fixture or captured response of a seller-reputation page | None exists | `services/marketplace/tests/fixtures/facebook-marketplace/` holds search, item, login, checkpoint, captcha, and layout pages only. No seller-page or rating fixture has ever been captured. |
| Muse CLI reference | Suggestive, not proof | Muse archive snapshot `cacbf2a3d6cc51adfbd043ee30c1f062111ab8db`, `connectors/facebook_cli/references/marketplace-buying.md`: a distinct seller-info command accepts listing identifiers or a listing URL, and reputation comprises rating, number of ratings, and positive/negative feedback attributes. This shows the capability existed behind Muse's authenticated browser flow and proves the intended data shape; it is not evidence of a supported standalone API, the referenced routes/selectors were not reviewed and are not adopted here, and it is not a license to copy archive code. |
| Existing browser machinery (search path) | Available but not sufficient | `FacebookMarketplaceBackend` proves a serialized-profile read flow over `/marketplace/{slug}/search/` and `/marketplace/item/{id}` with fail-closed session handling. It contains no seller-reputation route, no rating extraction, and no scale observation; the seller page's exact route, layout, rating scale, and empty-state rendering have never been observed by this project. |

## 4. Exact missing observations

Nothing about the live seller-reputation read path is validated. Before any Facebook implementation may ship, each of these must be observed and recorded as sanitized fixtures:

1. Where reputation renders. Whether a rating block renders on the listing page itself, on a seller view associated with the listing, or both, and the route shape of each — including what an anonymous or challenge-gated request returns.
2. The seller identity attribution signal. How a page ties a rating block to the listing's own seller (id, name, or url), and how a renamed or ambiguous seller renders. The lookup's rule — ids outrank urls outrank bare names, and a display-name conflict fails closed — must be confirmed, not assumed.
3. The rating scale and units. The maximum scale, decimal rendering, and locale formatting. The contract pins 0–5 stars; if the provider's scale cannot be proven to be this one, the observation yields `null`, never a reinterpretation.
4. The verified-empty state. What a seller with zero ratings renders, so an observed zero can be told apart from absence. An unverified zero must never reach output.
5. The feedback attributes. Which labels render, whether counts attach to them, and their bounded set. The output contract caps attributes at 8; the provider's own behavior beyond that must be observed, not assumed.
6. Auth and challenge behavior on the seller surface. What login/checkpoint/captcha render there; they must map to the existing typed session errors and fail closed.
7. What absence means. A seller with no reputation UI at all versus a blocked or limited view — so a `NOT_FOUND` is a verified absence rather than an assumption.

## 5. Operator-controlled read-only proof (gate for a live implementation)

A live Facebook seller-reputation read path may be wired only after an operator — not an automated crawl — performs a read-only proof session and the repository gains sanitized fixtures from it:

1. From the operator's own already-authenticated browser session, open a listing and its associated seller view manually and record the exact routes that render reputation.
2. Capture the rendered states (a seller with ratings, a seller with none, and any auth/challenge state encountered) and sanitize them into `services/marketplace/tests/fixtures/facebook-marketplace/` with synthetic identifiers, names, and counts.
3. Record the field-semantics facts from section 4 as a dated addendum to this document, like the #79 and #189 records, including the confirmed scale and empty-state signal.
4. Only then implement `getSellerReputation` on `FacebookMarketplaceBackend` behind the existing serialized browser session, probe, circuit breaker, and abort/deadline machinery — no second auth system — with the typed fail-closed behavior the search path already has.

## 6. What must not be invented

No route guesses, no DOM selectors copied from the item page and "adjusted," no assumed rating scale, no defaulting an unobserved rating or count to zero, no averaging of contradictory observations, no contact or follower harvesting, no inferred trust score, no seller or people search, and no navigation to caller-supplied origins. An unrecognized seller page is a typed `UPSTREAM_ERROR`, never an empty success. Until section 5 completes, the correct production behavior is what ships today: the tool is registered for backends that hold a validated seller-reputation source (the fixture reference) and withheld everywhere else.

## 7. Cross-links

- `services/marketplace/AGENTS.md` — service invariants (tool registry, `requires` gate, fixture-is-default).
- `docs/provider-architecture.md` — new-capability recipe and provider layout.
- `docs/marketplace-saved-listings-research.md` — sibling precedent: a gated fixture reference with an operator-proof gate for the live path.
- Issues #278 (this), #38 (parent), #279 (precedent).
