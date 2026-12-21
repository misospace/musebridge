import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildSourceOffer, buildSourceOfferInstructions, SOURCE_OFFER_ROUTE } from '../src/source-offer.js';
import { createMarketplaceService, listen, type MarketplaceService } from '../src/service.js';

const revision = 'a'.repeat(40);
const repositoryUrl = 'https://github.com/misospace/musebridge';

describe('source offer', () => {
  it('names the exact revision and the immutable archive of that revision', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, repositoryUrl });
    expect(offer.service).toBe('marketplace-mcp');
    expect(offer.version).toBe('0.1.0');
    expect(offer.license).toBe('AGPL-3.0-only');
    expect(offer.revision).toBe(revision);
    expect(offer.source.repository).toBe(repositoryUrl);
    expect(offer.source.revision_archive_url).toBe(`${repositoryUrl}/archive/${revision}.tar.gz`);
    expect(offer.source.release_tag).toBeNull();
    expect(offer.source.release_source_url).toBeNull();
  });

  it('names the release source archive when the build carries a release tag', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: 'v0.1.0', repositoryUrl });
    expect(offer.source.release_tag).toBe('v0.1.0');
    expect(offer.source.release_source_url).toBe(
      `${repositoryUrl}/releases/download/v0.1.0/musebridge-v0.1.0-source.tar.gz`
    );
  });

  it('offers the configured fork repository rather than upstream', () => {
    const forkUrl = 'https://github.com/acme/musebridge-fork';
    const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: 'v0.1.0', repositoryUrl: forkUrl });
    expect(offer.source.repository).toBe(forkUrl);
    expect(offer.source.revision_archive_url).toBe(`${forkUrl}/archive/${revision}.tar.gz`);
    expect(offer.source.release_source_url).toBe(
      `${forkUrl}/releases/download/v0.1.0/musebridge-fork-v0.1.0-source.tar.gz`
    );
  });

  it('claims no source location when the deployment configures no repository', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: 'v0.1.0' });
    expect(offer.source.repository).toBeNull();
    expect(offer.source.revision_archive_url).toBeNull();
    expect(offer.source.release_source_url).toBeNull();
    expect(offer.revision).toBe(revision);
    expect(offer.statement).toContain('has not configured');
    expect(offer.statement).not.toContain('available at no charge');
  });

  it('claims no exact-build source when the build names no revision or release tag', () => {
    const offer = buildSourceOffer({ version: '0.1.0', repositoryUrl });
    expect(offer.source.repository).toBe(repositoryUrl);
    expect(offer.source.revision_archive_url).toBeNull();
    expect(offer.source.release_source_url).toBeNull();
    expect(offer.statement).not.toContain('available at no charge');
    expect(offer.statement).toContain('ask the operator');
  });

  it('promises the corresponding source only when it names an exact-build source URL', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, repositoryUrl });
    expect(offer.statement).toContain('available at no charge');
  });

  it('reports an unknown repository rather than echoing a value that is not one', () => {
    for (const candidate of [
      '',
      '   ',
      'http://github.com/misospace/musebridge',
      'https://gitlab.example.com/misospace/musebridge',
      'https://github.com/misospace/musebridge/',
      'https://github.com/misospace/musebridge/tree/main',
      'https://evil.example/misospace/musebridge',
      'https://github.com/misospace'
    ]) {
      const offer = buildSourceOffer({ version: '0.1.0', revision, repositoryUrl: candidate });
      expect(offer.source.repository, candidate).toBeNull();
      expect(offer.source.revision_archive_url, candidate).toBeNull();
    }
  });

  it('reports an unknown revision rather than echoing a value that is not one', () => {
    for (const candidate of ['', '   ', 'not-a-revision', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41)]) {
      const offer = buildSourceOffer({ version: '0.1.0', revision: candidate, repositoryUrl });
      expect(offer.revision).toBeNull();
      expect(offer.source.revision_archive_url).toBeNull();
    }
  });

  it('reports an unknown release tag rather than echoing a value that is not one', () => {
    for (const candidate of ['', 'main', 'v0.1', 'v0.1.0-rc1', '0.1.0']) {
      const offer = buildSourceOffer({ version: '0.1.0', revision, releaseTag: candidate, repositoryUrl });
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

  it('advertises the offer route in the MCP initialization instructions', () => {
    const offer = buildSourceOffer({ version: '0.1.0', revision, repositoryUrl });
    const instructions = buildSourceOfferInstructions(offer);
    expect(instructions).toContain(SOURCE_OFFER_ROUTE);
    expect(instructions).toContain(`${repositoryUrl}/archive/${revision}.tar.gz`);
  });

  it('asks for the operator source in the instructions when no exact-build source URL exists', () => {
    const instructions = buildSourceOfferInstructions(buildSourceOffer({ version: '0.1.0' }));
    expect(instructions).toContain(SOURCE_OFFER_ROUTE);
    expect(instructions).toContain('ask the operator');
    expect(instructions).not.toContain('available at no charge');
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

  async function startService(options: {
    sourceRevision?: string;
    sourceVersion?: string;
    sourceRepositoryUrl?: string;
  }): Promise<string> {
    service = createMarketplaceService({ host: '127.0.0.1', port: 0, adminPort: 0, ...options });
    await listen(service);
    const address = service.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    return `http://127.0.0.1:${address.port}`;
  }

  it('serves the offer of the running build', async () => {
    const baseUrl = await startService({
      sourceRevision: revision,
      sourceVersion: 'v0.1.0',
      sourceRepositoryUrl: repositoryUrl
    });
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const offer = await response.json();
    expect(offer.revision).toBe(revision);
    expect(offer.source.repository).toBe(repositoryUrl);
    expect(offer.source.revision_archive_url).toBe(`${repositoryUrl}/archive/${revision}.tar.gz`);
    expect(offer.source.release_tag).toBe('v0.1.0');
    expect(offer.license).toBe('AGPL-3.0-only');
  });

  it('serves an offer without a revision when the build carries none', async () => {
    const baseUrl = await startService({});
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`);
    expect(response.status).toBe(200);
    const offer = await response.json();
    expect(offer.revision).toBeNull();
    expect(offer.source.repository).toBeNull();
    expect(offer.source.revision_archive_url).toBeNull();
  });

  it('reads the source metadata from the environment when options carry none', async () => {
    process.env.SOURCE_REVISION = revision;
    process.env.SOURCE_REPOSITORY_URL = repositoryUrl;
    try {
      const baseUrl = await startService({});
      const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`);
      const offer = await response.json();
      expect(offer.revision).toBe(revision);
      expect(offer.source.repository).toBe(repositoryUrl);
    } finally {
      delete process.env.SOURCE_REVISION;
      delete process.env.SOURCE_REPOSITORY_URL;
    }
  });

  it('rejects other methods on the offer route', async () => {
    const baseUrl = await startService({});
    const response = await fetch(`${baseUrl}${SOURCE_OFFER_ROUTE}`, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    await response.text();
  });

  it('advertises the source route to a client during initialization', async () => {
    const baseUrl = await startService({
      sourceRevision: revision,
      sourceVersion: 'v0.1.0',
      sourceRepositoryUrl: repositoryUrl
    });
    const client = new Client({ name: 'source-offer-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    try {
      expect(client.getInstructions()).toContain(SOURCE_OFFER_ROUTE);
      expect(client.getInstructions()).toContain(`${repositoryUrl}/archive/${revision}.tar.gz`);
    } finally {
      await client.close();
    }
  });

  it('advertises the source route to a client of a build with no exact-build source URL', async () => {
    const baseUrl = await startService({});
    const client = new Client({ name: 'source-offer-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
    try {
      expect(client.getInstructions()).toContain(SOURCE_OFFER_ROUTE);
      expect(client.getInstructions()).toContain('ask the operator');
    } finally {
      await client.close();
    }
  });
});
