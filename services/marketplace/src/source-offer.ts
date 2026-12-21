import { z } from 'zod';
import { SERVICE_VERSION } from './version.js';

export const SOURCE_OFFER_ROUTE = '/source';

const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const REPOSITORY_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export interface SourceOffer {
  service: string;
  version: string;
  license: string;
  revision: string | null;
  statement: string;
  source: {
    repository: string | null;
    revision_archive_url: string | null;
  };
  notices: {
    license_file: string;
    notice_file: string;
    third_party_notices_file: string;
  };
}

export interface SourceOfferOptions {
  version?: string;
  revision?: string | undefined;
  repositoryUrl?: string | undefined;
}

const sourceOfferSchema = z.object({
  service: z.string().min(1),
  version: z.string().min(1),
  license: z.literal('AGPL-3.0-only'),
  revision: z.string().nullable(),
  statement: z.string().min(1),
  source: z.object({
    repository: z.string().nullable(),
    revision_archive_url: z.string().nullable()
  }),
  notices: z.object({
    license_file: z.string().min(1),
    notice_file: z.string().min(1),
    third_party_notices_file: z.string().min(1)
  })
});

/**
 * Builds the AGPL section 13 source offer for the running build.
 *
 * The offer promises source only at the commit archive of the exact revision the image was built
 * from, inside the repository that deployment configured (SOURCE_REPOSITORY_URL), so a fork's
 * build offers its own source rather than an upstream URL where its commits cannot resolve. The
 * commit archive is immutable: the same URL always serves the same tree. A release-asset URL is
 * not, because a release tag can be moved and its asset replaced, so no URL here is ever derived
 * from a tag. A revision or repository URL that does not parse is reported as unknown instead of
 * being echoed, because a malformed value must never be presented as a precise source reference.
 * Without an exact-build source URL the offer directs the user to the operator.
 */
export function buildSourceOffer(options: SourceOfferOptions = {}): SourceOffer {
  const version = options.version ?? SERVICE_VERSION;
  const revision = typeof options.revision === 'string' && REVISION_PATTERN.test(options.revision.trim())
    ? options.revision.trim()
    : null;
  const repository = typeof options.repositoryUrl === 'string' && REPOSITORY_URL_PATTERN.test(options.repositoryUrl.trim())
    ? options.repositoryUrl.trim()
    : null;
  const revisionArchiveUrl = repository === null || revision === null ? null : `${repository}/archive/${revision}.tar.gz`;
  const statement = revisionArchiveUrl !== null
    ? 'This service is free software under AGPL-3.0-only. The complete corresponding source of the version running here, including its build and installation scripts, is available at no charge at the source URLs below.'
    : repository === null
      ? 'This service is free software under AGPL-3.0-only. This deployment has not configured the location of its source, so no source URL is offered here; ask the operator of this deployment for the complete corresponding source of the version running here, including its build and installation scripts.'
      : 'This service is free software under AGPL-3.0-only. This deployment names its source repository, but it has not recorded the revision this build was made from, so no exact-build source URL is offered here; ask the operator of this deployment for the complete corresponding source of the version running here, including its build and installation scripts.';
  return sourceOfferSchema.parse({
    service: 'marketplace-mcp',
    version,
    license: 'AGPL-3.0-only',
    revision,
    statement,
    source: {
      repository,
      revision_archive_url: revisionArchiveUrl
    },
    notices: {
      license_file: '/usr/share/doc/musebridge/LICENSE',
      notice_file: '/usr/share/doc/musebridge/NOTICE',
      third_party_notices_file: '/usr/share/doc/musebridge/THIRD-PARTY-NOTICES.md'
    }
  });
}

/**
 * Builds the MCP initialization instructions that advertise the source offer.
 *
 * A client that connects to the MCP endpoint never sees the offer route unless the server names
 * it, so the instructions point at the route and at the exact-build source URL when the offer has
 * one. Without an exact-build URL the instructions ask for the operator's source instead.
 */
export function buildSourceOfferInstructions(offer: SourceOffer): string {
  const exactBuildUrl = offer.source.revision_archive_url;
  const offerRoute = `GET ${SOURCE_OFFER_ROUTE}`;
  return exactBuildUrl !== null
    ? `This service is free software under AGPL-3.0-only. The complete corresponding source of the version running here, including its build and installation scripts, is available at no charge at ${exactBuildUrl}. The source offer of this build, with its notice files, is at ${offerRoute} on this server.`
    : `This service is free software under AGPL-3.0-only. This deployment offers no exact-build source URL, so ask the operator of this deployment for the complete corresponding source of the version running here, including its build and installation scripts. The source offer of this build is at ${offerRoute} on this server.`;
}
