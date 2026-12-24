// @vitest-environment happy-dom
//
// Glyph atlas: a glyph is rasterised once per (text, style, colour, width)
// and later frames copy it; the atlas starts over when font, dpr or theme
// change. Widths are the VT's (wide = 2 cells); nothing re-measures cells.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CanvasRenderer, GlyphAtlas, RemoteScreen } from '../src/remote-entry.js';
import { RecordingContext, installRecordingContext, type DrawCall } from './canvas-context.js';
import { cursorAt, wireFrame, type LooseLine } from './wire-frames.js';

const cursor = { ...cursorAt(), visible: false };
const snap = (lines: LooseLine[], cols = 10, rows = 2) => wireFrame('snapshot', { cols, rows, cursor, lines });
const run = (x: number, text: string, extra: Record<string, unknown> = {}) => ({
  x,
  text,
  widths: [...text].map((c) => (/[한🚀日]/u.test(c) ? 2 : 1)),
  ...extra,
});

// Calls on the renderer's band canvases vs on atlas pages.
const onScreen = (c: DrawCall) => !!c.canvas && c.canvas.parentElement !== null && c.canvas.style.display !== 'none';
const on = (calls: DrawCall[], _canvas: HTMLCanvasElement, op: DrawCall['op']) =>
  calls.filter((c) => c.op === op && onScreen(c));
const offMain = (calls: DrawCall[], _canvas: HTMLCanvasElement, op: DrawCall['op']) =>
  calls.filter((c) => c.op === op && !onScreen(c));

/** Copies whose page was already dropped when they were drawn. */
let drawnFromEmptyPage = 0;
const drawImage = RecordingContext.prototype.drawImage;
RecordingContext.prototype.drawImage = function (this: RecordingContext, ...a: unknown[]) {
  if ((a[0] as HTMLCanvasElement).width === 0) drawnFromEmptyPage++;
  drawImage.apply(this, a);
};

let disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

function setup(lines: LooseLine[], cols = 10, rows = 2, glyphCache: 'runs' | 'runs-atlas' | 'atlas' | 'off' = 'atlas') {
  const ctx = installRecordingContext();
  const s = new RemoteScreen(cols, rows);
  const r = new CanvasRenderer(s, { glyphCache });
  disposers.push(() => r.dispose());
  s.apply(snap(lines, cols, rows));
  return { ctx, s, r };
}

describe("glyph atlas (glyphCache: 'atlas')", () => {
  it('rasterises each glyph once; a second full repaint only copies', () => {
    const { ctx, r } = setup([{ y: 0, runs: [run(0, 'abab')] }, { y: 1, runs: [run(0, 'ba')] }]);
    r.render();
    const first = ctx.take();
    // Two distinct glyphs (a, b) in one colour: two rasterisations on atlas pages.
    expect(offMain(first, r.canvas, 'fillText').map((c) => c.args[0])).toEqual(['a', 'b']);
    expect(on(first, r.canvas, 'fillText')).toEqual([]);
    expect(on(first, r.canvas, 'drawImage')).toHaveLength(6);
    r.invalidate();
    r.render();
    const second = ctx.take();
    expect(second.filter((c) => c.op === 'fillText')).toEqual([]);
    expect(on(second, r.canvas, 'drawImage')).toHaveLength(6);
    expect(r.atlasStats()).toMatchObject({ entries: 2, misses: 2, hits: 10 });
  });

  it('keys by colour and style: same glyph in another colour or bold is a new entry', () => {
    const { r } = setup([
      { y: 0, runs: [run(0, 'aa'), run(2, 'a', { fg: 'ansi:1' }), run(3, 'a', { flags: 1 })] },
    ]);
    r.render();
    expect(r.atlasStats()!.entries).toBe(3);
  });

  it('wide glyphs and clusters are two-cell entries copied to two cells', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const { ctx, r } = setup([
      { y: 0, runs: [run(0, '한🚀'), { x: 4, text: family, widths: [2, 0, 0, 0, 0] }, run(6, 'e\u0301', { widths: [1, 0] })] },
    ]);
    const cw = r.cellWidth;
    r.render();
    const calls = ctx.take();
    const raster = offMain(calls, r.canvas, 'fillText');
    expect(raster.map((c) => c.args[0])).toEqual(['한', '🚀', family, 'e\u0301']);
    // Placed as on the canvas: the wide ones by size, letters squeezed to the cell.
    expect(raster.slice(0, 3).map((c) => c.args[3])).toEqual([undefined, undefined, undefined]);
    expect(raster[3].args[3]).toBe(cw);
    // Copies land on cells 0, 2, 4 (two wide) and 6.
    const copies = on(calls, r.canvas, 'drawImage');
    expect(copies.map((c) => [c.args[5], c.args[7]])).toEqual([
      [0, cw * 2],
      [cw * 2, cw * 2],
      [cw * 4, cw * 2],
      [cw * 6, cw],
    ]);
  });

  it('fits a wide glyph into its slot: a narrow one is centred, a wider one is made smaller', () => {
    const ctx = installRecordingContext();
    ctx.textWidth = (t, px) => (t === '한' ? 0.7 * px : t === '日' ? 2 * px : 0.6 * px);
    const s = new RemoteScreen(10, 1);
    const r = new CanvasRenderer(s, { glyphCache: 'atlas' });
    disposers.push(() => r.dispose());
    s.apply(snap([{ y: 0, runs: [run(0, '한日')] }], 10, 1));
    r.render();
    const raster = offMain(ctx.take(), r.canvas, 'fillText');
    const slot = r.cellWidth * 2;
    const [han, ri] = raster;
    expect(han.font).toMatch(/^16.8px /);
    expect(han.args[1]).toBeCloseTo((slot - 0.7 * 16.8) / 2, 5);
    expect(ri.font).toMatch(/^8px /);
    expect(ri.args[1]).toBe(slot); // its slot starts after the first one
  });

  it('a glyph is asked from the atlas when it is drawn: filling it up mid-row loses nothing', () => {
    const ctx = installRecordingContext();
    const s = new RemoteScreen(40, 1);
    const r = new CanvasRenderer(s, { glyphCache: 'atlas' });
    disposers.push(() => r.dispose());
    const opts = (r as unknown as { atlas: { opts: { pageSize: number; maxPages: number } } }).atlas.opts;
    Object.assign(opts, { pageSize: 64, maxPages: 1 });
    s.apply(snap([{ y: 0, runs: [run(0, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN')] }], 40, 1));
    r.render();
    // Every copy came from a page that still had its glyph (a dropped page is 0 px wide).
    const copies = on(ctx.take(), r.canvas, 'drawImage');
    expect(copies).toHaveLength(40);
    expect(r.atlasStats()!.resets).toBeGreaterThan(0);
    expect(drawnFromEmptyPage).toBe(0);
  });

  it('dims by alpha at copy time, not by a second entry', () => {
    const { ctx, r } = setup([{ y: 0, runs: [run(0, 'a'), run(1, 'a', { flags: 16 })] }]);
    r.render();
    const copies = on(ctx.take(), r.canvas, 'drawImage');
    expect(copies.map((c) => c.globalAlpha)).toEqual([1, 0.6]);
    expect(r.atlasStats()!.entries).toBe(1);
  });

  it('starts over when the font, theme or device pixel ratio changes', () => {
    const { r } = setup([{ y: 0, runs: [run(0, 'ab')] }]);
    r.render();
    expect(r.atlasStats()!.entries).toBe(2);
    r.setTheme({ ...r.theme, foreground: '#123456' });
    expect(r.atlasStats()!.entries).toBe(0);
    r.render();
    expect(r.atlasStats()!.entries).toBe(2);
    r.setFont({ fontSize: 20 });
    expect(r.atlasStats()!.entries).toBe(0);
    r.render();
    expect(r.atlasStats()!.misses).toBe(2);
    const before = globalThis.devicePixelRatio;
    Object.defineProperty(globalThis, 'devicePixelRatio', { value: 2, configurable: true });
    try {
      (r as unknown as { remeasure(): void }).remeasure();
      expect(r.atlasStats()!.entries).toBe(0);
      r.render();
      // Device-pixel slots: twice the CSS cell.
      expect(r.atlasStats()!.entries).toBe(2);
    } finally {
      Object.defineProperty(globalThis, 'devicePixelRatio', { value: before, configurable: true });
    }
  });

  it('a full atlas starts over instead of growing without bound', () => {
    installRecordingContext();
    const atlas = new GlyphAtlas({ cellWidth: 9, cellHeight: 17, baseline: 12, font: () => '10px x', pageSize: 20, maxPages: 1 });
    const a = atlas.glyph(97, 0, '#fff', false);
    atlas.glyph(98, 0, '#fff', false);
    expect(atlas.stats).toMatchObject({ entries: 2, resets: 0 });
    // Third narrow slot does not fit a 20px page (2 per shelf, 1 shelf).
    atlas.glyph(99, 0, '#fff', false);
    expect(atlas.stats).toMatchObject({ entries: 1, resets: 1, pages: 1 });
    // 'a' was forgotten with the reset: asking again rasterises again.
    const again = atlas.glyph(97, 0, '#fff', false);
    expect(atlas.stats.misses).toBe(4);
    expect(again).not.toBe(a);
  });

  it("glyphCache: 'off' draws with fillText on the canvas", () => {
    const ctx = installRecordingContext();
    const s = new RemoteScreen(10, 1);
    const r = new CanvasRenderer(s, { glyphCache: 'off' });
    disposers.push(() => r.dispose());
    s.apply(snap([{ y: 0, runs: [run(0, 'ab')] }], 10, 1));
    r.render();
    const calls = ctx.take();
    expect(on(calls, r.canvas, 'fillText').map((c) => c.args[0])).toEqual(['a', 'b']);
    expect(calls.filter((c) => c.op === 'drawImage')).toEqual([]);
    expect(r.atlasStats()).toBeNull();
  });
});

describe("glyph runs (glyphCache: 'runs-atlas', and the 'runs' default)", () => {
  it('draws primary-font glyphs of one colour as one fillText, advance snapped to the cell', () => {
    const { ctx, r } = setup([{ y: 0, runs: [run(0, 'ab cd'), run(5, 'ef', { fg: 'ansi:1' })] }], 10, 1, 'runs-atlas');
    r.render();
    const texts = on(ctx.take(), r.canvas, 'fillText');
    expect(texts.map((c) => [c.args[0], c.args[1]])).toEqual([
      ['ab cd', 0],
      ['ef', r.cellWidth * 5],
    ]);
    // 8.4px advance in an 8px cell: 0.4px less per glyph.
    expect(texts[0].letterSpacing).toBe(`${r.cellWidth - 8.4}px`);
  });

  it('a fallback-face glyph breaks the run and comes from the atlas; wide and cluster too', () => {
    const ctx = installRecordingContext();
    // 'λ' measures wider than the primary advance: not the primary face.
    ctx.textWidth = (t) => (t === 'λ' ? 9.7 : 8.4);
    const s = new RemoteScreen(12, 1);
    const r = new CanvasRenderer(s, { glyphCache: 'runs-atlas' });
    disposers.push(() => r.dispose());
    s.apply(snap([{ y: 0, runs: [run(0, 'abλcd한'), { x: 8, text: 'e\u0301', widths: [1, 0] }] }], 12, 1));
    r.render();
    const calls = ctx.take();
    expect(on(calls, r.canvas, 'fillText').map((c) => c.args[0])).toEqual(['ab', 'cd']);
    expect(offMain(calls, r.canvas, 'fillText').map((c) => c.args[0])).toEqual(['λ', '한', 'e\u0301']);
    expect(on(calls, r.canvas, 'drawImage').map((c) => c.args[5])).toEqual([r.cellWidth * 2, r.cellWidth * 5, r.cellWidth * 8]);
    // Measured once per code point and face: a second frame measures nothing new.
    const measure = vi.spyOn(RecordingContext.prototype, 'measureText');
    r.invalidate();
    r.render();
    expect(measure).not.toHaveBeenCalled();
    measure.mockRestore();
  });

  it('without canvas letterSpacing (and a fractional advance) it falls back to one glyph per cell', () => {
    const ctx = installRecordingContext();
    const s = new RemoteScreen(10, 1);
    // Hide letterSpacing from the next contexts.
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...a: unknown[]) {
      const c = (getContext as unknown as (...x: unknown[]) => Record<string, unknown>).apply(this, a);
      delete c.letterSpacing;
      return c;
    } as unknown as HTMLCanvasElement['getContext'];
    const r = new CanvasRenderer(s, { glyphCache: 'runs-atlas' });
    disposers.push(() => r.dispose());
    s.apply(snap([{ y: 0, runs: [run(0, 'abc')] }], 10, 1));
    r.render();
    const calls = ctx.take();
    expect(on(calls, r.canvas, 'fillText')).toEqual([]);
    expect(on(calls, r.canvas, 'drawImage')).toHaveLength(3);
    HTMLCanvasElement.prototype.getContext = getContext;
  });

  it('selection and search colours split runs at their edges', () => {
    const { ctx, s, r } = setup([{ y: 0, runs: [run(0, 'abcdef')] }], 10, 1, 'runs-atlas');
    s.selectionBegin(0, 2);
    s.selectionUpdate(0, 3);
    r.render();
    expect(on(ctx.take(), r.canvas, 'fillText').map((c) => c.args[0])).toEqual(['ab', 'cd', 'ef']);
  });
});

describe('canvas bands', () => {
  it('splits the grid into bands; a row draws on its band, shifted by the band origin', () => {
    const ctx = installRecordingContext();
    const s = new RemoteScreen(10, 5);
    const r = new CanvasRenderer(s, { bandRows: 2 });
    disposers.push(() => r.dispose());
    expect(r.canvases).toHaveLength(3);
    expect(r.canvases.map((c) => c.height)).toEqual([2, 2, 1].map((n) => n * r.cellHeight));
    s.apply(snap([{ y: 3, runs: [run(0, 'x')] }], 10, 5));
    r.render();
    const calls = ctx.take().filter((c) => c.op === 'fillText' && c.args[0] === 'x');
    expect(calls.map((c) => c.canvas)).toEqual([r.canvases[1]]);
    // Grid coordinates (row 3) in a band whose origin is row 2.
    expect(calls[0].args[2]).toBeGreaterThan(3 * r.cellHeight);
    const band1 = r.canvases[1].getContext('2d') as unknown as { transform: number[] };
    expect(band1.transform).toEqual([1, 0, 0, 1, 0, -2 * r.cellHeight]);
    // One damaged row repaints on one band only.
    s.apply(wireFrame('damage', { seq: 2, cols: 10, rows: 5, cursor, lines: [{ y: 4, runs: [run(0, 'y')] }] }));
    r.render();
    const touched = new Set(ctx.take().filter((c) => c.op === 'fillRect').map((c) => c.canvas));
    expect([...touched]).toEqual([r.canvases[2]]);
  });

  it('bandRows: 0 keeps one canvas', () => {
    installRecordingContext();
    const r = new CanvasRenderer(new RemoteScreen(10, 30), { bandRows: 0 });
    disposers.push(() => r.dispose());
    expect(r.canvases).toHaveLength(1);
  });
});

describe("default glyph path ('runs')", () => {
  it('runs for primary-font glyphs, then the wide and cluster glyphs, no atlas', () => {
    const ctx = installRecordingContext();
    const s = new RemoteScreen(12, 1);
    const r = new CanvasRenderer(s);
    disposers.push(() => r.dispose());
    s.apply(snap([{ y: 0, runs: [run(0, 'ab한cd'), { x: 6, text: 'e\u0301', widths: [1, 0] }] }], 12, 1));
    r.render();
    const calls = ctx.take();
    expect(on(calls, r.canvas, 'fillText').map((c) => [c.args[0], c.letterSpacing])).toEqual([
      ['ab', `${r.cellWidth - 8.4}px`],
      ['cd', `${r.cellWidth - 8.4}px`],
      ['한', expect.any(String)],
      ['e\u0301', '0px'],
    ]);
    expect(calls.filter((c) => c.op === 'drawImage')).toEqual([]);
    expect(r.atlasStats()).toBeNull();
  });
});
