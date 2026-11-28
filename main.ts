// Driver for the diff-faster v7 entry.
//
// The harness runs `node main.ts` on node22. It reads the cases out of
// /input/cases.json — a JSON array of { id, input } objects — answers
// every case with run() from solve.js, in the cases' order, and writes
// /output/answers.json, a JSON array with one answer per case. When the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR variables are set they stand in
// for /input and /output (handy for a local run outside a container).
// The output directory is created when it is missing, so a fresh
// worktree is enough to run against.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';

// Keep V8's incremental marking off for all of solve.js's work, the way
// the house baseline runs with --no-incremental-marking. The flags have
// to be set before solve.js is imported, so the import below is dynamic.
setFlagsFromString('--no-incremental-marking');

/** solve.js, imported by its URL (a .js module carries no types). */
const { run } = (await import(new URL('./solve.js', import.meta.url).href)) as {
  run: (input: unknown) => unknown;
};

const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

type Entry = { id: string; input: unknown };

const raw = readFileSync(join(inDir, 'cases.json'), 'utf8');
const entries = JSON.parse(raw) as Entry[];

const results: unknown[] = new Array(entries.length);
for (let i = 0; i < entries.length; i++) {
  results[i] = run(entries[i].input);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'answers.json'), JSON.stringify(results));
