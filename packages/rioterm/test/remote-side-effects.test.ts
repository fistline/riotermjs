// @vitest-environment happy-dom
//
// A9: a remote view has no side effects of its own. Clipboard writes and
// opening links leave only through host callbacks (onCopy, onLink); the
// sources of the remote path never reach for the browser's clipboard or
// windows.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mountRemote } from '../src/remote-entry.js';
import { installRecordingContext } from './canvas-context.js';
import { wireFrame } from './wire-frames.js';

// Node paths: under happy-dom the global URL is the DOM's.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const src = (file: string) => readFileSync(join(SRC, file), 'utf8');
const FORBIDDEN = ['navigator.clipboard', 'window.open'];

/**
 * Every module the remote entry loads at run time: relative imports and
 * re-exports, minus `import type` / `export type` (erased at build). With
 * `types`, the type-only edges too: what its .d.ts build has to read.
 */
function remoteGraph(types = false, from = 'remote-entry.ts'): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of src(file).matchAll(/^(import|export)(\s+type)?\b[^;]*?from\s+'\.\/([\w-]+)\.js'/gms)) {
      if (types || !m[2]) visit(`${m[3]}.ts`);
    }
  };
  visit(from);
  return [...seen].sort();
}

describe('remote path side effects (A9)', () => {
  it('no source of the remote path uses navigator.clipboard or window.open', () => {
    const named = ['remote.ts', 'remote-dom.ts', 'input.ts', 'canvas.ts', 'a11y.ts'];
    const graph = remoteGraph();
    // The walk found the named files (it is not vacuous) and never the wasm side.
    expect(graph).toEqual(expect.arrayContaining([...named, 'wire.ts']));
    expect(graph).not.toContain('core.ts');
    expect(graph).not.toContain('dom.ts');
    for (const file of new Set([...named, ...graph])) {
      const text = src(file);
      for (const word of FORBIDDEN) expect(text.includes(word), `${file} uses ${word}`).toBe(false);
    }
    // Positive control: the check does see the wasm path's own clipboard use.
    expect(src('dom.ts').includes('navigator.clipboard')).toBe(true);
  });

  it('even type-only imports stay off core.ts, so the .d.ts builds without wasm/', () => {
    const graph = remoteGraph(true);
    expect(graph).toEqual(expect.arrayContaining(['canvas.ts', 'overlay.ts', 'wire.ts']));
    for (const wasmSide of ['core.ts', 'predict.ts', 'dom.ts', 'keys.ts']) expect(graph).not.toContain(wasmSide);
    // Positive control: type-only edges are followed (predict.ts names core.ts's Terminal).
    expect(remoteGraph(true, 'predict.ts')).toContain('core.ts');
    expect(remoteGraph(false, 'predict.ts')).not.toContain('core.ts');
  });

  describe('copy without a host callback', () => {
    afterEach(() => vi.restoreAllMocks());

    it('copySelection() and the copy shortcut do nothing and report false', () => {
      installRecordingContext();
      const writeText = vi.fn(async () => {});
      Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText }, configurable: true });
      const parent = document.createElement('div');
      document.body.appendChild(parent);
      const h = mountRemote(parent, { cols: 10, rows: 2, autoFocus: false });
      h.apply(wireFrame('snapshot', { cols: 10, rows: 2, lines: [{ y: 0, runs: [{ x: 0, text: 'hello' }] }] }));
      h.selectAll();
      expect(h.getSelection()).toBe('hello\n');
      expect(h.copySelection()).toBe(false);
      const ta = parent.querySelector('textarea')!;
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
      expect(writeText).not.toHaveBeenCalled();
      h.dispose();
      parent.remove();
    });
  });
});
