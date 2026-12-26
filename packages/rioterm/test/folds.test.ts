// @vitest-environment happy-dom
//
// Folds: scrollback rows drawn as one line. The whole viewport — painting,
// scrolling, selection, links, search, row requests, the program's mouse —
// has to agree on which row a line shows.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RemoteScreen, mountRemote, type Fold, type MountRemoteOptions, type WireFrame, type WireInput } from '../src/remote-entry.js';
import { installRecordingContext } from './canvas-context.js';
import { pointerInit } from './pointer.js';
import { NO_MODES, cursorAt, wireFrame, type LooseFrame } from './wire-frames.js';

const COLS = 20;
const ROWS = 4;
const row = (id: number) => `row ${id}`;
const line = (id: number, y = 0) => ({ y, id, runs: [{ x: 0, text: row(id) }] });
const fold = (id: number, start: number, end: number, extra: Partial<Fold> = {}): Fold => ({
  id, start, end, label: `> ${end - start + 1} lines`, collapsed: true, ...extra,
});

let seq = 0;
const frame = (type: 'snapshot' | 'damage', top: number, extra: LooseFrame = {}): WireFrame =>
  wireFrame(type, {
    seq: ++seq, cols: COLS, rows: ROWS, topId: top, scrollbackLen: top,
    lines: Array.from({ length: extra.rows ?? ROWS }, (_, y) => line(top + y, y)), ...extra,
  });
const answer = (s: RemoteScreen, start: number, count: number) =>
  s.apply(wireFrame('rows', { cols: COLS, rows: ROWS, epoch: s.epoch, lines: Array.from({ length: count }, (_, i) => line(start + i)) }));

/** A screen whose VT answers row requests at once; `asked` lists them. */
function screen(top: number, folds: Fold[] = [], overscan = 0) {
  const asked: Array<[number, number]> = [];
  const s: RemoteScreen = new RemoteScreen(COLS, ROWS, { overscan, requestRows: (a, n) => void asked.push([a, n]) });
  s.apply(frame('snapshot', top));
  s.setFolds(0, folds);
  const shown = () => {
    asked.length = 0;
    s.snapshot();
    for (const [a, n] of asked) answer(s, a, n);
    return Array.from({ length: s.options.rows }, (_, i) => s.textRow(i));
  };
  return { s, asked, shown };
}

describe('the viewport over folds', () => {
  it('draws a fold as its label and scrolls over it as one line', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97)]);
    expect(shown()).toEqual([row(100), row(101), row(102), row(103)]);
    s.scrollLines(3);
    expect(shown()).toEqual(['> 8 lines', row(98), row(99), row(100)]);
    expect(s.displayOffset()).toBe(3);
    s.scrollLines(1);
    expect(shown()).toEqual([row(89), '> 8 lines', row(98), row(99)]);
    expect(s.foldLineAt(1)?.id).toBe(1);
    expect(s.foldLineAt(2)).toBeUndefined();
    expect(s.scrollLinesRange()).toEqual({ history: 93, top: 89, rows: ROWS });
    s.scrollToBottom();
    expect(s.following).toBe(true);
  });

  it('opening and closing keeps the clicked line where it is', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97)]);
    s.scrollLines(4);
    s.setFolds(0, [fold(1, 90, 97, { collapsed: false })]);
    expect(shown()).toEqual([row(89), row(90), row(91), row(92)]);
    expect(s.foldLineAt(1)).toBeUndefined();
    expect(s.foldAt(1)?.id).toBe(1);
    s.setFolds(0, [fold(1, 90, 97)]);
    expect(shown()).toEqual([row(89), '> 8 lines', row(98), row(99)]);
  });

  it('never hides the live screen; rows join the fold as they leave it', () => {
    const { s, shown } = screen(100, [fold(1, 98, 102)]);
    expect(shown()).toEqual([row(100), row(101), row(102), row(103)]);
    s.scrollLines(1);
    expect(shown()).toEqual(['> 5 lines', row(100), row(101), row(102)]);
    for (let top = 101; top <= 106; top++) s.apply(frame('damage', top));
    expect(shown()).toEqual(['> 5 lines', row(103), row(104), row(105)]);
  });

  it('asks only for rows it shows', () => {
    const { s, asked } = screen(5000, [fold(1, 1000, 4990)]);
    s.scrollLines(12);
    s.snapshot();
    expect(s.foldLineAt(2)?.id).toBe(1);
    expect(asked).toEqual([[998, 2], [4991, 1]]);
  });

  it('keeps visible rows on both sides of a large fold', () => {
    const { s, asked, shown } = screen(9000, [fold(1, 1000, 8990)], ROWS);
    s.scrollLines(12);
    for (let i = 0; i < 40; i++) {
      s.scrollLines(i % 2 ? 1 : -1);
      shown();
    }
    for (let top = 9001; top < 9060; top++) s.apply(frame('damage', top));
    asked.length = 0;
    s.snapshot();
    expect(asked).toEqual([]);
    expect(s.textRow(0)).not.toBe('');
  });

  it('agrees with a plain list of lines under random folds, scrolls, output and sizes', () => {
    let x = 12345;
    const rand = (n: number) => ((x = (x * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
    for (let round = 0; round < 60; round++) {
      let top = 60 + rand(200);
      const folds: Fold[] = [];
      for (let at = rand(20), id = 0; at < top + ROWS; id++) {
        const end = at + 1 + rand(25);
        folds.push(fold(id, at, end, { collapsed: rand(4) > 0 }));
        at = end + 1 + rand(12);
      }
      const { s, shown } = screen(top, folds, rand(6));
      let first: string | null = null;
      for (let step = 0; step < 25; step++) {
        const lines: string[] = [];
        const at = new Map<string, number>();
        for (let id = 0; id < top + ROWS; id++) {
          const f = folds.find((f) => f.collapsed && f.start === id && Math.min(f.end, top - 1) > f.start);
          at.set(row(id), lines.length);
          lines.push(f ? f.label : row(id));
          if (f) id = Math.min(f.end, top - 1);
        }
        const v = shown();
        const { history, top: above } = s.scrollLinesRange();
        expect(history).toBe(lines.length - ROWS);
        expect(v).toEqual(lines.slice(above, above + ROWS));
        if (first !== null) expect(v[0]).toBe(first);
        first = null;
        switch (rand(4)) {
          case 0:
            s.scrollLines(rand(60) - 25);
            break;
          case 1: {
            const id = rand(top);
            s.scrollToRow(id, 'center');
            const p = at.get(row(id));
            if (p !== undefined) expect(shown()).toContain(lines[p]);
            break;
          }
          case 2:
            if (!s.following) first = v[0];
            s.apply(frame('damage', ++top));
            break;
          default: {
            const f = folds[rand(folds.length)];
            f.collapsed = !f.collapsed;
            s.setFolds(0, folds);
          }
        }
      }
    }
  });

  it('folds sent ahead of an epoch wait for its snapshot; an old epoch keeps none', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97)]);
    s.setFolds(1, [fold(1, 50, 97)]);
    s.scrollLines(4);
    expect(shown()[1]).toBe('> 8 lines');
    s.apply(frame('snapshot', 100, { epoch: 1 }));
    s.scrollLines(3);
    expect(shown()[0]).toBe('> 48 lines');
    s.apply(frame('snapshot', 100, { epoch: 2 }));
    s.scrollLines(3);
    expect(shown()[0]).toBe(row(97));
  });

  it('lays a Korean label out in two-column cells, also after a new width', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97, { label: '▸ … 8줄 접힘' })]);
    s.scrollLines(3);
    expect(shown()[0]).toBe('▸ … 8줄 접힘');
    s.resize(10, ROWS);
    expect(() => s.snapshot()).not.toThrow();
  });
});

describe('selection, search and links over folds', () => {
  it('a selection across a fold covers its rows and says what this view lacks', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97)]);
    s.scrollLines(4);
    shown();
    s.selectionBegin(0, 0);
    s.selectionUpdate(2, 5);
    expect(s.selectionRange()).toMatchObject({ start: { rowId: 89 }, end: { rowId: 98, col: 5 } });
    expect(s.selectionHeld()).toBe(false);
    expect(s.snapshot().selection).toMatchObject({ startLine: 0, endLine: 2 });
    // An end on the fold's line takes all of it.
    s.selectionBegin(1, 3);
    s.selectionUpdate(1, 4);
    expect(s.selectionRange()).toMatchObject({ start: { rowId: 90, col: 0 }, end: { rowId: 97, col: COLS - 1 } });
    s.selectionBegin(2, 0);
    s.selectionUpdate(3, 3);
    expect(s.selectionHeld()).toBe(true);
    expect(s.getSelection()).toBe(`${row(98)}\nrow`);
    expect([s.selectionContains(2, 9), s.selectionContains(3, 9), s.selectionContains(1, 0)]).toEqual([true, false, false]);
  });

  it('a search hit inside a fold opens it here until the search ends', () => {
    const { s, shown } = screen(100, [fold(1, 40, 97)]);
    s.setSearchMatches([{ startRowId: 60, startCol: 0, endRowId: 60, endCol: 2 }], 0);
    expect(s.decorations(0)).toBeUndefined();
    s.setActiveMatch(0);
    expect(shown()).toContain(row(60));
    s.clearSearch();
    s.scrollToBottom();
    s.scrollLines(3);
    expect(shown()[0]).toBe('> 58 lines');
  });

  it('a link in a hidden first row is not under the label', () => {
    const { s, shown } = screen(100, [fold(1, 90, 97)]);
    s.apply(wireFrame('rows', { cols: COLS, rows: ROWS, lines: [{ y: 0, id: 90, runs: [{ x: 0, text: 'http://e.x/abcdef' }] }] }));
    s.scrollLines(3);
    shown();
    expect(s.linkAt(0, 3)).toBeUndefined();
    expect(s.foldLineAt(0)?.id).toBe(1);
    expect(s.linkAt(0, 3)).toBeUndefined();
  });
});

describe('the pointer over folds', () => {
  let cleanups: Array<() => void> = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));

  function mount(opts: MountRemoteOptions = {}) {
    installRecordingContext();
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const sent: WireInput[] = [];
    const h = mountRemote(parent, { cols: COLS, rows: ROWS, autoFocus: false, onInput: (e) => sent.push(e), ...opts });
    cleanups.push(() => {
      h.dispose();
      parent.remove();
    });
    const held = pointerInit(() => h.renderer.cellWidth);
    const mouse = (type: string, r: number, c: number, init: MouseEventInit = {}) =>
      (parent.firstElementChild as HTMLElement).dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true,
        ...held(type, c, init), clientY: r * h.renderer.cellHeight + 1, ...init,
      }));
    return { h, sent, mouse };
  }

  it('a click on the label asks the host to open it, also under a program with the mouse', () => {
    const onFold = vi.fn();
    const { h, sent, mouse } = mount({ onFold });
    h.apply(frame('snapshot', 100, { modes: { ...NO_MODES, mouse: 'click' } }));
    h.setFolds(0, [fold(7, 90, 97)]);
    h.scrollLines(4);
    mouse('mousedown', 1, 2);
    mouse('mouseup', 1, 2);
    expect(onFold.mock.calls.map((c) => c[0])).toEqual([7]);
    expect(sent.filter((e) => e.type === 'mouse')).toEqual([]);
  });

  it('the program gets its own line numbers, and no press on scrollback', () => {
    const { h, sent, mouse } = mount();
    const pointer = () => sent.filter((e) => e.type === 'mouse');
    h.apply(frame('snapshot', 100, { cursor: cursorAt(0, 0), modes: { ...NO_MODES, mouse: 'drag' } }));
    h.scrollLines(2);
    mouse('mousedown', 0, 1);
    mouse('mouseup', 0, 1);
    expect(pointer()).toEqual([]);
    mouse('mousedown', 3, 1);
    mouse('mousemove', 0, 2);
    mouse('mouseup', 0, 2);
    expect(pointer().map((e) => (e.type === 'mouse' ? [e.action.kind, e.row] : e))).toEqual([['press', 1], ['move', 0], ['release', 0]]);
  });

  it('a drag that starts below a fold selects the rows under the pointer', () => {
    const { h, mouse } = mount();
    h.apply(frame('snapshot', 100));
    h.setFolds(0, [fold(7, 90, 97)]);
    h.scrollLines(4);
    mouse('mousedown', 2, 0);
    mouse('mousemove', 3, 2);
    mouse('mouseup', 3, 2);
    expect(h.screen.selectionRange()).toMatchObject({ start: { rowId: 98, col: 0 }, end: { rowId: 99, col: 2 } });
  });

  it('a right press inside the selection keeps it', () => {
    const { h, mouse } = mount({ rightClickSelectsWord: true });
    h.apply(frame('snapshot', 0));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 2, 3);
    mouse('mouseup', 2, 3);
    const range = h.screen.selectionRange();
    mouse('mousedown', 1, 1, { button: 2 });
    expect(h.screen.selectionRange()).toEqual(range);
    mouse('mousedown', 3, 0, { button: 2 });
    expect(h.getSelection()).toBe('row');
  });
});
