// @vitest-environment happy-dom
//
// RemoteScreen as a per-view window over a VT that runs elsewhere: wire
// names (rowId), the viewport over row ids (follow the bottom without
// pulling a reader away, overscan requests, alternate screen), and link
// detection. No DOM input here; see remote-view.test.ts for mountRemote.

import { describe, expect, it } from 'vitest';

import { RemoteScreen, decodeFrame, runCells, type WireFrame, type WireLine } from '../src/remote-entry.js';

const COLS = 20;
const ROWS = 4;
const text = (s: string) => ({ x: 0, text: s, widths: [...s].map((c) => (/[한글]/u.test(c) ? 2 : 1)) });
const lineAt = (rowId: number, y: number, s: string, wrapped = false): WireLine => ({ y, rowId, wrapped, runs: s ? [text(s)] : [] });
const live = (top: number, rows: string[]) => rows.map((s, y) => lineAt(top + y, y, s));
const cursor = (row = 0, col = 0) => ({ row, col, visible: true });

function snapshot(top: number, rows: string[], extra: Partial<WireFrame> = {}): WireFrame {
  return { type: 'snapshot', seq: 1, cols: COLS, rows: ROWS, cursor: cursor(), topRowId: top, lines: live(top, rows), ...extra } as WireFrame;
}

let seq = 1;
function damage(top: number, rows: string[], extra: Partial<WireFrame> = {}): WireFrame {
  return { type: 'damage', seq: ++seq, cursor: cursor(), topRowId: top, lines: live(top, rows), ...extra } as WireFrame;
}

// ------------------------------------------------------------ wire names

describe('decodeFrame / runCells', () => {
  it('normalizes P0 names and derives topRowId from a line rowId', () => {
    const legacy = decodeFrame(JSON.stringify({ type: 'damage', seq: 2, cursor: cursor(), topId: 7, lines: [{ y: 0, id: 7, runs: [] }] }));
    expect(legacy.topRowId).toBe(7);
    expect(legacy.lines[0].rowId).toBe(7);
    const derived = decodeFrame({ type: 'damage', seq: 2, cursor: cursor(), lines: [{ y: 2, rowId: 42, runs: [] }] });
    expect(derived.topRowId).toBe(40);
  });

  it('splits clusters by lens (code points per cluster)', () => {
    const family = '\u{1F468}‍\u{1F469}';
    expect(runCells({ x: 0, text: `a${family}é`, widths: [1, 2, 1], lens: [1, 3, 1] })).toEqual([
      ['a', 1],
      [family, 2],
      ['é', 1],
    ]);
    expect(runCells({ x: 0, text: 'ab', widths: [1, 1], lens: [1] })).toBeUndefined();
  });
});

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
    s.apply(snapshot(100, ['x', 'y', 'z', 'w'], { scrollbackLen: 50 } as Partial<WireFrame>));
    s.scrollLines(1000);
    expect(s.scrollState()).toEqual({ follow: false, topRowId: 50 });
    s.scrollToBottom();
    s.restoreScroll({ follow: false, topRowId: 70 });
    expect(s.scrollRange()).toMatchObject({ oldestRowId: 50, liveTopRowId: 100, topRowId: 70 });
  });

  it('asks once for the rows around the viewport (overscan), never below the oldest', () => {
    const asked: Array<[number, number]> = [];
    const s = new RemoteScreen(COLS, ROWS, { requestRows: (a, n) => asked.push([a, n]), overscan: 2 });
    s.apply(snapshot(100, ['a', 'b', 'c', 'd'], { scrollbackLen: 5 } as Partial<WireFrame>));
    s.snapshot();
    expect(asked).toEqual([[98, 2]]);
    s.scrollLines(3); // top 97
    s.snapshot();
    s.snapshot();
    // 95 (oldest) .. 97 missing; 98-99 already requested.
    expect(asked).toEqual([[98, 2], [95, 3]]);
  });

  it('switching to the alternate screen forgets rows (it numbers rows on its own)', () => {
    const s = new RemoteScreen(COLS, ROWS);
    s.apply(snapshot(0, ['n0', 'n1', 'n2', 'n3']));
    // Only row 0 of the alternate screen arrives: rows 1-3 must not show n1-n3.
    s.apply({ type: 'damage', seq: 2, cursor: cursor(), topRowId: 0, altScreen: true, lines: [lineAt(0, 0, 'alt0')] } as WireFrame);
    expect(s.textRow(0)).toBe('alt0');
    expect(s.textRow(1)).toBe('');
    s.scrollLines(5);
    expect(s.displayOffset()).toBe(0);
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
