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
