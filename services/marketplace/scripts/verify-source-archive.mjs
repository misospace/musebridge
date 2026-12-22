#!/usr/bin/env node
// Verifies that the source archive the image offers is publicly available.
import { fileURLToPath } from 'node:url';
import { assertRevisionArchiveIsPublic, revisionArchiveUrl, sourceArchiveTarget } from './source-archive.mjs';

function reportFailure(error) {
  console.error(`FAIL source-archive-availability: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

async function verifyArchive() {
  const { repository, revision } = sourceArchiveTarget(process.env);
  await assertRevisionArchiveIsPublic(revisionArchiveUrl(repository, revision));
}

function main() {
  verifyArchive().then(() => console.log('PASS source-archive-availability')).catch(reportFailure);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
