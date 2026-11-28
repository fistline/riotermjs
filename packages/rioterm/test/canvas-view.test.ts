// @vitest-environment happy-dom
//
// CanvasRenderer view contract: hit-testing through a CSS scale (observer
// views), active/inactive cursor styles, pause/resume (no frames while
// hidden), host theme, and highlight spans from the source.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CanvasRenderer, RemoteScreen, defaultTheme, type WireCursorShape } from '../src/remote-entry.js';
import { installRecordingContext } from './canvas-context.js';
import { cursorAt, wireFrame } from './wire-frames.js';

const COLS = 20;
const ROWS = 4;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup(options: ConstructorParameters<typeof CanvasRenderer>[1] = {}, shape: WireCursorShape = 'block') {
  const ctx = installRecordingContext();
  const s = new RemoteScreen(COLS, ROWS);
  const r = new CanvasRenderer(s, options);
  cleanups.push(() => r.dispose());
  s.apply(wireFrame('snapshot', { cols: COLS, rows: ROWS, cursor: { ...cursorAt(), shape }, lines: [{ y: 0, runs: [{ x: 0, text: 'abc' }] }] }));
  return { ctx, s, r };
}

describe('CanvasRenderer view contract', () => {
  it('cellAt accounts for a CSS-scaled canvas (observer scale mode)', () => {
    const { r } = setup();
    const cw = r.cellWidth;
    const ch = r.cellHeight;
    // Rendered at half size, offset by (100, 50).
    r.element.getBoundingClientRect = () => ({ left: 100, top: 50, width: (COLS * cw) / 2, height: (ROWS * ch) / 2 }) as DOMRect;
    expect(r.cellAt(100 + (10 * cw) / 2 + 1, 50 + (3 * ch) / 2 + 1)).toMatchObject({ col: 10, row: 3 });
  });

  it('draws the active cursor style when focused and the inactive one when not', () => {
    // v1 frames always carry the VT's shape, and it wins over cursorStyle
    // (which still applies to sources without one, the wasm terminal).
    const { ctx, r } = setup({ cursorStyle: 'underline', cursorInactiveStyle: 'underline' }, 'bar');
    const cursorRects = () =>
      ctx.take().filter((c) => c.op.endsWith('Rect') && c.fillStyle === defaultTheme.cursor).map((c) => [c.op, c.args[2], c.args[3]]);
    r.render();
    expect(cursorRects()).toEqual([['fillRect', 2, r.cellHeight]]);
    r.setFocused(false);
    r.render();
    expect(cursorRects()).toEqual([['fillRect', r.cellWidth, 2]]);
  });

  it('pause schedules no frames; resume repaints every row once', () => {
    const { r, s } = setup();
    r.render();
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame');
    r.pause();
    s.apply(wireFrame('damage', { seq: 2, cols: COLS, rows: ROWS, lines: [{ y: 1, runs: [{ x: 0, text: 'x' }] }] }));
    r.schedule();
    expect(raf).not.toHaveBeenCalled();
    r.resume();
    expect(raf).toHaveBeenCalledTimes(1);
    raf.mockRestore();
    const rows: number[] = [];
    (r as unknown as { opts: { onPaint: (p: { rows: number }) => void } }).opts.onPaint = (p) => rows.push(p.rows);
    r.render();
    expect(rows).toEqual([ROWS]);
  });

  it('paints highlight spans the source reports (active hit in its own colours)', () => {
    const { ctx, s, r } = setup({ theme: { ...defaultTheme, searchMatchBackground: '#101010', searchActiveBackground: '#202020', searchActiveForeground: '#303030' } });
    (s as unknown as { decorations: (line: number) => unknown }).decorations = (line: number) =>
      line === 0 ? [{ start: 0, end: 0 }, { start: 2, end: 2, active: true }] : undefined;
    r.render();
    const calls = ctx.take();
    const bg = calls.filter((c) => c.op === 'fillRect' && ['#101010', '#202020'].includes(c.fillStyle)).map((c) => [c.fillStyle, c.args[0]]);
    expect(bg).toEqual([['#101010', 0], ['#202020', 2 * r.cellWidth]]);
    expect(calls.find((c) => c.op === 'fillText' && c.fillStyle === '#303030')?.args[0]).toBe('c');
  });

  it('a host theme repaints every row in the new colours', () => {
    const { ctx, r } = setup();
    r.render();
    ctx.take();
    r.setTheme({ ...defaultTheme, background: '#abcdef' });
    r.render();
    expect(ctx.take().filter((c) => c.op === 'fillRect' && c.fillStyle === '#abcdef')).toHaveLength(ROWS);
  });
});
