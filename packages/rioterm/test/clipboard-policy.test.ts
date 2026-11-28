// @vitest-environment happy-dom
//
// OSC 52 clipboard writes follow the embedder's policy.

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { open } from '../src/index.js';
import { ensureWasm } from './helpers.js';

beforeAll(ensureWasm);

const osc52 = `\x1b]52;c;${btoa('secret')}\x07`;

async function mount(clipboardWrite?: 'allow' | 'deny' | ((t: string) => void)) {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const writeText = vi.fn(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const handle = await open(parent, { renderer: 'dom', fit: false, autoFocus: false, clipboardWrite });
  return { handle, writeText, done: () => (handle.dispose(), parent.remove()) };
}

describe('clipboardWrite policy', () => {
  it('allow (default) writes the system clipboard', async () => {
    const m = await mount();
    m.handle.terminal.write(osc52);
    expect(m.writeText).toHaveBeenCalledWith('secret');
    m.done();
  });

  it('deny drops the write', async () => {
    const m = await mount('deny');
    m.handle.terminal.write(osc52);
    expect(m.writeText).not.toHaveBeenCalled();
    m.done();
  });

  it('a function receives the text instead of the clipboard', async () => {
    const seen: string[] = [];
    const m = await mount((t) => seen.push(t));
    m.handle.terminal.write(osc52);
    expect(seen).toEqual(['secret']);
    expect(m.writeText).not.toHaveBeenCalled();
    m.done();
  });
});
