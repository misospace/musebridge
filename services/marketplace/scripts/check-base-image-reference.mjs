#!/usr/bin/env node
// Fails when the base image reference recorded in image-components.json no longer matches the
// digest-pinned base the Dockerfile builds from. The inventory sync also regenerates this record,
// but accuracy must not rest on that automation having run: this check gates every PR and push, so
// a base bump that leaves the record behind fails fast instead of shipping a stale record.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseImageReference } from './sync-image-inventories.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const serviceDir = join(scriptDir, '..');
const componentsPath = join(serviceDir, 'distribution', 'image-components.json');

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function main() {
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(componentsPath, 'utf8')).baseImage?.reference;
  } catch (error) {
    console.error(`error: could not read the base image record from ${componentsPath}: ${describe(error)}`);
    process.exit(1);
  }

  let dockerfileReference;
  try {
    dockerfileReference = baseImageReference();
  } catch (error) {
    console.error(`error: ${describe(error)}`);
    process.exit(1);
  }

  if (recorded !== dockerfileReference) {
    console.error(
      `error: image-components.json records the base image as ${JSON.stringify(recorded ?? null)}, ` +
        `but the Dockerfile pins ${dockerfileReference}. Update the record so it names the image the ` +
        `Dockerfile actually builds from.`
    );
    process.exit(1);
  }

  console.log(`the recorded base image matches the Dockerfile (${dockerfileReference})`);
}

main();
