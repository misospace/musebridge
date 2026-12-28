# Musebridge monorepo

- Node.js 26 ESM monorepo. Service packages live under `services/*`; root scripts delegate to the relevant workspace.
- Keep service implementation, tests, scripts, package metadata, and TypeScript configuration inside their owning service. Coordinate Dockerfile, CI, release, image, profile, and tag changes with their owner; do not rewrite unrelated files.
- Marketplace-specific contracts and safety invariants are documented in `services/marketplace/AGENTS.md`; follow them for all work in that service.
- Marketplace PR-review checklists live in `.agents/skills/marketplace-action-safety/SKILL.md` and `.agents/skills/marketplace-provider-contracts/SKILL.md`; load the relevant one for action authorization, browser/session handling, provider schemas, or returned-data behavior.
- Run dependency installation and root-level build, typecheck, test, and lint checks from the repository root.
- Reproducible development bootstrap uses mise: `.mise/config.toml` pins Node exactly and defines `bootstrap`, `check`, `test`, and optional `browser-install` tasks; `.mise/mise.lock` pins download URLs and checksums. Bootstrap stays idempotent, installs no Git hooks, mutates no global config, and needs no provider credentials; the plain `npm` commands above remain authoritative.

## Schema change ledger

- The marketplace public MCP contract is versioned by the ledger in `services/marketplace/schema/changes`, with one JSON file per contract change. The generated version lives in `services/marketplace/src/schema-version.ts` and the committed contract snapshots live in `services/marketplace/schema/contracts`, one file per tool. `services/marketplace/schema/README.md` holds the contributor and integration workflow and the released history.
- A contributor or Courier that changes the contract adds one entry file named after the change, regenerates the snapshots with `npm run schema:contract`, and assigns the version with `npm run schema:assign -- --base origin/main`. The entry states the kind, the summary, and, for a breaking change, the migration note for the hosts that serve the contract. An additive change advances the minor version, a breaking change advances the major version, and a change that only touches documentation or an implementation no host can observe needs no entry and no version bump.
- Every pull request that changes the contract touches its own entry file, so two contract pull requests never edit the same ledger entry or history line. Both branches may write the generated version file; integration assignment sets the final value before the branch checks and reviews run again.
- The version is assigned at integration time, so a branch that the base has overtaken is reassigned. A reassignment rewrites the branch, which changes its head. The continuous integration checks, the approval gates, and the review requirements therefore apply to the final head of the branch, and the reassignment is reviewed like any other change. Nothing is edited after the merge, and a correction to a merged contract is a new pull request.
- Migrate an open contract pull request that predates the ledger by dropping its manual `SCHEMA_VERSION` edit, its manual test version assertions, and its version history paragraphs, then adding one entry file, regenerating the snapshots, and assigning the version against `origin/main`. The currency pin of #328 is the worked example. It shipped as 1.26.0, so the ledger keeps it as `services/marketplace/schema/changes/release-1.26.0.json` with the kind `breaking` and the migration note for the hosts that inject a backend.

## Source comments

- Prefer clear names and straightforward code over explanatory comments. Omit comments that merely narrate what the code does.
- Keep each inline implementation comment to one concise line by default. Explain the non-obvious why, not the what; do not evade the limit with an overlong line or consecutive one-line comments.
- Use multiple lines only when needed for a complex algorithm, non-obvious invariant, security constraint, compatibility requirement, or external protocol behavior. Preserve public API documentation, required docstrings, license headers, and machine-readable directives.
- Keep issue history, PR review discussions, prior implementation narratives, and agent reasoning out of source comments; put durable explanations in appropriate documentation.
- While editing code, remove redundant comments and shorten verbose comments in the affected area. Preserve meaningful warnings, invariants, and directives; do not expand the diff into unrelated cleanup.
- Before opening or updating a PR, inspect added and modified source comments and remove or shorten unnecessary prose. Review comment quality semantically, not by mechanically counting lines.
