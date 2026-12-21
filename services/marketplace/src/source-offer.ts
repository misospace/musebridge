import { z } from 'zod';
import { SERVICE_VERSION } from './version.js';

export const SOURCE_OFFER_ROUTE = '/source';

const REPOSITORY_URL = 'https://github.com/misospace/musebridge';
const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const RELEASE_TAG_PATTERN = /^v\d+\.\d+\.\d+$/;

export interface SourceOffer {
  service: string;
  version: string;
  license: string;
  revision: string | null;
  statement: string;
  source: {
    repository: string;
    revision_archive_url: string | null;
    release_tag: string | null;
    release_source_url: string | null;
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
  releaseTag?: string | undefined;
}

const sourceOfferSchema = z.object({
  service: z.string().min(1),
  version: z.string().min(1),
  license: z.literal('AGPL-3.0-only'),
  revision: z.string().nullable(),
  statement: z.string().min(1),
  source: z.object({
    repository: z.string().min(1),
    revision_archive_url: z.string().nullable(),
    release_tag: z.string().nullable(),
    release_source_url: z.string().nullable()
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
 * The offer names the exact revision the image was built from, so the corresponding source a
 * remote user downloads is the source of the deployed version rather than a moving branch. A
 * revision or tag that does not parse is reported as unknown instead of being echoed, because a
 * malformed value must never be presented as a precise source reference.
 */
export function buildSourceOffer(options: SourceOfferOptions = {}): SourceOffer {
  const version = options.version ?? SERVICE_VERSION;
  const revision = typeof options.revision === 'string' && REVISION_PATTERN.test(options.revision.trim())
    ? options.revision.trim()
    : null;
  const releaseTag = typeof options.releaseTag === 'string' && RELEASE_TAG_PATTERN.test(options.releaseTag.trim())
    ? options.releaseTag.trim()
    : null;
  return sourceOfferSchema.parse({
    service: 'marketplace-mcp',
    version,
    license: 'AGPL-3.0-only',
    revision,
    statement: 'This service is free software under AGPL-3.0-only. The complete corresponding source of the version running here, including its build and installation scripts, is available at no charge at the source URL below.',
    source: {
      repository: REPOSITORY_URL,
      revision_archive_url: revision === null ? null : `${REPOSITORY_URL}/archive/${revision}.tar.gz`,
      release_tag: releaseTag,
      release_source_url: releaseTag === null ? null : `${REPOSITORY_URL}/releases/download/${releaseTag}/musebridge-${releaseTag}-source.tar.gz`
    },
    notices: {
      license_file: '/usr/share/doc/musebridge/LICENSE',
      notice_file: '/usr/share/doc/musebridge/NOTICE',
      third_party_notices_file: '/usr/share/doc/musebridge/THIRD-PARTY-NOTICES.md'
    }
  });
}
