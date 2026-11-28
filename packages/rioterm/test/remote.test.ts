// @vitest-environment happy-dom
//
// RemoteScreen: frames from a VT elsewhere become the packed cells the
// renderers already draw. Widths come from the VT; nothing is measured.

import { describe, expect, it } from 'vitest';

import {
  CELL_HAS_CLUSTER,
  CELL_WORDS,
  CanvasRenderer,
  COLOR_INDEXED,
  COLOR_RGB,
  RemoteScreen,
  STYLE_BOLD,
  STYLE_INVERSE,
  WIDE_SPACER,
  WIDE_WIDE,
  mountRemote,
  type PaintInfo,
  type WireFrame,
  type WireInput,
  type WireLine,
} from '../src/remote-entry.js';
import { installRecordingContext } from './canvas-context.js';

const cursor = (row: number, col: number) => ({ row, col, visible: true });

function snapshot(lines: WireLine[], extra: Partial<WireFrame> = {}): WireFrame {
  return { type: 'snapshot', seq: 1, cols: 10, rows: 4, cursor: cursor(0, 0), lines, ...extra } as WireFrame;
}

const cell = (snap: ReturnType<RemoteScreen['snapshot']>, row: number, col: number) =>
  Array.from(snap.cells.subarray((row * snap.cols + col) * CELL_WORDS, (row * snap.cols + col + 1) * CELL_WORDS));

describe('RemoteScreen', () => {
  it('packs wide, emoji and decomposed cells from the VT widths; cursor after 한🚀é is col 5', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(
      snapshot([{ y: 0, runs: [{ x: 0, text: '한🚀é', widths: [2, 2, 1, 0] }] }], {
        cursor: cursor(0, 5),
      }),
    );
    const snap = s.snapshot();
    expect(s.textRow(0)).toBe('한🚀é');
    expect((cell(snap, 0, 0)[0] >>> 21) & 3).toBe(WIDE_WIDE);
    expect((cell(snap, 0, 1)[0] >>> 21) & 3).toBe(WIDE_SPACER);
    expect(cell(snap, 0, 2)[0] & 0x1fffff).toBe(0x1f680);
    expect(cell(snap, 0, 4)[0] & CELL_HAS_CLUSTER).toBe(CELL_HAS_CLUSTER);
    expect(s.clusterText(0, 4)).toBe('é');
    expect([snap.cursorLine, snap.cursorCol]).toEqual([0, 5]);
  });

  it('joins ZWJ sequences by code-point widths or by grapheme widths', () => {
    const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
    const s = new RemoteScreen(10, 4);
    s.apply(
      snapshot([
        { y: 0, runs: [{ x: 0, text: family + '|', widths: [2, 0, 0, 0, 0, 1] }] },
        { y: 1, runs: [{ x: 0, text: family + '|', widths: [2, 1] }] },
      ]),
    );
    for (const row of [0, 1]) {
      expect(s.clusterText(row, 0)).toBe(family);
      expect(s.textRow(row)).toBe(family + '|');
    }
  });

  it('maps colours and attributes', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(
      snapshot([{ y: 0, runs: [{ x: 1, text: 'ab', widths: [1, 1], fg: 'ansi:1', bg: '#0180ff', flags: 1 | 8 }] }]),
    );
    const c = cell(s.snapshot(), 0, 1);
    expect(c[1]).toBe((COLOR_INDEXED << 24) | 1);
    expect(c[2]).toBe(((COLOR_RGB << 24) | 0x0180ff) >>> 0);
    expect(c[3]).toBe(STYLE_BOLD | STYLE_INVERSE);
  });

  it('a damage frame dirties only its rows; a seq gap asks for a resync', () => {
    const s = new RemoteScreen(10, 4);
    let resyncs = 0;
    s.onResync(() => resyncs++);
    s.apply(snapshot([]));
    s.snapshot();
    s.apply({ type: 'damage', seq: 2, cursor: cursor(2, 1), lines: [{ y: 2, runs: [{ x: 0, text: 'x', widths: [1] }] }] });
    expect(s.snapshot().dirtyRows).toEqual([false, false, true, false]);
    expect(s.apply({ type: 'damage', seq: 9, cursor: cursor(0, 0), lines: [] })).toBe(false);
    expect(resyncs).toBe(1);
  });

  it('a snapshot of another size reallocates the grid', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(snapshot([{ y: 1, runs: [{ x: 15, text: 'end', widths: [1, 1, 1] }] }], { cols: 20, rows: 2 }));
    const snap = s.snapshot();
    expect([snap.cols, snap.rows, snap.cells.length]).toEqual([20, 2, 20 * 2 * CELL_WORDS]);
    expect(s.textRow(1)).toBe(' '.repeat(15) + 'end');
  });

  it('rejects a run whose widths do not match its text', () => {
    const s = new RemoteScreen(10, 4);
    let resyncs = 0;
    s.onResync(() => resyncs++);
    expect(s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: 'abc', widths: [1] }] }]))).toBe(false);
    expect(s.protocolErrors).toBe(1);
    expect(resyncs).toBe(1);
  });

  it('addresses rows by stable id: scrolling requests missing history, selection follows its row', () => {
    const asked: Array<[number, number]> = [];
    const s = new RemoteScreen(10, 4, { requestRows: (start, count) => asked.push([start, count]), overscan: 0 });
    const text = (id: number) => ({ x: 0, text: `r${id}`, widths: [...`r${id}`].map(() => 1) });
    const live = (top: number): WireLine[] => [0, 1, 2, 3].map((y) => ({ y, id: top + y, runs: [text(top + y)] }));
    s.apply(snapshot(live(10), { topId: 10 }));
    s.snapshot();
    // Select row id 11 (viewport line 1), then the screen scrolls by one.
    s.selectionBegin(1, 0);
    s.selectionUpdate(1, 2);
    s.apply({ type: 'damage', seq: 2, topId: 11, cursor: cursor(3, 0), lines: live(11) });
    const snap = s.snapshot();
    expect(snap.selection).toMatchObject({ startLine: 0, endLine: 0 });
    expect(s.getSelection()).toBe('r11');
    // Two lines into history: the view holds id 10 (old live row) but has never seen id 9.
    s.scrollLines(2);
    s.snapshot();
    expect(asked).toEqual([[9, 1]]);
    s.history([{ y: 0, id: 9, runs: [text(9)] }]);
    s.snapshot();
    expect(s.textRow(0)).toBe('r9');
    expect(s.displayOffset()).toBe(2);
  });

  it('resolves OSC 8 links from the frame link table', () => {
    const s = new RemoteScreen(20, 2);
    s.apply(
      snapshot(
        [{ y: 0, runs: [{ x: 0, text: 'see ', widths: [1, 1, 1, 1] }, { x: 4, text: 'docs', widths: [1, 1, 1, 1], flags: 128, link: 7 }] }],
        { cols: 20, rows: 2, links: { '7': 'https://example.com/docs' } },
      ),
    );
    expect(s.linkAt(0, 5)).toMatchObject({ uri: 'https://example.com/docs', kind: 'osc8', startCol: 4, endCol: 7 });
    expect(s.linkAt(0, 1)).toBeUndefined();
  });

  it('drives CanvasRenderer: one damaged row repaints one row', () => {
    installRecordingContext();
    const s = new RemoteScreen(10, 4);
    const paints: PaintInfo[] = [];
    const r = new CanvasRenderer(s, { onPaint: (p) => paints.push(p) });
    s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: 'hi', widths: [1, 1] }] }], { cursor: cursor(0, 2) }));
    r.render();
    expect(paints.at(-1)!.rows).toBe(4);
    s.apply({ type: 'damage', seq: 2, cursor: cursor(0, 3), lines: [{ y: 0, runs: [{ x: 0, text: 'hi!', widths: [1, 1, 1] }] }] });
    r.render();
    expect(paints.at(-1)!.rows).toBe(1);
    r.dispose();
  });
});

describe('mountRemote', () => {
  function keydown(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(e, 'keyCode', { value: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 13 });
    target.dispatchEvent(e);
    return e;
  }

  it('owner sends semantic text, keys, IME commits and focus', () => {
    installRecordingContext();
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const sent: WireInput[] = [];
    const h = mountRemote(parent, { onInput: (e) => sent.push(e), autoFocus: false });
    const ta = parent.querySelector('textarea')!;
    expect(keydown(ta, 'a').defaultPrevented).toBe(true);
    keydown(ta, 'Enter');
    keydown(ta, 'c', { ctrlKey: true });
    const comp = (type: string, data: string) => {
      const e = new Event(type);
      Object.defineProperty(e, 'data', { value: data });
      ta.dispatchEvent(e);
    };
    comp('compositionstart', '');
    comp('compositionupdate', '한');
    comp('compositionend', '한');
    expect(sent).toEqual([
      { type: 'text', data: 'a' },
      { type: 'key', key: 'Enter', code: '', mods: { shift: false, ctrl: false, alt: false, meta: false } },
      { type: 'key', key: 'c', code: '', mods: { shift: false, ctrl: true, alt: false, meta: false } },
      { type: 'text', data: '한' },
    ]);
    h.dispose();
    parent.remove();
  });

  it('observer has no input surface and never sends', () => {
    installRecordingContext();
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const sent: WireInput[] = [];
    const h = mountRemote(parent, { role: 'observer', onInput: (e) => sent.push(e) });
    expect(parent.querySelector('textarea')).toBeNull();
    h.screen.resize(40, 10);
    expect(sent).toEqual([]);
    h.dispose();
    parent.remove();
  });
});
