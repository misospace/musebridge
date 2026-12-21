import { afterEach, describe, expect, it } from 'vitest';
import { buildSourceOffer, SOURCE_OFFER_ROUTE } from '../src/source-offer.js';
import { createMarketplaceService, listen, type MarketplaceService } from '../src/service.js';

const revision = 'a'.repeat(40);

describe('source offer', () => {
  it('names the exact revision and the immutable archive of that revision', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision });
    expect(offer.service).toBe('marketplace-mcp');
    expect(offer.version).toBe('0.1.0');
    expect(offer.license).toBe('AGPL-3.0-only');
    expect(offer.revision).toBe(revision);
    expect(offer.source.revision_archive_url).toBe(`https://github.com/misospace/musebridge/archive/${revision}.tar.gz`);
    expect(offer.source.release_tag).toBeNull();
    expect(offer.source.release_source_url).toBeNull();
  });

  it('names the release source archive when the build carries a release tag', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: 'v0.1.0' });
    expect(offer.source.release_tag).toBe('v0.1.0');
    expect(offer.source.release_source_url).toBe('https://github.com/misospace/musebridge/releases/download/v0.1.0/musebridge-v0.1.0-source.tar.gz');
  });

  it('reports an unknown revision rather than echoing a value that is not one', () => {
    for (const candidate of ['', '   ', 'not-a-revision', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41)]) {
      const offer = buildSourceOffer({ version: '0.1.0', revision: candidate });
      expect(offer.revision).toBeNull();
      expect(offer.source.revision_archive_url).toBeNull();
    }
  });

  it('reports an unknown release tag rather than echoing a value that is not one', () => {
    for (const candidate of ['', 'main', 'v0.1', 'v0.1.0-rc1', '0.1.0']) {
      const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: candidate });
      expect(offer.source.release_tag).toBeNull();
      expect(offer.source.release_source_url).toBeNull();
    }
  });

  it('points at the notices the image ships', () => {
    const offer = buildSourceOffer({ version: '0.1.0' });
    expect(offer.notices).toEqual({
      license_file: '/usr/share/doc/musebridge/LICENSE',
      notice_file: '/usr/share/doc/musebridge/NOTICE',
      third_party_notices_file: '/usr/share/doc/musebridge/THIRD-PARTY-NOTICES.md'
    });
  });

  it('serves the offer on its own route', () => {
    expect(SOURCE_OFFER_ROUTE).toBe('/source');
  });
});

describe('source offer route', () => {
  let service: MarketplaceService | undefined;

  afterEach(async () => {
    if (!service) return;
    await service.close();
    service = undefined;
  });

  async function startService(options: { sourceRevision?: string; sourceVersion?: string }): Promise<string> {
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, ...options });
    await listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    return `http://127.0.0.1:${address.port}`;
  }

  it('serves the offer of the running build', async () => {
    const baseUrl = await startService({ sourceRevision: revision, sourceVersion: 'v0.1.0' });
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const offer = await response.json();
    expect(offer.revision).toBe(revision);
    expect(offer.source.release_tag).toBe('v0.1.0');
    expect(offer.license).toBe('AGPL-3.0-only');
  });

  it('serves an offer without a revision when the build carries none', async () => {
    const baseUrl = await startService({});
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`);
    expect(response.status).toBe(200);
    const offer = await response.json();
    expect(offer.revision).toBeNull();
    expect(offer.source.revision_archive_url).toBeNull();
  });

  it('rejects other methods on the offer route', async () => {
    const baseUrl = await startService({});
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    await response.text();
  });
});
