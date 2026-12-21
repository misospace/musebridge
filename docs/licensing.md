# Licensing and corresponding source

Musebridge is distributed under [AGPL-3.0-only](../LICENSE). Commercial and private use are permitted under its terms. Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Match source to the exact deployed revision, including modifications and required build and installation scripts. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/musebridge.

This document records what the published Marketplace MCP image ships, where the notices for those components travel, how a remote user gets the source of the exact running version, and which checks run on every build. It also lists the questions that the maintainer must answer. It records facts and open questions. It does not make a legal decision for the maintainer.

The version-synchronization contribution in [PR #59](https://github.com/misospace/musebridge/pull/59) was replaced before AGPL adoption. The current service reads its package metadata at runtime rather than maintaining a release-managed source constant. Historical attribution is preserved in NOTICE and Git history; this declaration does not purport to relicense historical snapshots or any third-party rights without permission.

## What the published image ships

The image `ghcr.io/misospace/marketplace-mcp` is built from `services/marketplace/Dockerfile`. It ships four kinds of component.

1. The Musebridge service code, under AGPL-3.0-only.
2. The npm production dependency closure, 94 packages.
3. The Debian base system packages of the `node:26-bookworm-slim` image, plus the four packages that the Dockerfile installs for the interactive re-auth console: `xvfb`, `x11vnc`, `novnc` and `websockify`.
4. The browser builds that Playwright downloads while the image builds: `chromium` and `chromium-headless-shell` at Playwright revision 1260, which is Chrome for Testing 161.0.8219.4, and `ffmpeg` at revision 1013.

Two inventories record the details.

- `services/marketplace/distribution/npm-closure.json` lists every npm package with its version, its licence and the paths it is installed at. The file is generated from the repository lockfile.
- `services/marketplace/distribution/image-components.json` lists the base image, the four installed Debian packages and the browser builds. For each one it records the licence, the licence markers to find in the Debian copyright file or the browser bundle, and the redistribution obligation that the licence states.

The licences of the components that the Dockerfile installs or downloads are these.

| Component | Version | Licence | Notices |
| --- | --- | --- | --- |
| `xvfb` | Debian 2:21.1.7-3+deb12u13 | MIT (X11) | `/usr/share/doc/xvfb/copyright` |
| `x11vnc` | Debian 0.9.16-9 | GPL-2.0 | `/usr/share/doc/x11vnc/copyright` |
| `novnc` | Debian 1:1.3.0-1 | MPL-2.0, plus BSD-2-Clause, Expat, OFL-1.1, CC-BY-SA-3.0 and Zlib files | `/usr/share/doc/novnc/copyright` |
| `websockify` | Debian 0.10.0+dfsg1-4+b1 | GPL-2+, LGPL-2, LGPL-3, MPL-2.0, BSD-2-clauses | `/usr/share/doc/websockify/copyright` |
| `chromium` | Playwright revision 1260 | BSD-3-Clause | `THIRD-PARTY-NOTICES.md`, and `chrome-linux64/WidevineCdm/LICENSE` inside the bundle |
| `chromium-headless-shell` | Playwright revision 1260 | BSD-3-Clause | `THIRD-PARTY-NOTICES.md`, and `chrome-headless-shell-linux64/LICENSE.headless_shell` inside the bundle |
| `ffmpeg` | Playwright revision 1013, unpatched upstream FFmpeg `n7.0.1` | LGPL-2.1 | `COPYING.LGPLv2.1` inside the bundle; the corresponding source is not yet delivered, see the questions below |

The npm packages carry the licence that the lockfile records for each one. Most of them are MIT. `playwright` and `playwright-core` are Apache-2.0.

## Where the notices travel

The image carries these files under `/usr/share/doc/musebridge`.

- `LICENSE` is the Musebridge licence.
- `NOTICE` is the Musebridge notice.
- `THIRD-PARTY-NOTICES.md` holds the generated notices for every shipped third-party component. It carries the Chromium licence text and the WidevineCdm notice in full.
- `distribution/npm-closure.json` and `distribution/image-components.json` are the two inventories. The notices are generated from them, and the built image is checked against them.

The Debian packages of the base image carry their own copyright file under `/usr/share/doc/<package>/copyright`, so their notices travel with the image as well.

## Source for the exact running version

The service answers `GET /source` with a JSON document. The document names the service version, the exact revision that the image was built from, the source repository and source URLs of that revision, and the paths of the notice files. The revision comes from the `SOURCE_REVISION` build argument, the release tag comes from the `SOURCE_VERSION` build argument, and the source repository comes from the `SOURCE_REPOSITORY_URL` build argument or environment variable. A fork builds or runs with its own repository URL, so its revisions and release assets resolve against the fork rather than upstream, where fork-only commits cannot resolve.

The source URLs are these, where `<repository>` is the configured source repository.

- `<repository>/archive/<revision>.tar.gz` is the complete source tree of that exact commit, including the build and installation scripts.
- `<repository>/releases/download/<tag>/<name>-<tag>-source.tar.gz` is the same source tree as a release asset. The source-archive job attaches this file to the release.
- `<repository>` itself is the repository. It holds the modification history that the archives do not carry.

Both archive URLs name an exact revision. Neither URL points at the moving `main` branch. A deployment that configures no source repository, or one whose URL does not parse, gets an offer that states the license but names no source URL and directs the user to the operator, because an unverified URL is not a source offer.

## Checks that run on every build

The `checks` job of the CI workflow fails when the committed inventories do not match the repository lockfile. It runs these commands:

- `node services/marketplace/scripts/generate-npm-closure.mjs --check`
- `node services/marketplace/scripts/generate-third-party-notices.mjs --check`

The `docker` job builds the image locally and verifies it; nothing is pushed to the registry from this job. The verifier runs this command inside the image:

- `docker run --rm --network none --entrypoint node marketplace:ci /app/scripts/verify-image-distribution.mjs`

The verifier runs nine checks against the image.

1. The image ships a licence file, a notice file and the third-party notices file.
2. The image ships the two inventories.
3. Every path recorded in the pinned npm closure holds exactly the package and version pinned at that path, and no other package is installed. The comparison is path by path, because removing one nested duplicate copy changes what its parent resolves even when another copy of the same version survives.
4. Every Debian package from the inventory is installed at exactly the recorded version, and its copyright file carries the recorded licence markers. An apt refresh that changes a recorded version fails here until the inventory and notices follow it.
5. Every browser build is installed at the recorded path, the notices that the bundle ships are present, and where the inventory records version evidence the shipped binary itself carries the recorded markers, so a recorded source reference describes the binary that ships.
6. The notices file has a section for every pinned package and every component, and carries the licence texts in full.
7. The source offer metadata names a revision, a version and a source repository URL that the offer can resolve against.

The verifier also reports, as reports rather than failures, how many installed Debian packages have no copyright file and the full installed Debian inventory with versions. The inventory report records every package an apt refresh or a Playwright dependency pass added against the verified build, even though only the inventoried packages are licensed as components.

On a push, no job publishes anything before it is verified, and the registry never holds a public build candidate. The `publish` job targets the `release` environment: configuring required reviewers on that environment in the repository settings makes a maintainer approve every push to GHCR, which is the gate the unresolved questions below are pending on. Only after that approval does the job build the image locally with the revision and the tag, run the same container verification against that exact build, and push the release tags with their provenance and SBOM attestations; the push reuses the same job's Buildx layer cache with identical inputs, so the layers that reach GHCR are the layers that were verified. The `source-archive` job attaches the source archive to the release first, because the published image advertises that asset URL and it must resolve by the time the image can run.

Run the same checks from the repository root.

- Run `node services/marketplace/scripts/generate-npm-closure.mjs --check` and `node services/marketplace/scripts/generate-third-party-notices.mjs --check` to check the inventories.
- Run `docker build -f services/marketplace/Dockerfile --build-arg SOURCE_REVISION="$(git rev-parse HEAD)" --build-arg SOURCE_VERSION=local -t marketplace-mcp .` to build the image.
- Run `docker run --rm --network none --entrypoint node marketplace-mcp /app/scripts/verify-image-distribution.mjs` to verify the built image.

## Questions for the maintainer

The questions below need a maintainer decision. They are tracked in [issue #370](https://github.com/misospace/musebridge/issues/370). The service assumes no answer for any of them.

1. The Playwright Chromium build ships the WidevineCdm module. The notice inside that module states that the module may not be used, modified, sold or otherwise distributed without a separate licence agreement with Google. The service never uses Widevine. The maintainer must decide whether to remove the module from the image, to seek an agreement, or to keep it as it is.
2. `x11vnc` is GPL-2.0, and parts of `websockify` are GPL-2+, LGPL-2 and LGPL-3. The image ships the unmodified Debian binaries with their copyright files. The maintainer must confirm that this satisfies the source obligation, or name the source that the image must offer.
3. The Dockerfile installs the Debian packages without a version, so the version can change when the Debian archive updates. The verifier now fails when an installed version drifts from the recorded one, so a build goes red until the inventory and notices follow the new version. The maintainer must decide whether the image must pin the versions instead, and how the source offer follows a version that changed.
4. The image offers the source at a URL. The maintainer must confirm that an offer by URL is what AGPL section 13 requires for a modified network service, or name the mechanism that the image must use.
5. The AGPL migration pull request #272 replaced the implementation from the historical contribution #59 and kept its attribution in NOTICE and in Git history. The maintainer must confirm that the published image carries no code from that contribution, and how the history of that contribution relates to the corresponding source.
6. The image redistributes Playwright's FFmpeg build under LGPL-2.1, whose section 4 requires conveying the complete corresponding source of the library whenever its object code is distributed, modified or not. The shipped binary is an unpatched static build of upstream FFmpeg `n7.0.1` with libvpx and reports its own tag and configure flags, but Playwright publishes no build recipe and no libvpx revision for revision 1013 (microsoft/playwright#18833). The maintainer must establish how the image delivers the corresponding source of the shipped binary, for example a written offer or a pinned source archive; a URL to the FFmpeg homepage alone conveys nothing.
