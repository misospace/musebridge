# Licensing and corresponding source

Musebridge is distributed under [AGPL-3.0-only](../LICENSE). Commercial and private use are permitted under its terms. Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Match source to the exact deployed revision, including modifications and required build and installation scripts. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/musebridge.

This document records what the published Marketplace MCP image ships, where the notices for those components travel, how a remote user gets the source of the exact running version, and which checks run on every build. It also lists the questions that the maintainer must answer. It records facts and open questions. It does not make a legal decision for the maintainer.

The version-synchronization contribution in [PR #59](https://github.com/misospace/musebridge/pull/59) was replaced before AGPL adoption. The current service reads its package metadata at runtime rather than maintaining a release-managed source constant. Historical attribution is preserved in NOTICE and Git history; this declaration does not purport to relicense historical snapshots or any third-party rights without permission.

## What the published image ships

The image `ghcr.io/misospace/marketplace-mcp` is built from `services/marketplace/Dockerfile`. It ships five kinds of component.

1. The Musebridge service code, under AGPL-3.0-only.
2. The npm production dependency closure, 94 packages.
3. The Debian base system packages of the `node:26-bookworm-slim` image, plus the four packages that the Dockerfile installs for the interactive re-auth console: `xvfb`, `x11vnc`, `novnc` and `websockify`.
4. The Node.js runtime (26.15.1) and the npm CLI (11.21.3) that the base image installs from the official Node.js distribution. They are not Debian packages, so the Debian inventory does not record them; the `runtime` records in `image-components.json` carry their licence, notice file and version evidence.
5. The browser builds that Playwright downloads while the image builds: `chromium` and `chromium-headless-shell` at Playwright revision 1260, which is Chrome for Testing 161.0.8219.4. The image does not ship the FFmpeg build that Playwright downloads. The next section explains why.

Three inventories record the details.

- `services/marketplace/distribution/npm-closure.json` lists every npm package with its version, its licence and the paths it is installed at. The file is generated from the repository lockfile.
- `services/marketplace/distribution/image-components.json` lists the base image, the Node.js runtime and the npm CLI it inherits, the four installed Debian packages and the browser builds. For each one it records the licence, the licence markers or notice file to find in the image, and the redistribution obligation that the licence states. The runtime and browser records also carry the version evidence that the shipped binaries must report. It also records the components that the image must not ship.
- `services/marketplace/distribution/os-packages.json` lists every Debian package the image installs, 322 of them, with its version and the absolute path of the copyright file that covers it. The file is generated from the package set of a built image root.

The licences of the components that the Dockerfile installs or downloads are these.

| Component | Version | Licence | Notices |
| --- | --- | --- | --- |
| `xvfb` | Debian 2:21.1.7-3+deb12u13 | MIT (X11) | `/usr/share/doc/xvfb/copyright` |
| `x11vnc` | Debian 0.9.16-9 | GPL-2.0 | `/usr/share/doc/x11vnc/copyright` |
| `novnc` | Debian 1:1.3.0-1 | MPL-2.0, plus BSD-2-Clause, Expat, OFL-1.1, CC-BY-SA-3.0 and Zlib files | `/usr/share/doc/novnc/copyright` |
| `websockify` | Debian 0.10.0+dfsg1-4+b1 | GPL-2+, LGPL-2, LGPL-3, MPL-2.0, BSD-2-clauses | `/usr/share/doc/websockify/copyright` |
| `chromium` | Playwright revision 1260 | BSD-3-Clause | `THIRD-PARTY-NOTICES.md`, and `chrome-linux64/WidevineCdm/LICENSE` inside the bundle |
| `chromium-headless-shell` | Playwright revision 1260 | BSD-3-Clause | `THIRD-PARTY-NOTICES.md`, and `chrome-headless-shell-linux64/LICENSE.headless_shell` inside the bundle |

The npm packages carry the licence that the lockfile records for each one. Most of them are MIT. `playwright` and `playwright-core` are Apache-2.0.

The Node.js runtime and the npm CLI are inherited from the base image rather than installed by the Dockerfile. The runtime is Node.js 26.15.1 under the MIT licence, and the base image ships its notice at `/usr/local/LICENSE`. The npm CLI is npm 11.21.3 under the Artistic License 2.0, and its bundle ships its notice at `/usr/local/lib/node_modules/npm/LICENSE`. The image verification fails when either notice file or either recorded version evidence is missing from the image, so a base-image bump fails the build until these records follow it.

### Components the image does not ship

Playwright also downloads an FFmpeg build while the image builds. The image removes that bundle, so the image redistributes no FFmpeg binary.

Section 4 of LGPL-2.1 requires a redistribution to convey the complete corresponding source of the library whenever its object code is distributed, modified or not. Playwright publishes no build recipe and no libvpx revision for its FFmpeg build, so the corresponding source of that binary cannot be assembled. Shipping the binary without that source would break the licence, so the image ships neither.

The `excludedComponents` entry in `services/marketplace/distribution/image-components.json` records the excluded bundle and the reason. The image verification fails when the image ships a path that the entry names, so the exclusion is a fact of the image and not only a statement in this document.

## Where the notices travel

The image carries these files under `/usr/share/doc/musebridge`.

- `LICENSE` is the Musebridge licence.
- `NOTICE` is the Musebridge notice.
- `THIRD-PARTY-NOTICES.md` holds the generated notices for every shipped third-party component. It carries the Chromium licence text and the WidevineCdm notice in full. It also names the components that the image does not ship and the reason for each one.
- `distribution/npm-closure.json`, `distribution/image-components.json` and `distribution/os-packages.json` are the three inventories. The notices are generated from the first two, and the built image is checked against all three.

The Debian packages of the base image carry their own copyright file under `/usr/share/doc/<package>/copyright`, so their notices travel with the image as well. Each npm package carries its own licence or notice file inside its installed directory under `/app/node_modules`, and the image verification fails when any installed path has no non-empty one. The Node.js runtime and the npm CLI carry their licence files at `/usr/local/LICENSE` and `/usr/local/lib/node_modules/npm/LICENSE`, inherited from the base image.

## Source for the exact running version

The service answers `GET /source` with a JSON document. The document names the service version, the exact revision that the image was built from, the source repository and the source URL of that revision, and the paths of the notice files. The revision comes from the `SOURCE_REVISION` build argument and the source repository comes from the `SOURCE_REPOSITORY_URL` build argument or environment variable. A fork builds or runs with its own repository URL, so its revisions resolve against the fork rather than upstream, where fork-only commits cannot resolve.

A client that connects to the MCP endpoint learns the route from the initialization instructions, which name the offer and the exact-build source URL when the offer has one. A client therefore never has to know the route in advance to find the source of the version it is talking to.

The source URLs are these, where `<repository>` is the configured source repository.

- `<repository>/archive/<revision>.tar.gz` is the complete source tree of that exact commit, including the build and installation scripts.
- `<repository>` itself is the repository. It holds the modification history that the archive does not carry.

The commit archive is the only exact-build source URL the offer names. It is immutable: the same URL always serves the same tree. A release-asset URL is not immutable, because a release tag can be moved and its asset replaced, so the offer never derives a URL from a tag and never promises source from a tag alone. The commit archive URL names a full revision, never the moving `main` branch. The offer promises the corresponding source only when it can name the commit archive. A deployment that configures no source repository, or one whose URL does not parse, gets an offer that states the license but names no source URL and directs the user to the operator, because an unverified URL is not a source offer. A deployment that names a repository but records no revision for its build gets the same operator fallback, because the repository alone is not the source of an exact build.

The image build records the revision and the repository together, or it refuses to build. Neither has a default, so a fork's build cannot offer upstream's source for a commit that upstream does not hold. The metadata of the published image names the same commit archive, `<repository>/archive/<revision>.tar.gz`, in `org.opencontainers.image.source` and in its description, so the corresponding source sits next to the object code in the package metadata. The publish job reads that label back from the candidate it verified and fails the publication when it names another address than the archive of the built revision.

The image verification fetches the commit archive URL of the built revision before any image can be published. The check reads the response in full and fails unless the gzip stream completes and decompresses into a valid tar archive, so a published image never promises source at an address that a reader cannot download.

## Checks that run on every build

The `checks` job of the CI workflow fails when the committed inventories do not match the repository lockfile. It runs these commands:

- `node services/marketplace/scripts/generate-npm-closure.mjs --check`
- `node services/marketplace/scripts/generate-third-party-notices.mjs --check`

The `docker` job builds the image locally and verifies it; nothing is pushed to the registry from this job. The verifier runs this command inside the image:

- `docker run --rm --network none --entrypoint node marketplace:ci /app/scripts/verify-image-distribution.mjs`

The verifier runs thirteen checks against the image.

1. The image ships a licence file, a notice file and the third-party notices file.
2. The image ships the three inventories.
3. Every path recorded in the pinned npm closure holds exactly the package and version pinned at that path, and no other package is installed. The comparison is path by path, because removing one nested duplicate copy changes what its parent resolves even when another copy of the same version survives.
4. Every installed npm package states the licence the closure inventory records and ships a non-empty licence, copyright, copying, patent or notice file at its installed path, so the SPDX identifiers in the notices document are tied to files the image carries.
5. Every Debian package from the inventory is installed at exactly the recorded version, and its copyright file carries the recorded licence markers. An apt refresh that changes a recorded version fails here until the inventory and notices follow it.
6. Every Debian package the image installs is the package the shipped Debian inventory records, at the recorded version, no other package is installed, and every recorded copyright file is present. A package an apt refresh or a Playwright dependency pass added, a package the image dropped, a package that changed version and a notice the image does not carry each fail here.
7. Every browser build is installed at the recorded path, the notices that the bundle ships are present, and where the inventory records version evidence the shipped binary itself carries the recorded markers, so a recorded source reference describes the binary that ships.
8. The Node.js runtime and the npm CLI the base image inherits are installed at the recorded paths, their notice files ship, and the recorded version evidence matches the binaries that ship, so a base-image bump fails the build until the records follow it.
9. The notices file has a section for every pinned package and every component, and carries the licence texts in full.
10. The source offer metadata names a revision and a source repository URL that the offer can resolve against.
11. Every component that the inventory excludes is absent from the image, so the image never ships a bundle whose corresponding source it cannot deliver.

The full installed Debian package set is compared against the shipped inventory rather than reported, so a change in what the image ships stops the build instead of passing it.

The image verification runs one more command inside the image. It reaches GitHub, so it runs with network access:

- `docker run --rm --entrypoint node marketplace:ci /app/scripts/verify-source-archive.mjs`

That command downloads the commit archive URL of the built revision in full and fails unless the gzip stream completes and decompresses into a valid tar archive. A typo in the source repository, a private repository and a commit that the repository does not hold each fail here, so the source offer of a published image always names an address that a reader can download.

On a push, no job gives a release tag to anything before it is verified. Publication stays off until a maintainer turns it on. The `publish` job runs only when the repository variable `PUBLISH_CONTAINER_IMAGES` is set to `true`. If the variable is not set, the job does not run, so a green push to `main` publishes nothing while the contributor-rights questions below are unresolved. The maintainer sets that variable once the gate is settled. The `release` environment can add a maintainer approval on top of it when the repository has protection rules for the environment. The job builds the image once, with the release labels, the provenance and SBOM attestations, and pushes it under a per-run candidate tag in a staging package, `ghcr.io/misospace/marketplace-mcp-candidate`, that its first publish creates private and the workflow's token reads back. It then runs the same container verification against that pushed candidate and promotes the verified digest to the release tags of the public package with a manifest re-tag. Nothing is rebuilt between the verification and the publication, so the image a package reader pulls is the exact artifact the verification ran against, attestations included, and an unverified or failed candidate never becomes pullable from the public package. A verification failure creates no release tag. The per-run candidate tag stays in the staging package after the run, whether it succeeded or failed, and a maintainer can delete it from the package settings. The same verification also proves that the commit archive the offer names is publicly available and that the image ships none of the excluded components. The advertised URL is therefore checked without credentials before any release tag exists. The job then reads the source label back from the candidate it verified and fails the publication when the label names another address than the archive of the built revision, so the published metadata always points at the verified source. A published image never promises source at an address that fails, and the verification fails when the image ships a component the inventory excludes, so the excluded FFmpeg bundle never ships. The verification does not settle the source obligations of the shipped unmodified Debian binaries; those questions below must be answered before the maintainer enables publication.

Run the same checks from the repository root.

- Run `node services/marketplace/scripts/generate-npm-closure.mjs --check` and `node services/marketplace/scripts/generate-third-party-notices.mjs --check` to check the inventories.
- Run `node services/marketplace/scripts/generate-os-package-inventory.mjs --root <image-root> --check` to check the Debian package inventory against the package set of a built image root, and run the same command without `--check` to write the inventory the image ships.
- Run `git status --porcelain` and stop before building when it prints anything. The image records the revision it was built from and offers that revision's source, so building from a dirty working tree would compile uncommitted changes that the source offer does not name.
- Run `REVISION="$(git rev-parse HEAD)"`, set `REPOSITORY_URL` to the repository that revision resolves against, and run `docker build -f services/marketplace/Dockerfile --build-arg SOURCE_REVISION="$REVISION" --build-arg SOURCE_REPOSITORY_URL="$REPOSITORY_URL" -t marketplace-mcp .` to build the image. The build has no default repository and refuses to build when it records a revision without naming one.
- Run `docker run --rm --network none --entrypoint node marketplace-mcp /app/scripts/verify-image-distribution.mjs` to verify the built image.
- Run `docker run --rm --entrypoint node marketplace-mcp /app/scripts/verify-source-archive.mjs` to check that the source archive of the built revision is publicly available. The command needs network access to GitHub.

## Keeping the inventories in sync

The inventories record what the image ships. The Dockerfile pins the build inputs the records depend on: the base-image digest, the Debian repository snapshot (`DEBIAN_SNAPSHOT`), and the Playwright lockfile. The records drift when one of those inputs moves:

1. A base-image bump changes the digest the Dockerfile pins. The new base image carries new package versions and a new Node.js patch version.
2. A `DEBIAN_SNAPSHOT` bump changes the package versions the Dockerfile installs at build time, such as `xvfb` or the Chromium dependency packages. The image installs the versions the snapshot carries.
3. A lockfile bump changes the Playwright version, and the browser bundles in the image change with it.

Refresh `DEBIAN_SNAPSHOT` periodically so the image does not ship stale security fixes. Renovate does this for you: a repository-scoped custom datasource tracks the latest Debian snapshot import and opens a weekly pull request that bumps the pin, which a maintainer merges. Bumping the pin by hand works the same way.

The `docker` job catches drift. Its verification fails when a record no longer matches the image, as checks 5 through 8 above describe. That result never changes: verification reads the records packaged into the image at build time.

On a same-repo pull request the `docker` job also regenerates the records from the image it built and hands them to a separate job that commits them to the pull request head, provided the head has not advanced. The records thus follow a dependency change with one image build, no registry push, and the credential that can move the pull request head kept away from the build. The `checks` job separately confirms the recorded base-image reference still equals the digest the Dockerfile pins, so that record does not rest on the sync alone.

`sync-image-inventories.mjs` rewrites the records that the image proves different:

- the package versions in `os-packages.json`,
- the Node.js and npm runtime records and their version evidence,
- the base image reference and the four curated package versions in `image-components.json`.

The script regenerates `THIRD-PARTY-NOTICES.md` from the updated records.

Records that need a human decision stay manual. If a curated copyright file loses a recorded licence marker, or a browser bundle no longer carries its version evidence, the script refuses to write. Curate `image-components.json` by hand in that case, then run the sync script to confirm the result.

You can run the sync against an image you built:

- Run `docker create --name marketplace-sync marketplace-mcp` and `docker export marketplace-sync > image-fs.tar` to copy the image filesystem. Then run `docker rm marketplace-sync`.
- Extract the archive with `tar -xf image-fs.tar -C image-fs`.
- Run `node services/marketplace/scripts/sync-image-inventories.mjs --root image-fs` to write the records. Add `--check` to report drift without writing.

## Questions for the maintainer

The questions below need a maintainer decision. They are tracked in [issue #370](https://github.com/misospace/musebridge/issues/370). The service assumes no answer for any of them. The maintainer must answer every question, including the full Debian inventory question below, before setting `PUBLISH_CONTAINER_IMAGES`.

1. The Playwright Chromium build ships the WidevineCdm module. The notice inside that module states that the module may not be used, modified, sold or otherwise distributed without a separate licence agreement with Google. The service never uses Widevine. The maintainer must decide whether to remove the module from the image, to seek an agreement, or to keep it as it is.
2. The image ships the whole Debian base system, not only the four packages the Dockerfile installs. `services/marketplace/distribution/os-packages.json` records every installed package and its copyright file, and each copyright file is the authority for that package's licence. The base set includes GPL-covered packages such as `bash` and `coreutils`; `x11vnc` and `websockify` add GPL and LGPL obligations. Before publication is enabled, the maintainer must review the corresponding-source obligation for the full installed inventory, not only the Dockerfile packages, and confirm that the shipped copyright files satisfy it or name the source the image must offer.
3. The Dockerfile installs the Debian packages without a version, so the version can change when the Debian archive updates. The verifier fails when the installed package set drifts from the shipped inventory, so a build goes red until the inventory and notices follow the new version. The maintainer must decide whether the image must pin the versions instead, and how the source offer follows a version that changed.
4. The image offers the source at a URL. The maintainer must confirm that an offer by URL is what AGPL section 13 requires for a modified network service, or name the mechanism that the image must use.
5. The AGPL migration pull request #272 replaced the implementation from the historical contribution #59 and kept its attribution in NOTICE and in Git history. The maintainer must confirm that the published image carries no code from that contribution, and how the history of that contribution relates to the corresponding source.

## Answered questions

The FFmpeg question from an earlier version of this document is answered by exclusion. The image ships no FFmpeg binary, because the corresponding source of the Playwright build cannot be assembled. The image removes the bundle while it builds, and the verification fails if the image ships it. If the image records video later, the maintainer must establish how the corresponding source of that build is delivered.
