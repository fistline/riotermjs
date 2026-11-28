// Renderers must load without the wasm core, so a non-wasm source (a
// remote screen) can drive them. Guard the import graph statically.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

/** Value imports (type-only imports are erased and do not count). */
function valueImports(file: string): string[] {
  const text = readFileSync(join(src, file), 'utf8');
  return [...text.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
}

function closure(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const spec of valueImports(file)) {
    if (spec.startsWith('./')) closure(spec.slice(2).replace(/\.js$/, '.ts'), seen);
    else seen.add(spec);
  }
  return seen;
}

describe('renderer boundary', () => {
  for (const entry of ['canvas.ts', 'dom-renderer.ts', 'theme.ts', 'cells.ts', 'input.ts', 'remote.ts', 'remote-dom.ts', 'remote-entry.ts']) {
    it(`${entry} does not pull in the wasm core`, () => {
      const deps = [...closure(entry)];
      expect(deps).not.toContain('core.ts');
      expect(deps.some((d) => d.includes('wasm'))).toBe(false);
    });
  }
});
