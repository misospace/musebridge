import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';

const fixtureNames = [
  'results-normal.html', 'results-multi-currency.html', 'results-vehicle.html', 'results-sponsored.html',
  'results-missing-price.html', 'results-sold-pending.html', 'results-duplicate.html', 'results-malformed.html',
  'results-all-malformed.html', 'results-ambiguous-price.html', 'no-results.html', 'layout-changed.html', 'login.html', 'checkpoint.html',
  'captcha.html', 'captcha-phrase-split.html', 'rate-limited.html', 'no-listings-calgary.html', 'no-listings-delayed.html', 'browse-nested.html'
] as const;
export type FixtureName = typeof fixtureNames[number];
const fixtures = new Map<FixtureName, string>(fixtureNames.map((name) => [
  name,
  readFileSync(new URL(`../fixtures/facebook-marketplace/${name}`, import.meta.url), 'utf8')
]));

// A synthetic status response for the search/item navigation route, used to exercise navigation
// handling (for example an HTTP 429) before any body is parsed. `retryAfter` is sent verbatim so a
// test can pin a valid, invalid, or absent Retry-After hint.
type StatusRoute = { status: number; body: string; retryAfter?: string };

export type SyntheticServer = {
  server: Server;
  origin: string;
  requests: string[];
  configure(probeFile: FixtureName, searchFile: FixtureName, hangSearch?: boolean, probeHtml?: string): void;
  configureItem(fixtureFile: string, hang?: boolean): void;
  serveSearchStatus(status: number, options?: { body?: string; retryAfter?: string }): void;
  serveItemStatus(status: number, options?: { body?: string; retryAfter?: string }): void;
  close(): Promise<void>;
};

let activeSynthetic: SyntheticServer | undefined;

export async function startSyntheticServer(): Promise<SyntheticServer> {
  const requests: string[] = [];
  let probeFile: FixtureName = 'results-normal.html';
  let probeHtml: string | undefined;
  let searchFile: FixtureName = 'results-normal.html';
  let hangSearch = false;
  let searchStatusRoute: StatusRoute | undefined;
  let itemHtml: string | undefined;
  let hangItem = false;
  let itemStatusRoute: StatusRoute | undefined;
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push(request.url ?? pathname);
    if (hangSearch && /^\/marketplace\/[^/]+\/search\/$/.test(pathname)) return;
    if (hangItem && /^\/marketplace\/item\/[^/]+\/$/.test(pathname)) return;
    const writeHtml = (status: number, body: string, retryAfter?: string): void => {
      const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      if (retryAfter !== undefined) headers['retry-after'] = retryAfter;
      response.writeHead(status, headers);
      response.end(body);
    };
    if (pathname === '/marketplace/') {
      writeHtml(200, probeHtml ?? fixtures.get(probeFile) ?? '');
      return;
    }
    if (/^\/marketplace\/[^/]+\/search\/$/.test(pathname)) {
      if (searchStatusRoute) writeHtml(searchStatusRoute.status, searchStatusRoute.body, searchStatusRoute.retryAfter);
      else writeHtml(200, fixtures.get(searchFile) ?? '');
      return;
    }
    if (/^\/marketplace\/item\/[^/]+\/$/.test(pathname)) {
      if (itemStatusRoute) writeHtml(itemStatusRoute.status, itemStatusRoute.body, itemStatusRoute.retryAfter);
      else if (itemHtml !== undefined) writeHtml(200, itemHtml);
      else response.writeHead(404, { 'content-type': 'text/plain' }).end('missing synthetic route');
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' }).end('missing synthetic route');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  const synthetic: SyntheticServer = {
    server,
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    configure: (nextProbeFile, nextSearchFile, nextHangSearch = false, nextProbeHtml) => {
      probeFile = nextProbeFile;
      probeHtml = nextProbeHtml;
      searchFile = nextSearchFile;
      hangSearch = nextHangSearch;
      searchStatusRoute = undefined;
      requests.length = 0;
    },
    configureItem: (fixtureFile, nextHang = false) => {
      itemHtml = readFileSync(new URL(`../fixtures/facebook-marketplace/${fixtureFile}`, import.meta.url), 'utf8');
      hangItem = nextHang;
      itemStatusRoute = undefined;
      requests.length = 0;
    },
    serveSearchStatus: (status, options = {}) => {
      searchStatusRoute = { status, body: options.body ?? '', ...(options.retryAfter !== undefined ? { retryAfter: options.retryAfter } : {}) };
      hangSearch = false;
      requests.length = 0;
    },
    serveItemStatus: (status, options = {}) => {
      itemStatusRoute = { status, body: options.body ?? '', ...(options.retryAfter !== undefined ? { retryAfter: options.retryAfter } : {}) };
      hangItem = false;
      requests.length = 0;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
  activeSynthetic = synthetic;
  return synthetic;
}

export function waitForRequest(pathPrefix: string): Promise<void> {
  if (!activeSynthetic) return Promise.reject(new Error('Synthetic server has not started'));
  if (activeSynthetic.requests.some((request) => request.startsWith(pathPrefix))) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`Timed out waiting for synthetic request ${pathPrefix}`));
    }, 5_000);
    const poll = setInterval(() => {
      if (activeSynthetic?.requests.some((request) => request.startsWith(pathPrefix))) {
        clearTimeout(timeout);
        clearInterval(poll);
        resolve();
      }
    }, 10);
  });
}
