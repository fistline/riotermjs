// @vitest-environment happy-dom
//
// RemoteScreen as a per-view window over a VT that runs elsewhere: the
// viewport over row ids (follow the bottom without pulling a reader away,
// overscan requests, alternate screen), epochs, row marks and link
// detection. The codec itself is wire.test.ts; mountRemote is
// remote-view.test.ts.

import { describe, expect, it } from 'vitest';

import { RemoteScreen, type WireFrame } from '../src/remote-entry.js';
import { cursorAt, wireFrame, type LooseFrame, type LooseLine } from './wire-frames.js';

const COLS = 20;
const ROWS = 4;
const text = (s: string) => {
  const widths = [...s].map((c) => (/[한글]/u.test(c) ? 2 : 1));
  return widths.some((w) => w !== 1) ? { x: 0, text: s, widths } : { x: 0, text: s };
};
const lineAt = (id: number, y: number, s: string, wrapped = false): LooseLine => ({ y, id, wrapped, runs: s ? [text(s)] : [] });
const live = (top: number, rows: string[]) => rows.map((s, y) => lineAt(top + y, y, s));
const cursor = cursorAt;

// Row ids start at 0 and the VT keeps them all: scrollbackLen = topId.
function snapshot(top: number, rows: string[], extra: LooseFrame = {}): WireFrame {
  return wireFrame('snapshot', { cols: COLS, rows: ROWS, topId: top, scrollbackLen: top, lines: live(top, rows), ...extra });
}

let seq = 1;
function damage(top: number, rows: string[], extra: LooseFrame = {}): WireFrame {
  return wireFrame('damage', { seq: ++seq, cols: COLS, rows: ROWS, topId: top, scrollbackLen: top, lines: live(top, rows), ...extra });
}

// ------------------------------------------------------------ viewport

describe('viewport over row ids', () => {
  it('follows the bottom while at the bottom; a reader scrolled up is not pulled away', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(10, ['a10', 'a11', 'a12', 'a13']));
    s.apply(damage(11, ['a11', 'a12', 'a13', 'a14']));
    expect(s.textRow(0)).toBe('a11');
    expect(s.following).toBe(true);
    s.scrollLines(1);
    expect(s.textRow(0)).toBe('a10');
    // Five more lines of output: the reader still sees a10 at the top.
    for (let i = 0; i < 5; i++) s.apply(damage(12 + i, [12, 13, 14, 15].map((n) => `a${n + i}`)));
    expect(s.textRow(0)).toBe('a10');
    expect(s.displayOffset()).toBe(6);
    expect(s.following).toBe(false);
    // Back to the bottom: following again.
    s.scrollLines(-100);
    expect(s.following).toBe(true);
    expect(s.textRow(0)).toBe('a16');
  });

  it('scroll state round-trips (session switch back) and clamps to the oldest row', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(100, ['x', 'y', 'z', 'w'], { scrollbackLen: 50 }));
    s.scrollLines(1000);
    expect(s.scrollState()).toEqual({ follow: false, topRowId: 50, epoch: 0 });
    s.scrollToBottom();
    s.restoreScroll({ follow: false, topRowId: 70, epoch: 0 });
    expect(s.scrollRange()).toMatchObject({ oldestRowId: 50, liveTopRowId: 100, topRowId: 70 });
    // A state saved in another epoch names other rows: back to the bottom.
    s.restoreScroll({ follow: false, topRowId: 60, epoch: 7 });
    expect(s.scrollState()).toEqual({ follow: true, topRowId: 100, epoch: 0 });
  });

  it('asks once for the rows around the viewport (overscan), never below the oldest', () => {
    const asked: Array<[number, number]> = [];
    const s = new RemoteScreen(COLS, ROWS, { requestRows: (a, n) => asked.push([a, n]), overscan: 2 });
    s.apply(snapshot(100, ['a', 'b', 'c', 'd'], { scrollbackLen: 5 }));
    s.snapshot();
    expect(asked).toEqual([[98, 2]]);
    s.scrollLines(3); // top 97
    s.snapshot();
    s.snapshot();
    // 95 (oldest) .. 97 missing; 98-99 already requested.
    expect(asked).toEqual([[98, 2], [95, 3]]);
  });

  it('switching to the alternate screen (new epoch) forgets rows; no scrolling there', () => {
    const asked: Array<[number, number]> = [];
    const s = new RemoteScreen(COLS, ROWS, { requestRows: (a, n) => asked.push([a, n]), overscan: 0 });
    s.apply(snapshot(10, ['n10', 'n11', 'n12', 'n13']));
    s.apply(wireFrame('rows', { lines: [lineAt(9, 0, 'n9')] }));
    s.scrollLines(1);
    expect(s.textRow(0)).toBe('n9');
    // The alternate screen starts its own numbering at the same ids.
    s.apply(snapshot(10, ['alt0'], { epoch: 1, altScreen: true, seq: 2 }));
    expect(s.following).toBe(true);
    expect(s.textRow(0)).toBe('alt0');
    expect(s.textRow(1)).toBe('');
    s.scrollLines(5);
    expect(s.displayOffset()).toBe(0);
    // A late answer for the old screen's rows is from the old epoch: dropped.
    expect(s.apply(wireFrame('rows', { lines: [lineAt(11, 0, 'n11')] }))).toBe(false);
    expect(s.textRow(1)).toBe('');
    // A damage of the old epoch is not applied (gap -> resync).
    expect(s.apply(damage(10, ['n10'], { seq: 3 }))).toBe(false);
    expect(s.textRow(0)).toBe('alt0');
  });
});

describe('epochs and row marks', () => {
  it('a snapshot of a new epoch drops selection, search hits and a scrolled position; the same epoch keeps them', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    s.apply(wireFrame('rows', { lines: [lineAt(8, 0, 'r8'), lineAt(9, 0, 'r9')] }));
    s.scrollLines(2);
    s.selectionBegin(0, 0);
    s.selectionUpdate(0, 1);
    s.setSearchMatches([{ startRowId: 8, startCol: 0, endRowId: 8, endCol: 1 }]);
    expect(s.epoch).toBe(0);
    // A fresh snapshot of the same epoch (resync): row ids still mean the same rows.
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13'], { seq: 5 }));
    expect(s.getSelection()).toBe('');
    expect(s.hasSelection()).toBe(true);
    expect(s.following).toBe(false);
    expect(s.decorations(0)).toEqual([{ start: 0, end: 1, active: false }]);
    // Reflow: new epoch, everything held by id is gone.
    s.apply(snapshot(4, ['x', '', '', ''], { seq: 6, epoch: 1, cols: 30 }));
    expect(s.epoch).toBe(1);
    expect(s.hasSelection()).toBe(false);
    expect(s.following).toBe(true);
    expect(s.decorations(0)).toBeUndefined();
    expect(s.textRow(0)).toBe('x');
  });

  it('a new size in the same epoch keeps what the reader looks at; rows back on the screen are its bottom', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    s.scrollLines(3);
    s.selectionBegin(0, 1);
    s.selectionUpdate(1, 1);
    s.setSearchMatches([{ startRowId: 8, startCol: 0, endRowId: 8, endCol: 1 }]);
    s.setFolds(0, [{ id: 1, start: 2, end: 5, label: '> 4 lines', collapsed: true }]);
    s.resize(COLS, 5);
    expect(s.marks()).toEqual({ epoch: 0, topRowId: 7, sel: { start: { rowId: 7, col: 1 }, end: { rowId: 8, col: 1 }, block: false } });
    s.apply(snapshot(9, ['r9', 'r10', 'r11', 'r12', 'r13'], { seq: 5, rows: 5 }));
    expect([s.rowIdAt(0), s.following]).toEqual([7, false]);
    expect(s.selectionRange()).toMatchObject({ start: { rowId: 7, col: 1 }, end: { rowId: 8, col: 1 } });
    expect(s.decorations(1)).toHaveLength(1);
    expect(s.scrollLinesRange().history).toBe(6);
    // Two rows taller: what was read is the top of the live screen, so the next output is followed.
    s.apply(snapshot(7, ['r7', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13'], { seq: 6, rows: 7 }));
    expect([s.rowIdAt(0), s.following]).toEqual([7, true]);
  });

  it('a place waits for the snapshot of its epoch, and puts the view and the selection there', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    expect(s.marks()).toBeUndefined();
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    expect(s.marks()).toEqual({ epoch: 0, topRowId: null });
    s.scrollLines(3);
    // Selected upwards: the end that moves is the first one.
    s.selectionBegin(2, 3);
    s.selectionUpdate(0, 1);
    const sel = { start: { rowId: 14, col: 1 }, end: { rowId: 19, col: 3 }, block: false };
    s.place({ type: 'place', epoch: 1, topRowId: 14, sel });
    expect(s.rowIdAt(0)).toBe(7);
    s.apply(snapshot(20, ['x', '', '', ''], { seq: 6, epoch: 1, cols: 10 }));
    expect([s.rowIdAt(0), s.following]).toEqual([14, false]);
    expect(s.selectionRange()).toEqual(sel);
    s.selectionExtend(1, 0);
    expect(s.selectionRange()).toMatchObject({ start: { rowId: 15, col: 0 }, end: { rowId: 19, col: 3 } });

    // One for the epoch it already has is older than what the reader did since.
    s.scrollLines(1);
    s.place({ type: 'place', epoch: 1, topRowId: 2, sel: null });
    s.apply(snapshot(20, ['x', '', '', ''], { seq: 7, epoch: 1, cols: 10 }));
    expect([s.rowIdAt(0), s.hasSelection()]).toEqual([13, true]);
    // One for another epoch than the snapshot's is no place in it.
    s.place({ type: 'place', epoch: 2, topRowId: 5, sel });
    s.apply(snapshot(20, ['x', '', '', ''], { seq: 8, epoch: 3, cols: 10 }));
    expect([s.following, s.hasSelection()]).toEqual([true, false]);
    // A selection given up meanwhile stays given up; a view that opens anew gets its own back.
    s.place({ type: 'place', epoch: 4, topRowId: null, sel });
    s.apply(snapshot(20, ['x', '', '', ''], { seq: 9, epoch: 4 }));
    expect(s.hasSelection()).toBe(false);
    const anew = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    anew.place({ type: 'place', epoch: 4, topRowId: 3, sel });
    anew.apply(snapshot(20, ['x', '', '', ''], { epoch: 4 }));
    expect([anew.rowIdAt(0), anew.hasSelection()]).toEqual([3, true]);
    // A full-screen program that ends in a narrower window: the reader's place, not the bottom.
    anew.apply(snapshot(0, ['alt', '', '', ''], { seq: 2, epoch: 5, altScreen: true }));
    anew.place({ type: 'place', epoch: 6, topRowId: 7, sel: null });
    anew.apply(snapshot(20, ['x', '', '', ''], { seq: 3, epoch: 6, cols: 10 }));
    expect([anew.rowIdAt(0), anew.following]).toEqual([7, false]);
  });

  it('a block selection goes on from the corner it started at', () => {
    const rows = ['abcdefgh', 'ABCDEFGH', '01234567', ''];
    // Down to the left, and up to the right.
    for (const [[l0, c0], [l1, c1]] of [[[0, 6], [2, 2]], [[2, 2], [0, 6]]]) {
      const s = new RemoteScreen(COLS, ROWS);
      s.apply(snapshot(0, rows));
      s.selectionBegin(l0, c0, 'block');
      s.selectionUpdate(l1, c1);
      s.place({ type: 'place', epoch: 1, topRowId: null, sel: s.marks()!.sel! });
      s.apply(snapshot(0, rows, { seq: 2, epoch: 1, cols: 19 }));
      expect(s.getSelection()).toBe('cdefg\nCDEFG\n23456');
      s.selectionUpdate(1, c1);
      expect(s.selectionRange()).toMatchObject({ start: { rowId: Math.min(l0, 1), col: 2 }, end: { rowId: Math.max(l0, 1), col: 6 } });
    }
  });

  it('keeps the OSC 133 mark per row, also for history rows', () => {
    const s = new RemoteScreen(COLS, ROWS);
    expect(s.epoch).toBe(-1);
    s.apply(
      wireFrame('snapshot', {
        cols: COLS,
        rows: ROWS,
        topId: 5,
        scrollbackLen: 5,
        lines: [
          { y: 0, mark: 'prompt', runs: [text('$ ls')] },
          { y: 1, mark: 'promptcontinuation', runs: [text('> ')] },
          { y: 2, runs: [text('out')] },
        ],
      }),
    );
    s.apply(wireFrame('rows', { lines: [{ y: 0, id: 1, mark: 'prompt', runs: [] }] }));
    expect([1, 5, 6, 7].map((id) => s.rowMark(id))).toEqual(['prompt', 'prompt', 'promptcontinuation', undefined]);
    // A damage rewriting row 5 without the mark clears it.
    s.apply(wireFrame('damage', { seq: 2, cols: COLS, rows: ROWS, topId: 5, scrollbackLen: 5, lines: [{ y: 0, runs: [] }] }));
    expect(s.rowMark(5)).toBeUndefined();
  });
});

describe('link detection', () => {
  it('detects URLs (trailing punctuation and unbalanced closers trimmed), also across a wrap', () => {
    const s = new RemoteScreen(COLS, ROWS);
    s.apply({
      ...snapshot(0, []),
      lines: [
        lineAt(0, 0, '(see https://a.io/x)'),
        lineAt(1, 1, 'go https://example.c', true),
        lineAt(2, 2, 'om/path. done'),
        lineAt(3, 3, 'none here'),
      ],
    } as WireFrame);
    expect(s.linkAt(0, 8)).toMatchObject({ uri: 'https://a.io/x', kind: 'url', line: 0, startCol: 5, endCol: 18 });
    const wrapped = s.linkAt(2, 1);
    expect(wrapped).toMatchObject({ uri: 'https://example.com/path', line: 1, startCol: 3, endLine: 2, endCol: 6 });
    expect(s.linkAt(3, 2)).toBeUndefined();
  });

});
