// Build check: `rioterm/remote` must not load the wasm core. Run after
// `npm run build -w rioterm`:
//
//   node scripts/check-remote-no-wasm.mjs
//
// Follows dist/remote-entry.js through every relative import (static,
// side-effect and dynamic) and fails when a reached file names librio_wasm
// or a .wasm file, or when its source map lists src/core.ts or anything
// under wasm/. A missing dist or source map is "unable to verify" (exit 2),
// never a pass. The declarations (dist/remote-entry.d.ts and the .d.ts
// chunks it imports) must not name the wasm glue either: a consumer
// without wasm/ has to typecheck them. Building them without wasm/ is
// scripts/check-remote-types-standalone.mjs.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'packages/rioterm/dist');
const entry = join(dist, 'remote-entry.js');

if (!existsSync(entry)) {
  console.error(`unable to verify: ${relative(root, entry)} is missing (run: npm run build -w rioterm)`);
  process.exit(2);
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;
const WASM_TEXT = /librio_wasm|\.wasm\b/;
const WASM_SOURCE = /(^|\/)src\/core\.ts$|(^|\/)wasm(-node)?\//;

const problems = [];
const seen = new Set();
const queue = [entry];
while (queue.length) {
  const file = queue.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  const name = relative(root, file);
  if (!existsSync(file)) {
    problems.push(`${name}: imported but missing`);
    continue;
  }
  const text = readFileSync(file, 'utf8');
  if (WASM_TEXT.test(text)) problems.push(`${name}: refers to the wasm core (${text.match(WASM_TEXT)[0]})`);
  const mapFile = `${file}.map`;
  if (!existsSync(mapFile)) {
    console.error(`unable to verify: ${relative(root, mapFile)} is missing (sourcemap: true in tsup.config.ts)`);
    process.exit(2);
  }
  const sources = JSON.parse(readFileSync(mapFile, 'utf8')).sources ?? [];
  for (const s of sources) if (WASM_SOURCE.test(s)) problems.push(`${name}: bundles ${s}`);
  for (const m of text.matchAll(IMPORT)) {
    const target = resolve(dirname(file), m[1]);
    // Outside dist/ is a shipped file such as ../wasm/librio_wasm.js: report, do not follow.
    if (relative(dist, target).startsWith('..')) problems.push(`${name}: imports ${relative(root, target)}`);
    else queue.push(target);
  }
}

const files = [...seen].map((f) => relative(dist, f)).sort();
if (problems.length) {
  console.error(`FAIL: rioterm/remote reaches the wasm core\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`OK: rioterm/remote loads ${files.length} file(s) without the wasm core: ${files.join(', ')}`);

// Declarations: the same walk over .d.ts imports (no source maps there).
const dtsSeen = new Set();
const dtsQueue = [join(dist, 'remote-entry.d.ts')];
while (dtsQueue.length) {
  const file = dtsQueue.pop();
  if (dtsSeen.has(file)) continue;
  dtsSeen.add(file);
  if (!existsSync(file)) {
    console.error(`unable to verify: ${relative(root, file)} is missing`);
    process.exit(2);
  }
  const text = readFileSync(file, 'utf8');
  if (WASM_TEXT.test(text)) problems.push(`${relative(root, file)}: refers to the wasm core (${text.match(WASM_TEXT)[0]})`);
  for (const m of text.matchAll(IMPORT)) {
    const target = resolve(dirname(file), m[1].replace(/\.js$/, '.d.ts'));
    if (relative(dist, target).startsWith('..')) problems.push(`${relative(root, file)}: imports ${relative(root, target)}`);
    else dtsQueue.push(target);
  }
}
if (problems.length) {
  console.error(`FAIL: rioterm/remote declarations reach the wasm core\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`OK: its declarations (${[...dtsSeen].map((f) => relative(dist, f)).sort().join(', ')}) do not name the wasm core`);
