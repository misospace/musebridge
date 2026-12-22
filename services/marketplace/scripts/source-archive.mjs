// Shared rules for the AGPL source offer and the commit archive it names.
import { createGunzip } from 'node:zlib';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const SOURCE_REPOSITORY_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const SOURCE_REVISION_PATTERN = /^[0-9a-f]{40}$/;

const GZIP_MAGIC_BYTES = [0x1f, 0x8b];
const TAR_BLOCK_BYTES = 512;
const TAR_MAGIC_OFFSET = 257;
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

// The offer promises free access to the source at the commit archive: a typo, a private
// repository, a missing commit, or a response that stops after its first bytes must all fail the
// check, so the whole response is read and the gzip and tar structure inside it are verified.
export async function assertRevisionArchiveIsPublic(url, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let archive;
  try {
    archive = await readArchiveOutcome(url, fetchImpl, controller.signal);
  } catch (error) {
    throw new Error(`the source archive at ${url} could not be fetched: ${describeCause(error, timedOut, timeoutMs)}`);
  } finally {
    clearTimeout(timer);
  }

  if (archive.status !== 200) {
    throw new Error(`the source archive at ${url} answered with status ${archive.status}`);
  }
  if (archive.state === 'not-gzip') {
    throw new Error(`the source archive at ${url} did not answer with a gzip archive`);
  }
  if (archive.state === 'incomplete') {
    throw new Error(`the source archive at ${url} did not answer with a complete gzip archive`);
  }
  if (archive.state === 'not-tar') {
    throw new Error(`the source archive at ${url} did not answer with a tar archive`);
  }
}

async function readArchiveOutcome(url, fetchImpl, signal) {
  const response = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal });
  if (response.status !== 200) {
    await cancelBody(response);
    return { status: response.status, state: 'unexpected-status' };
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return { status: 200, state: 'not-gzip' };

  let prefix = Buffer.alloc(0);
  while (prefix.length < GZIP_MAGIC_BYTES.length) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value?.byteLength > 0) prefix = Buffer.concat([prefix, Buffer.from(chunk.value)]);
  }
  if (!hasGzipMagic(prefix)) {
    await cancelReader(reader);
    return { status: 200, state: 'not-gzip' };
  }

  const gunzip = createGunzip();
  const tar = new TarStructureCheck();
  try {
    await pipeline(streamChunks(reader, prefix), gunzip, tar);
  } catch (error) {
    if (error instanceof TarValidationError) return { status: 200, state: 'not-tar' };
    if (isGzipIntegrityError(error)) return { status: 200, state: 'incomplete' };
    throw error;
  }
  return { status: 200, state: 'gzip-tar' };
}

async function* streamChunks(reader, prefix) {
  try {
    yield prefix;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      if (chunk.value?.byteLength > 0) yield Buffer.from(chunk.value.buffer, chunk.value.byteOffset, chunk.value.byteLength);
    }
  } finally {
    await cancelReader(reader);
  }
}

class TarValidationError extends Error {}

// The decompressed stream has to be a tar archive an extracting reader can walk: ustar headers
// with matching checksums, block-aligned entry data, and an end-of-archive marker of two zero blocks.
class TarStructureCheck extends Writable {
  #pending = Buffer.alloc(0);
  #inEntryData = false;
  #entryBytesLeft = 0;
  #entries = 0;
  #zeroBlocks = 0;
  #ended = false;
  #totalBytes = 0;

  _write(chunk, encoding, callback) {
    try {
      this.#consume(chunk);
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _final(callback) {
    try {
      this.#finish();
      callback();
    } catch (error) {
      callback(error);
    }
  }

  #consume(chunk) {
    this.#totalBytes += chunk.length;
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    for (;;) {
      if (this.#inEntryData) {
        const taken = Math.min(this.#entryBytesLeft, this.#pending.length);
        this.#pending = this.#pending.subarray(taken);
        this.#entryBytesLeft -= taken;
        if (this.#entryBytesLeft > 0) return;
        this.#inEntryData = false;
        continue;
      }
      if (this.#pending.length < TAR_BLOCK_BYTES) return;
      const block = this.#pending.subarray(0, TAR_BLOCK_BYTES);
      this.#pending = this.#pending.subarray(TAR_BLOCK_BYTES);
      if (isZeroBlock(block)) {
        this.#zeroBlocks += 1;
        if (this.#zeroBlocks >= 2) this.#ended = true;
        continue;
      }
      if (this.#ended) {
        throw new TarValidationError('the tar archive carries content after its end-of-archive marker');
      }
      if (this.#zeroBlocks > 0) {
        throw new TarValidationError('the tar archive carries a zero block that is not part of the end-of-archive marker');
      }
      const entryBytes = readEntrySize(block);
      this.#entries += 1;
      this.#entryBytesLeft = Math.ceil(entryBytes / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
      this.#inEntryData = this.#entryBytesLeft > 0;
    }
  }

  #finish() {
    if (this.#totalBytes % TAR_BLOCK_BYTES !== 0) {
      throw new TarValidationError('the tar archive is not block aligned');
    }
    if (this.#inEntryData) {
      throw new TarValidationError('the tar archive ends inside an entry');
    }
    if (this.#entries === 0) {
      throw new TarValidationError('the tar archive holds no entries');
    }
    if (!this.#ended) {
      throw new TarValidationError(
        this.#zeroBlocks > 0
          ? 'the tar archive ends with a single zero block; the end-of-archive marker requires two'
          : 'the tar archive carries no end-of-archive marker',
      );
    }
  }
}

function readEntrySize(block) {
  if (block.subarray(TAR_MAGIC_OFFSET, TAR_MAGIC_OFFSET + 5).toString('latin1') !== 'ustar') {
    throw new TarValidationError('a tar header does not carry the ustar magic');
  }
  const size = parseOctalField(block.subarray(124, 136));
  if (size === null) {
    throw new TarValidationError('a tar header carries an unreadable size');
  }
  const storedChecksum = parseOctalField(block.subarray(148, 156));
  if (storedChecksum === null) {
    throw new TarValidationError('a tar header carries an unreadable checksum');
  }
  const checksummed = Buffer.from(block);
  checksummed.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of checksummed) sum += byte;
  if (sum !== storedChecksum) {
    throw new TarValidationError('a tar header checksum does not match its content');
  }
  return size;
}

function parseOctalField(field) {
  const text = field.toString('latin1').replace(/[\0 ]/g, '');
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  return Number.parseInt(text, 8);
}

function isZeroBlock(block) {
  return block.every((byte) => byte === 0);
}

async function cancelBody(response) {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // A body that refuses the cancel is already gone.
  }
}

async function cancelReader(reader) {
  try {
    await reader.cancel();
  } catch {
    // A reader that refuses the cancel is already gone.
  }
}

function hasGzipMagic(prefix) {
  return prefix.length >= GZIP_MAGIC_BYTES.length && GZIP_MAGIC_BYTES.every((byte, index) => prefix[index] === byte);
}

// zlib reports a truncated or damaged gzip stream with its own Z_ codes; anything else arriving
// from the stream is a fetch failure the caller describes with its cause.
function isGzipIntegrityError(error) {
  if (!(error instanceof Error)) return false;
  const code = error.code;
  return typeof code === 'string' && code.startsWith('Z_');
}

function describeCause(error, timedOut, timeoutMs) {
  if (timedOut) return `the request timed out after ${timeoutMs}ms`;
  return error instanceof Error ? error.message : String(error);
}
