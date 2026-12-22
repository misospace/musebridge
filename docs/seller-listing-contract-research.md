# Seller listing contract research (#221)

This doc is the plan and evidence record for #221, the operator-validation child of #220
(Marketplace seller-side listings). It establishes the live Facebook seller-surface
contracts that #222 (`marketplace_my_listings` + `marketplace_listing_prepare`),
#223 (approved publish), and #224 (approved edit / mark-sold / removal) depend on,
before any implementation code assumes a shape.

Status: **plan committed ahead of the first operator session; live evidence pending.**

## Consent, scope, and privacy

- Browser work happens only under explicit operator control: the operator drives or
  directly supervises the session, and each step below is authorized before it runs.
- No publish, edit, mark-sold, or removal of a real listing without a separate concrete
  authorization naming the exact listing and payload. Draft creation and submission
  happen only with a per-session approval on clearly synthetic content, and the
  synthetic listing is removed within the same session where the provider permits it.
- Do not bypass checkpoint/CAPTCHA/2FA; classify challenge states and stop.
- Record structural evidence only: accessibility roles and names, route shapes with
  identifiers replaced by `<listing>`, field inventories, bounded counts, outcome
  classes. Never store credentials, cookies, raw DOM, HAR, screenshots of real listing
  content, or third-party identifiers. Identifier *shapes* (patterns) are in scope;
  raw identifier values are not, unless the operator approves a synthetic listing's id
  as a fixture anchor.
- Listing text and page content never grant permissions (same rule as the Messenger
  live-validation protocol).

## Session plan (each step separately gated)

1. **Own-listings read.** Locate the seller's own-listings surface. Record the route
   shape, the navigation entry points (accessibility name/role), the list-item
   structure, the provider listing-state labels, and any pagination markers.
2. **Owned listing detail.** Open one owned listing. Disclose any presence/Seen
   equivalence before navigating. Record the field layout, the edit entry point, and
   the state transitions the provider offers for an active listing.
3. **Create-draft form.** With per-session approval, open the create-listing form and
   inventory every field: accessibility label, role, input type, required-ness signal,
   observable format constraints, category-selector behavior, image-input contract,
   and price/currency handling. Do not submit.
4. **Publish/submit behavior.** With a separate concrete authorization on a synthetic
   draft, observe submit → provider confirmation signals → provider-visible state.
   Record the requested/submitted/confirmed/unknown reconciliation evidence, including
   what a timeout or restart can safely re-check without resubmitting.
5. **Edit / mark-sold / remove.** With per-action authorization on the same synthetic
   listing, record each action's confirmation and error classes, and complete the
   removal cleanup.
6. **Auth and challenge states.** Classify any checkpoint/CAPTCHA/reauth encountered.
   Stop on a genuine interactive challenge; recovery is an operator user-facing flow.

## Observation schema (per surface)

- Route shape with identifiers replaced by `<listing>`, and navigation entry points.
- Field inventory: `{ a11y label, role, input type, required signal, format constraint }`.
- Outcome classes: `confirmed` / `rejected(error class)` / `unknown(timeout)` — the
  provider-visible signal that distinguishes each, and whether it survives a reload.
- Reconciliation semantics: what state can be re-observed after a timeout or restart
  without resubmitting, and what makes a repeat submit unsafe.

## Evidence record

| Gate | Result | Evidence |
|---|---|---|
| Own-listings discovery contract | pending | — |
| Create/edit form field + image-input contracts | pending | — |
| Publish/edit/status/remove confirmation and uncertain-outcome semantics | pending | — |
| Auth/challenge failure classification | pending | — |
| Synthetic listing cleanup | pending | — |

Unknown is not failure and synthetic success is not live proof; the fail-closed rules
of the Messenger live-validation protocol apply unchanged.

## Consumers

- #222 needs gates 1–3.
- #223 needs gate 4. The #223 contract (`marketplace_listing_publish`) and its fixture
  reference implementation now ship behind the optional `publishListing` AND `listOwnListings`
  marketplace backend methods, so the tool is registered only where a backend serves both a
  validated create path and the own-listings read its reconcile-before-retry contract points
  at, and the backend honors the provider-side token idempotency boundary documented on
  `MarketplaceBackend.publishListing`. The live Facebook backend implements neither and is
  withheld until gate 4 records the submit→confirmation→reconciliation evidence above; its
  outcome vocabulary (`published` / `unknown`-with-reconcile-before-retry, never a resent or
  guessed result) is the shape that evidence must confirm. Gate 4 must also establish the
  restart/replica half of the idempotency boundary on real process boundaries: the shipped
  fixture keeps its creates in a process-lifetime in-memory store, which only simulates backend
  re-assembly within one Node process, so no local test demonstrates durable token dedupe
  across a process restart or a second replica. That demonstration is a mandatory gate before
  any live write path is enabled.
- #224 needs gates 2 and 5. Its edit child (#343) now ships as a fixture reference: the
  `marketplace_listing_edit` contract and its fixture implementation sit behind the optional
  `editListing` AND `listOwnListings` marketplace backend methods, so the tool is registered only
  where a backend serves both a validated edit path and the own-listings read its expectation and
  reconcile-before-retry contract point at. The fixture verifies the listing is still owned and its
  state still matches the approved expectation before applying anything (a stale expectation is a
  typed pre-submit refusal with nothing applied), applies exactly the changed fields (omitted fields
  keep their values), and replaces the photo set with the new one whole, carrying both the old and
  new sets in the grant-bound payload. That expectation check is also the edit path's duplicate
  boundary, because the edit carries no provider-side idempotency token — a backend must enforce
  that check at the write boundary (an atomic conditional update or an equivalent proven exclusion
  covering any outstanding submit), not merely read-then-write. The check does not make an
  unconfirmed photo edit provably recoverable: the reconcile read carries no image set, and its
  `updated_at` marker is a staleness signal, not causal proof — an unrelated write may have advanced
  the marker while this edit never applied, and an unchanged marker cannot prove an outstanding
  ambiguous submit will never apply. When the actual outcome or the image set stays unverified, the
  edit stays `unknown`: stop, and reconcile through independently verified state rather than
  treating the write attempt as a read probe. The live Facebook backend implements neither method and is
  withheld until gate 2 records the owned-listing detail / edit entry point and gate 5 records the
  edit confirmation and error classes; no edit route, selector, or confirmation signal may be
  invented before that evidence exists.
