// Build check: `rioterm/remote` builds, declarations included, from a clean
// checkout that has no generated wasm/ (the wasm glue is gitignored and
// built by scripts/build-wasm.mjs, which a remote-only embedder never runs).
//
//   node scripts/check-remote-types-standalone.mjs [rev]   # default HEAD
//
// Exports `rev` with `git archive` (what a fresh clone checks out: tracked
// files only, so no wasm/, wasm-node/ or dist/), links this checkout's
// node_modules, and runs
//
//   tsup src/remote-entry.ts --no-config --format esm --dts
//        --tsconfig tsconfig.remote.json
//
// with tsconfig.remote.json = {"extends":"./tsconfig.json","include":["src/remote-entry.ts"]}.
// Fails (1) when the build fails or the emitted .d.ts names the wasm glue;
// exits 2 (unable to verify) when node_modules or git is missing.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rev = process.argv[2] ?? 'HEAD';
const modules = join(root, 'node_modules');
if (!existsSync(join(modules, '.bin', 'tsup'))) {
  console.error('unable to verify: node_modules/.bin/tsup is missing (run npm ci)');
  process.exit(2);
}

const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'rioterm-remote-types-'));
try {
  const tar = execFileSync('git', ['-C', root, 'archive', '--format=tar', rev, 'package.json', 'packages/rioterm'], {
    maxBuffer: 1 << 28,
  });
  execFileSync('tar', ['-x', '-C', work], { input: tar });
  const pkg = join(work, 'packages/rioterm');
  if (existsSync(join(pkg, 'wasm'))) throw new Error('the archive contains wasm/: not a clean checkout');
  symlinkSync(modules, join(work, 'node_modules'));
  writeFileSync(join(pkg, 'tsconfig.remote.json'), '{"extends":"./tsconfig.json","include":["src/remote-entry.ts"]}\n');
  const out = join(work, 'out');
  const run = spawnSync(
    join(modules, '.bin', 'tsup'),
    ['src/remote-entry.ts', '--no-config', '--format', 'esm', '--dts', '--tsconfig', 'tsconfig.remote.json', '--out-dir', out],
    { cwd: pkg, encoding: 'utf8' },
  );
  if (run.status !== 0) {
    console.error(`FAIL: rioterm/remote does not build without wasm/ (${rev})\n${run.stdout}${run.stderr}`);
    process.exit(1);
  }
  const dts = readdirSync(out).filter((f) => f.endsWith('.d.ts'));
  if (!dts.includes('remote-entry.d.ts')) {
    console.error(`FAIL: no remote-entry.d.ts emitted (${dts.join(', ') || 'none'})`);
    process.exit(1);
  }
  const wasm = dts.filter((f) => /librio_wasm/.test(readFileSync(join(out, f), 'utf8')));
  if (wasm.length) {
    console.error(`FAIL: emitted declarations name the wasm glue: ${wasm.join(', ')}`);
    process.exit(1);
  }
  console.log(`OK: rioterm/remote (${rev}) builds js + d.ts without wasm/: ${readdirSync(out).sort().join(', ')}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
