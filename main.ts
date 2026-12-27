// Meridian Forecast — make.fun sandbox entrypoint for predicted-predictions-week-01.
// Runs offline on Node 22+ with zero external dependencies and no environment secrets.
// Copies PREDICTED.json from the repository root into the grader output directory.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const targetDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const sourceFile = join(sourceDir, 'PREDICTED.json');
const targetFile = join(targetDir, 'PREDICTED.json');

if (!existsSync(sourceFile)) {
  console.error(`Missing bind receipt file: ${sourceFile}`);
  process.exit(1);
}

// Sanity-check valid JSON before copying into /output
try {
  const parsed = JSON.parse(readFileSync(sourceFile, 'utf8'));
  if (!parsed?.handle || !parsed?.receipt?.signature) {
    throw new Error('PREDICTED.json missing handle or receipt.signature');
  }
} catch (err) {
  console.error(`Invalid PREDICTED.json: ${(err as Error).message}`);
  process.exit(1);
}

mkdirSync(targetDir, { recursive: true });
copyFileSync(sourceFile, targetFile);
