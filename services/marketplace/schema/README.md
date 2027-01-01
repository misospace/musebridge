# Schema change ledger

The marketplace service publishes a versioned MCP contract. `SCHEMA_VERSION` is the version of
that contract, and `marketplace_status` reports it. This directory holds the ledger that records
every contract change.

The ledger exists so that two pull requests that change the contract never contend on the same
version history line. Every change is one small JSON file of its own, and the version is assigned
when the change is integrated, so the pull requests touch different ledger files. Both branches
may write the one generated version file; the integration assignment sets that file to the final
value and the branch checks run again on the new head.

## What lives here

- `changes/<change>.json` is one entry per contract change. The file name stem is the change id,
  and the entry repeats that id in its `change` field.
- `contracts/<tool>.json` holds one committed snapshot file per tool. The snapshots are generated
  from the tool registry, so a contract change shows up in the files of the tools it changes
  instead of one shared file. Each snapshot carries the tool's JSON schema shape plus a
  `constraints` inventory of the runtime contract constraints `z.toJSONSchema` cannot represent:
  every refinement check the JSON schema drops (kind, message, issue path, and the predicate
  source — the `.refine` predicate, or the `.superRefine` closure captured when the schema is
  built, because zod wraps that closure and hides it), plus behavioral probes for every `.refine`
  and `.superRefine` site.
  The probes sit on both sides of each rule's boundary — the largest accepted value and the
  first refused one for a threshold, every host root and lookalike for an allowlist, and
  registry members beside excluded codes for a currency — because a predicate source only names
  the constants and helpers it closes over. A change to any of these constraints, or to a
  dependency those probes exercise, shows up as snapshot drift, so the base comparison still
  forces a ledger entry. A probed-kind site without probes, or a probe without a site, fails
  the public contract test.
- `../src/schema-version.ts` holds the generated version constant. The script below writes it, so
  nobody edits it by hand.

## The entry format

An entry is a JSON object with exactly these fields. Any other field is rejected.

| field | rule |
| --- | --- |
| `change` | A non-empty string that equals the file name stem. |
| `kind` | `additive` or `breaking`. |
| `version` | The released version, as `major.minor.patch`. A change that has no version yet leaves the field out. |
| `summary` | A non-empty description of what changed, in the words a host would use. |
| `migration` | The migration note. A breaking change must carry a non-empty one. |

A `release-<version>` name belongs to the published history, so such an entry must carry exactly
that version. A new change is named after the change itself, for example
`changes/listing-title-limit.json`.

## Classification and versions

- An additive change adds a tool, a field, an input, or an output value without removing or
  narrowing what the contract already promises. It advances the minor version.
- A breaking change removes a field, narrows an accepted value, or changes the meaning of an
  existing field. It advances the major version and carries a migration note for the hosts that
  serve the contract.
- A change that only touches documentation, or that changes an internal implementation no host can
  observe, needs no ledger entry and no version bump.

`SCHEMA_VERSION` is the highest assigned version in the ledger. The generated file holds the same
number. A published version is never reused for a different contract. Entries in the base ledger
stay frozen, and every new entry must take a version higher than the base maximum.

## Release tooling

The repository already uses release-please for the package version of `marketplace-mcp`. That tool
derives package releases from conventional commits on `main` and opens a release pull request. It
does not classify contract changes, require a migration note, detect duplicate versions, or compare
the public tool schemas against their committed snapshots. The contract ledger stays independent
of the package version and uses only the existing continuous integration job. No new service,
merge queue, or runtime dependency is added.

## Contributor workflow

Run these commands from `services/marketplace`.

1. Add one entry file under `changes/`, named after the change.
2. Regenerate the contract snapshot with `npm run schema:contract`.
3. Assign the version against the base with `npm run schema:assign -- --base origin/main`. Fetch
   the base first if the local clone does not have it.
4. Check the ledger with `npm run schema:check`.

The pull request then adds one entry under `changes/`, the changed snapshot files, and the
generated version file. Two contract pull requests never edit the same ledger entry. They touch
different snapshot files when they change different tools. The integration assignment rewrites
only the entry version and the generated version file to the merged result.

## Integration workflow

The integrator runs the same commands against the merge base. When the base moved since the branch
was written, the assignment is rewritten to the next free version, so the branch is updated and
reviewed again at its new head.

Merge the base into the branch before assigning: the assignment requires the base's published
entries to be present in the local ledger. Both branches may have written the one generated
version file, so that merge can conflict on `src/schema-version.ts` when the branches assigned
different versions. The conflict is mechanical — take either side — because the assignment
rewrites the entry versions and regenerates the version file from the ledger anyway. After the
assignment the branch passes its checks against the new base, and the final merge into the base is
clean because the merge base already contains the base's version.

The version is therefore final at integration time, not when the change is written. Two branches
that start from the same base receive the same version, and the branch that is integrated second
is reassigned. The pull request checks catch this: the check compares the branch against the base
of the pull request and fails when the branch claims a version that the base already published or
that the assignment would not produce.

The assignment script runs in the integration branch before merge. This repository does not run a
post-merge version job, because that job would change a reviewed head after approval without a
new check or review. When the assignment changes a branch head, the branch must pass the existing
continuous integration checks and approval gates again. Several new entries assigned together are
ordered by change id. Each entry advances the version in turn: an additive change advances the
minor version, and a breaking change advances the major version. To ship several changes under one
version on purpose, record them as one entry with one change id.

## Commands

- `npm run schema:check` validates the ledger, the generated version file, and released entry
  consistency. The continuous integration job also compares the branch against the base of the
  pull request. The public contract test checks the published history sequence.
- `npm run schema:assign` assigns the versions that are still missing and rewrites the generated
  version file. With `-- --base origin/main` it assigns against the base instead of the local
  maximum, and it rewrites a branch version that the base has overtaken.
- `npm run schema:history` prints the released history as markdown.

The script behind the commands is `scripts/schema-changes.mjs`. It reads the ledger, the snapshot
files, the generated file, and, when a base is given, the base ledger and base snapshot files. It
writes only the entry files and the generated file.

## Migrating an open contract pull request

A pull request that was written before the ledger existed carries a manual edit of
`SCHEMA_VERSION`, a manual edit of the version assertions in the tests, and a paragraph of version
history in the service README and in `docs/provider-architecture.md`. Such a branch migrates like
this.

1. Drop the manual `SCHEMA_VERSION` edit and the manual test edits. The version comes from the
   ledger now, and the test asserts against the exported constant.
2. Drop the version history paragraphs. The history lives in the ledger entries and in
   `npm run schema:history`.
3. Add one entry file under `changes/` that describes the change of that pull request.
4. Regenerate the contract snapshots with `npm run schema:contract`.
5. Assign the version with `npm run schema:assign -- --base origin/main`.

The currency pin of pull request #328 is the worked example. It shipped as version 1.26.0, so the
ledger keeps it as `changes/release-1.26.0.json` with the kind `breaking` and the migration note
for the hosts that inject a backend. A branch that still carries that pin drops its manual version
edits, adds one change entry, regenerates the snapshot, and assigns the version against
`origin/main`.
