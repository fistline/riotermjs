// @vitest-environment happy-dom
//
// Where glyphs sit in their cells: the cell is whole device pixels on every
// display, glyphs of a fallback font fill their cells without one word
// getting several sizes, ink that leaves a row survives a repaint of its
// neighbour, and the composition text looks like the committed one.

import { afterEach, describe, expect, it } from 'vitest';

import { CanvasRenderer, RemoteScreen, mountRemote } from '../src/remote-entry.js';
import { installRecordingContext, type DrawCall, type RecordingContext } from './canvas-context.js';
import { cursorAt, wireFrame, type LooseLine } from './wire-frames.js';

const hidden = { ...cursorAt(), visible: false };
const wideChar = /[가-힣ㄱ-ㅎ一-龥]|\p{Emoji_Presentation}/u;
const run = (x: number, text: string) => ({ x, text, widths: [...text].map((c) => (/\p{Mn}/u.test(c) ? 0 : wideChar.test(c) ? 2 : 1)) });
const line = (y: number, text: string): LooseLine => ({ y, id: y, runs: text ? [run(0, text)] : [] });

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function dpr(value: number) {
  const before = globalThis.devicePixelRatio;
  Object.defineProperty(globalThis, 'devicePixelRatio', { value, configurable: true });
  cleanups.push(() => Object.defineProperty(globalThis, 'devicePixelRatio', { value: before, configurable: true }));
}

/** 14px text at line height 1.2: the primary font advances 0.6 em, East Asian glyphs 0.86 em. */
function fonts(ctx: RecordingContext) {
  ctx.textWidth = (t, px) => (/[①℃]/u.test(t) ? 0.9 : /[Жж]/u.test(t) ? 0.65 : wideChar.test(t) ? 0.86 * [...t].filter((c) => wideChar.test(c)).length : 0.6) * px;
  ctx.textInk = (t, px) => (/[ẤỖ]/u.test(t) ? [1.1 * px, 0] : /ฎ/u.test(t) ? [0.6 * px, 0.6 * px] : [0.73 * px, 0]);
}

function screen(rows: string[], cols = 12, options = {}) {
  const ctx = installRecordingContext();
  fonts(ctx);
  const source = new RemoteScreen(cols, rows.length);
  const r = new CanvasRenderer(source, { fontSize: 14, lineHeight: 1.2, ...options });
  cleanups.push(() => r.dispose());
  source.apply(wireFrame('snapshot', { cols, rows: rows.length, cursor: hidden, lines: rows.map((t, y) => line(y, t)) }));
  r.render();
  let seq = 1;
  const change = (y: number, t: string) => {
    ctx.take();
    source.apply(wireFrame('damage', { seq: ++seq, cols, rows: rows.length, cursor: hidden, lines: [line(y, t)] }));
    r.render();
    return texts(ctx.take());
  };
  return { ctx, r, source, change };
}
const texts = (calls: DrawCall[]) => calls.filter((c) => c.op === 'fillText');
const px = (c: DrawCall) => parseFloat(/([\d.]+)px/.exec(c.font)![1]);

describe('the cell', () => {
  it.each([
    [1, 8, 17],
    [1.25, 8.8, 16.8],
    [1.5, 13 / 1.5, 25 / 1.5],
    [2, 8.5, 17],
  ])('is whole device pixels at scale %s, next to the advance of the font (8.4)', (scale, width, height) => {
    dpr(scale);
    const { r } = screen(['']);
    expect(r.cellWidth).toBeCloseTo(width, 10);
    expect(r.cellHeight).toBeCloseTo(height, 10);
  });

  it('a width that holds exactly n fractional cells gives n columns', () => {
    dpr(1.25);
    const { r, source } = screen(['', '']);
    r.fit(880, 100); // 880 / 8.8 = 99.99999999999999
    expect(source.options.cols).toBe(100);
  });

  it('moving to a display with another scale fits the columns again', () => {
    dpr(2);
    const queries: EventTarget[] = [];
    const matchMedia = globalThis.matchMedia;
    globalThis.matchMedia = (() => queries[queries.push(new EventTarget()) - 1]) as unknown as typeof matchMedia;
    cleanups.push(() => void (globalThis.matchMedia = matchMedia));
    fonts(installRecordingContext());
    const parent = document.body.appendChild(document.createElement('div'));
    Object.defineProperty(parent, 'clientWidth', { value: 900 });
    Object.defineProperty(parent, 'clientHeight', { value: 200 });
    const cols: number[] = [];
    const h = mountRemote(parent, { fontSize: 14, lineHeight: 1.2, autoFocus: false, onResize: (c) => cols.push(c) });
    cleanups.push(() => (h.dispose(), parent.remove()));
    h.setFont({});
    expect(cols.at(-1)).toBe(105); // 900 / 8.5
    dpr(1);
    queries.at(-1)!.dispatchEvent(new Event('change'));
    expect(cols.at(-1)).toBe(112); // 900 / 8
  });
});

describe('fallback glyphs', () => {
  it('wide text grows to 1.2 times at most, is centred, and a run of it is one fillText', () => {
    const { r, ctx } = screen(['']);
    ctx.take();
    r.dispose();
    for (const lineHeight of [1.2, 1.5]) {
      const [han] = texts(screen(['한글'], 12, { lineHeight }).ctx.take());
      expect(han.args[0]).toBe('한글');
      expect(px(han)).toBe(16.8); // a taller row adds space, not size
      const width = 0.86 * 16.8;
      expect(han.args[1]).toBeCloseTo((16 - width) / 2, 5);
      expect(parseFloat(han.letterSpacing)).toBeCloseTo(16 - width, 5);
    }
  });

  it('a pair the font sets closer (kana kerning, fullwidth punctuation) is not joined', () => {
    const ctx = installRecordingContext();
    fonts(ctx);
    const plain = ctx.textWidth;
    ctx.textWidth = (t, px) => ([...t].length === 2 ? (t === '한글' ? 1.72 : 1.5) * px : plain(t, px));
    const source = new RemoteScreen(12, 1);
    const r = new CanvasRenderer(source, { fontSize: 14, lineHeight: 1.2 });
    cleanups.push(() => r.dispose());
    source.apply(wireFrame('snapshot', { cols: 12, rows: 1, cursor: hidden, lines: [line(0, '한글가나')] }));
    r.render();
    expect(texts(ctx.take()).map((c) => c.args[0])).toEqual(['한글', '가', '나']);
  });

  it('letters keep one size within a word; only the too wide ones are squeezed', () => {
    const calls = texts(screen(['aЖжb']).ctx.take());
    expect(calls.map((c) => [c.args[0], px(c), c.args[3]])).toEqual([
      ['a', 14, undefined],
      ['b', 14, undefined],
      ['Ж', 14, 8],
      ['ж', 14, 8],
    ]);
  });

  it('a one-cell symbol never grows: it uses a blank next cell, else it shrinks', () => {
    const [free] = texts(screen(['① ']).ctx.take());
    expect([px(free), free.args[1], free.args[3]]).toEqual([14, 0, undefined]);
    const beside = texts(screen(['①a']).ctx.take()).find((c) => c.args[0] === '①')!;
    expect(px(beside)).toBeCloseTo(8 / 0.9, 1);
  });
});

describe('ink that leaves its row', () => {
  it('a changed row with such ink repaints its neighbours, and an unpainted neighbour gets its ink back', () => {
    const { change } = screen(['one', 'two', 'three', 'Ấ', 'five']);
    // Row 2 has no such ink: alone, plus the ink row 3 has in it.
    expect(change(2, 'THREE').map((c) => c.args[0])).toEqual(['THREE', 'Ấ']);
    // The accent goes away: rows 2 and 4 are painted with row 3.
    expect(change(3, 'four').map((c) => c.args[0])).toEqual(['THREE', 'four', 'five']);
    expect(change(3, 'FOUR').map((c) => c.args[0])).toEqual(['FOUR']);
  });

  it.each(['e\u0302\u0301', '\u00c5\u0301'])('stacked marks (%s) count as such ink whatever the browser measures', (text) => {
    const { change } = screen(['one', text, 'three']);
    expect(change(1, 'two').map((c) => c.args[0])).toEqual(['one', 'two', 'three']);
  });

  it('lies under the cursor, also when it comes from another canvas', () => {
    const { ctx, r, source } = screen(['one', 'Ấ'], 12, { bandRows: 1 });
    ctx.take();
    source.apply(wireFrame('damage', { seq: 2, cols: 12, rows: 2, cursor: cursorAt(0, 0), lines: [] }));
    r.render();
    const calls = ctx.take();
    const copy = calls.findIndex((c) => c.op === 'drawImage' && c.canvas === r.canvases[0]);
    const block = calls.findIndex((c) => c.op === 'fillRect' && c.fillStyle === r.theme.cursor);
    expect(copy).toBeGreaterThan(-1);
    expect(block).toBeGreaterThan(copy);
  });

  it('crosses from one canvas to the next through a copy', () => {
    const { r, ctx, change } = screen(['one', 'two', 'Ấ', 'four'], 12, { bandRows: 2 });
    const copies = () => ctx.take().filter((c) => c.op === 'drawImage');
    const first = copies();
    expect(first.map((c) => c.canvas)).toEqual([r.canvases[0]]); // row 2's accent, into row 1
    expect(first[0].args[6]).toBe(1 * r.cellHeight);
    change(1, 'TWO'); // repainting row 1 alone brings it again
    r.invalidate();
    r.render();
    expect(copies()).toHaveLength(1);
  });
});

describe('box drawing and blocks', () => {
  it('are drawn on whole device pixels, edge to edge with the next cell and the next row', () => {
    dpr(1.25);
    const { ctx, r } = screen(['──', '██', '██']);
    const calls = ctx.take();
    expect(texts(calls)).toEqual([]);
    const rects = calls
      .filter((c) => c.op === 'fillRect' && c.fillStyle === r.theme.foreground)
      .map((c) => (c.args as number[]).map((v) => Math.round(v * 1.25 * 1e6) / 1e6));
    const [w, h] = [11, 21];
    expect(rects).toEqual([
      [5, 10, 6, 1], [0, 10, 6, 1], [w + 5, 10, 6, 1], [w, 10, 6, 1], // one shape per cell
      [0, h, w, h], [w, h, w, h],
      [0, 2 * h, w, h], [w, 2 * h, w, h],
    ]);
  });
});

describe('composition text', () => {
  it('is drawn like the same text in the grid', () => {
    const { ctx, r } = screen(['한a①b']);
    const pick = (c: DrawCall) => [c.args[0], c.args[1], c.args[2], c.font];
    const grid = texts(ctx.take()).map(pick).sort();
    const picture = r.paintText('한a①b', '#fff', '#000')!;
    expect(picture.style.width).toBe(`${5 * r.cellWidth}px`);
    expect(texts(ctx.take()).map(pick).sort()).toEqual(grid);
  });

  it('goes on in the rows below where the grid ends, and up from its last row', () => {
    const ctx = installRecordingContext();
    fonts(ctx);
    const parent = document.body.appendChild(document.createElement('div'));
    const h = mountRemote(parent, { cols: 6, rows: 4, fontSize: 14, lineHeight: 1.2, autoFocus: false });
    cleanups.push(() => (h.dispose(), parent.remove()));
    const ta = parent.querySelector('textarea')!;
    const { cellWidth: w, cellHeight: c } = h.renderer;
    const comp = (type: string, data: string) => ta.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { data }));
    const write = (row: number, text: string) => {
      h.apply(wireFrame('snapshot', { cols: 6, rows: 4, cursor: cursorAt(row, 3), lines: [] }));
      h.renderer.render();
      ctx.take();
      comp('compositionstart', '');
      comp('compositionupdate', text);
      const cells = texts(ctx.take()).map((d) => [d.args[0], Math.round(((d.args[1] as number) / w) * 2) / 2, Math.floor((d.args[2] as number) / c)]);
      const st = parent.querySelector<HTMLCanvasElement>('span > canvas')!.style;
      const out = { cells: cells.map(([t, x, y]) => [t, Math.floor(x as number), y]), left: parseFloat(st.left), top: parseFloat(st.top), caret: parseFloat(ta.style.top) };
      comp('compositionend', '');
      return out;
    };
    // Three columns left: the second character does not fit there.
    const three = [['가', 3, 0], ['나', 0, 1], ['다', 2, 1], ['라', 4, 1], ['마', 0, 2]];
    expect(write(0, '가나다라마')).toEqual({ cells: three, left: -3 * w, top: 0, caret: 2 * c });
    expect(write(3, '가나다라마')).toEqual({ cells: three, left: -3 * w, top: -2 * c, caret: 3 * c });
    expect(write(3, '가')).toMatchObject({ left: 0, top: 0, caret: 3 * c });
  });

  it('is drawn on a canvas in the document: WebKit hides user-installed fonts from a detached one', () => {
    const { ctx, r } = screen(['']);
    const parent = document.body.appendChild(document.createElement('div'));
    cleanups.push(() => parent.remove());
    parent.append(r.element);
    const attached: boolean[] = [];
    const proto = Object.getPrototypeOf(ctx) as RecordingContext;
    const fillText = proto.fillText;
    proto.fillText = function (...a: unknown[]) {
      attached.push(!!this.canvas?.isConnected);
      fillText.apply(this, a);
    };
    cleanups.push(() => void (proto.fillText = fillText));
    const picture = r.paintText('👍🏽한🇰🇷', '#fff', '#000')!;
    expect(attached).toEqual([true, true, true]);
    expect([picture.isConnected, picture.style.display, picture.style.width]).toEqual([false, '', `${6 * r.cellWidth}px`]);
  });

  it.each([1, 1.25, 1.5, 2])('a predicted caret is found again when the echo is painted (scale %s)', async (scale) => {
    dpr(scale);
    fonts(installRecordingContext());
    const parent = document.body.appendChild(document.createElement('div'));
    const h = mountRemote(parent, { cols: 80, rows: 2, fontSize: 14, lineHeight: 1.2, autoFocus: false });
    cleanups.push(() => (h.dispose(), parent.remove()));
    const ta = parent.querySelector('textarea')!;
    let seq = 1;
    const cursorTo = (col: number) => {
      h.apply(wireFrame('damage', { seq: ++seq, cols: 80, rows: 2, cursor: cursorAt(0, col), lines: [] }));
      h.renderer.render();
    };
    h.apply(wireFrame('snapshot', { cols: 80, rows: 2, lines: [] }));
    const lost: number[] = [];
    for (let col = 0; col < 60; col++) {
      cursorTo(col);
      for (const syllable of ['한', '글', '한']) {
        ta.value = syllable;
        ta.dispatchEvent(Object.assign(new Event('compositionend'), { data: syllable }));
        await Promise.resolve();
      }
      // The first echo: the caret stays at the last commit.
      cursorTo(col + 2);
      ta.value = '';
      cursorTo(col + 4);
      if (Math.round(parseFloat(ta.style.left) / h.renderer.cellWidth) !== col + 6) lost.push(col);
      cursorTo(col + 6);
      cursorTo(0);
    }
    expect(lost).toEqual([]);
  });
});
