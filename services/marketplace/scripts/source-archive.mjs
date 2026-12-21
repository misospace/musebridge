// Shared rules for the AGPL source offer and the commit archive it names.
export const SOURCE_REPOSITORY_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const SOURCE_REVISION_PATTERN = /^[0-9a-f]{40}$/;

const GZIP_MAGIC_BYTES = [0x1f, 0x8b];
const DEFAULT_TIMEOUT_MS = 30000;

export function sourceArchiveTarget(env) {
  const repository = String(env.SOURCE_REPOSITORY_URL ?? '').trim();
  if (!SOURCE_REPOSITORY_URL_PATTERN.test(repository)) {
    throw new Error('SOURCE_REPOSITORY_URL must be an https://github.com/<owner>/<repo> URL so the source offer resolves');
  }
  const revision = String(env.SOURCE_REVISION ?? '').trim();
  if (!SOURCE_REVISION_PATTERN.test(revision)) {
    throw new Error('SOURCE_REVISION must be 40 lowercase hexadecimal characters');
  }
  return { repository, revision };
}

export function revisionArchiveUrl(repository, revision) {
  return `${repository}/archive/${revision}.tar.gz`;
}

// The offer promises free access to the source at the commit archive, so that archive has to
// resolve for anyone: a typo, a private repository or a missing commit must fail the check.
export async function assertRevisionArchiveIsPublic(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let outcome;
  try {
    outcome = await readArchiveOutcome(url, fetchImpl, controller.signal);
  } catch (error) {
    throw new Error(`the source archive at ${url} could not be fetched: ${describeCause(error, timedOut, timeoutMs)}`);
  } finally {
    clearTimeout(timer);
  }

  if (outcome.status !== 200) {
    throw new Error(`the source archive at ${url} answered with status ${outcome.status}`);
  }
  if (!outcome.gzip) {
    throw new Error(`the source archive at ${url} did not answer with a gzip archive`);
  }
}

async function readArchiveOutcome(url, fetchImpl, signal) {
  const response = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal });
  if (response.status !== 200) {
    await cancelBody(response);
    return { status: response.status, gzip: false };
  }
  const prefix = await readPrefix(response);
  return { status: response.status, gzip: hasGzipMagic(prefix) };
}

async function readPrefix(response) {
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (length < GZIP_MAGIC_BYTES.length) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        length += value.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, length);
}

async function cancelBody(response) {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // A body that refuses the cancel is already gone.
  }
}

function hasGzipMagic(prefix) {
  return prefix.length >= GZIP_MAGIC_BYTES.length && GZIP_MAGIC_BYTES.every((byte, index) => prefix[index] === byte);
}

function describeCause(error, timedOut, timeoutMs) {
  if (timedOut) return `the request timed out after ${timeoutMs}ms`;
  return error instanceof Error ? error.message : String(error);
}
