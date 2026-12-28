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

  it('a reader of a history that is thrown away is at the bottom; of one whose oldest rows go, at the oldest left', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(100, ['a', 'b', 'c', 'd'], { scrollbackLen: 90 }));
    s.scrollLines(80);
    expect([s.rowIdAt(0), s.following]).toEqual([20, false]);
    s.apply(damage(130, ['e', 'f', 'g', 'h'], { seq: 2, scrollbackLen: 90 }));
    expect([s.rowIdAt(0), s.following]).toEqual([40, false]);
    s.apply(damage(140, ['i', '', '', ''], { seq: 3, scrollbackLen: 6 }));
    expect([s.rowIdAt(0), s.following]).toEqual([140, true]);
  });

  it('a place among rows that are gone by now is the oldest row left, whatever was on the screen before', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.place({ type: 'place', epoch: 1, topRowId: 90, sel: null });
    s.apply(snapshot(200, ['a', 'b', 'c', 'd'], { epoch: 1, scrollbackLen: 100 }));
    expect([s.rowIdAt(0), s.following]).toEqual([100, false]);
    s.place({ type: 'place', epoch: 2, topRowId: 290, sel: null });
    s.apply(snapshot(400, ['a', 'b', 'c', 'd'], { epoch: 2, seq: 2, scrollbackLen: 100 }));
    expect([s.rowIdAt(0), s.following]).toEqual([300, false]);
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
    // A key was pressed since the marks went out, which goes to the bottom.
    anew.scrollToBottom();
    anew.place({ type: 'place', epoch: 7, topRowId: 9, sel: null });
    anew.apply(snapshot(20, ['x', '', '', ''], { seq: 4, epoch: 7, cols: 12 }));
    expect(anew.following).toBe(true);
  });

  it('another session has the same epoch: nothing held by row id is of it, and its place is taken', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 0 });
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    s.setFolds(0, [{ id: 1, start: 2, end: 5, label: '> 4 lines', collapsed: true }]);
    const readAndSelect = () => {
      s.scrollLines(3);
      s.selectionBegin(0, 1);
      s.selectionUpdate(1, 1);
    };
    readAndSelect();
    s.forget();
    expect([s.textRow(3), s.hasSelection(), s.marks()]).toEqual(['r10', false, undefined]);
    s.apply(snapshot(10, ['other', '', '', '']));
    expect([s.following, s.hasSelection(), s.textRow(0), s.scrollLinesRange().history]).toEqual([true, false, 'other', 10]);

    readAndSelect();
    s.forget();
    s.place({ type: 'place', epoch: 0, topRowId: 4, sel: null });
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    expect([s.following, s.rowIdAt(0), s.hasSelection()]).toEqual([false, 4, false]);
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
      // With the pointer's half of the cell, as a drag that goes on.
      s.selectionUpdate(l1, c1, c1 > c0);
      expect(s.getSelection()).toBe('cdefg\nCDEFG\n23456');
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

  /** `text` over as many wrapped rows as it takes, from row 0; the live screen is `ROWS` high. */
  const wrapped = (s: RemoteScreen, text: string, live = ROWS) => {
    const rows = Array.from({ length: Math.ceil(text.length / COLS) }, (_, i) => text.slice(i * COLS, (i + 1) * COLS));
    const lines = rows.map((r, i) => lineAt(i, i, r, i < rows.length - 1));
    const top = rows.length - live;
    s.apply(snapshot(top, [], { rows: live, lines: lines.slice(top).map((l, y) => ({ ...l, y })) }));
    s.apply(wireFrame('rows', { lines: lines.slice(0, top) }));
    s.scrollLines(top);
    return rows.length;
  };

  it('a long address is whole from each of its rows, or no link where a row of it is missing', () => {
    const uri = `https://e.org/${'a'.repeat(1000)}`;
    const s = new RemoteScreen(COLS, ROWS, { overscan: 1000 });
    const rows = wrapped(s, `x ${uri} y`);
    expect(rows).toBeGreaterThan(50);
    expect([s.linkAt(0, 5)?.uri, s.linkAt(3, 5)?.uri]).toEqual([uri, uri]);
    s.scrollToBottom();
    expect(s.linkAt(1, 5)?.uri).toBe(uri);

    const part = new RemoteScreen(COLS, ROWS);
    part.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    part.scrollLines(5);
    const held = [lineAt(5, 0, 'see https://e.org/a ', false), lineAt(6, 0, 'go https://e.org/bcd', true)];
    part.apply(wireFrame('rows', { lines: held }));
    expect(part.linkAt(0, 6)?.uri).toBe('https://e.org/a');
    expect(part.linkAt(1, 6)).toBeUndefined();
    part.apply(wireFrame('rows', { lines: [lineAt(7, 0, 'ef and more')] }));
    expect(part.linkAt(1, 6)?.uri).toBe('https://e.org/bcdef');
  });

  it('an address longer than what is read is no link, and neither is the end of one', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 4000 });
    wrapped(s, `https://e.org/?u=https://b.org/${'a'.repeat(40_000)} https://c.org/x`);
    expect(s.linkAt(0, 5)).toBeUndefined();
    s.scrollToBottom();
    expect(s.linkAt(1, 5)).toBeUndefined();
    expect(s.linkAt(3, 5)?.uri).toBe('https://c.org/x');
    // An address inside one whose start is too far up is not what the person sees.
    const inner = new RemoteScreen(COLS, ROWS, { overscan: 4000 });
    wrapped(inner, `https://e.org/${'a'.repeat(40_000)}?u=https://b.org/xyz and https://c.org/x`);
    inner.scrollToBottom();
    const uris = [0, 1, 2, 3].flatMap((l) => Array.from({ length: COLS }, (_, c) => inner.linkAt(l, c)?.uri));
    expect(new Set(uris)).toEqual(new Set([undefined, 'https://c.org/x']));
  });

  it('a host’s link that ends where the text is cut is no link', () => {
    const s = new RemoteScreen(COLS, ROWS, {
      findLink: (t) => ({ uri: t.trim(), start: t.length - t.trimStart().length, end: t.trimEnd().length }),
    });
    s.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    s.scrollLines(5);
    // Row 6 goes on in row 7, which is not held yet.
    s.apply(wireFrame('rows', { lines: [lineAt(5, 0, 'src/a.ts'), lineAt(6, 0, 'src/very/long/name/o', true)] }));
    expect(s.linkAt(0, 2)).toMatchObject({ kind: 'host', uri: 'src/a.ts' });
    expect(s.linkAt(1, 2)).toBeUndefined();
    s.apply(wireFrame('rows', { lines: [lineAt(7, 0, 'f.ts')] }));
    expect(s.linkAt(1, 2)?.uri).toBe('src/very/long/name/of.ts');
  });

  it('the text of a program’s link is read over as many rows', () => {
    const s = new RemoteScreen(COLS, ROWS, { overscan: 1000 });
    const lines = Array.from({ length: 30 }, (_, i) => ({
      y: i, id: i, wrapped: i < 29, runs: [{ x: 0, text: String(i % 10).repeat(COLS), link: 1 }],
    }));
    s.apply(snapshot(0, [], { rows: 30, lines, links: [{ id: 1, uri: 'https://e.org' }] }));
    expect(s.linkAt(29, 3)?.text).toHaveLength(30 * COLS);
    expect(s.linkAt(0, 3)?.text).toHaveLength(30 * COLS);
  });

  it('an address made of closers and full stops is read in no time', () => {
    const s = new RemoteScreen(COLS, 700);
    const text = `https://e.org/${'.'.repeat(4900)}a${')'.repeat(4900)}`;
    const lines = Array.from({ length: Math.ceil(text.length / COLS) }, (_, i) => lineAt(i, i, text.slice(i * COLS, (i + 1) * COLS), (i + 1) * COLS < text.length));
    s.apply(snapshot(0, [], { rows: 700, lines }));
    const from = performance.now();
    expect(s.linkAt(0, 3)?.uri).toBe(text.slice(0, -4900));
    expect(performance.now() - from).toBeLessThan(500);
    // In any order: what is around the address goes, its own stays.
    for (const [shown, uri] of [['[(https://e.org/a)]', 'https://e.org/a'], ['(https://e.org/a_(b).)', 'https://e.org/a_(b)']]) {
      s.apply(snapshot(0, [shown], { rows: 700, seq: 1 }));
      expect(s.linkAt(0, 6)?.uri).toBe(uri);
    }
  });

  it('takes an address out of Markdown shown as written, a list and a table', () => {
    const at = (shown: string) => {
      const s = new RemoteScreen(100, ROWS);
      s.apply(snapshot(0, [shown], { cols: 100 }));
      const uris = [...shown].map((_, col) => s.linkAt(0, col)?.uri);
      return [...new Set(uris)].filter((uri) => uri !== undefined);
    };
    for (const shown of ['**https://e.org/a**', '*https://e.org/a*,', '~~https://e.org/a~~', '_https://e.org/a_', '__https://e.org/a__.', '**https://e.org/a**를', 'x│https://e.org/a│', '|https://e.org/a|']) {
      expect(at(shown), shown).toEqual(['https://e.org/a']);
    }
    expect(at('https://e.org:3000,https://e.org:5173;http://e.org/c')).toEqual(['https://e.org:3000', 'https://e.org:5173', 'http://e.org/c']);
    expect(at('[https://e.org/a](https://e.org/b)')).toEqual(['https://e.org/a', 'https://e.org/b']);
    // Its own characters stay, and an address is none in the middle of a word.
    for (const uri of ['https://e.org/a_b_', 'https://e.org/~me/*?q=a,b;c', 'https://e.org/?u=https://f.org/x']) expect(at(uri)).toEqual([uri]);
    expect(at('_https://e.org/a_b_')).toEqual(['https://e.org/a_b']);
    expect(at('xhttps://e.org/a')).toEqual([]);
  });

  it('joinFullRows: an address that fills its row goes on in the next, and says so', () => {
    let tmux = false;
    const s = new RemoteScreen(COLS, 8, { joinFullRows: () => tmux });
    const show = (...rows: string[]) => s.apply(snapshot(0, rows, { rows: 8, seq: 1 }));
    show('see https://e.org/ab', 'cdefghijklmnopqrstuv', 'wx/y. And more', 'https://e.org/a/b/cd', 'https://e.org/other/', '', 'https://e.org/abcdef', '한글');
    expect(s.linkAt(0, 6)).toMatchObject({ uri: 'https://e.org/ab' });
    expect(s.linkAt(0, 6)?.joined).toBeUndefined();
    expect(s.linkAt(1, 6)).toBeUndefined();
    tmux = true;
    const uri = 'https://e.org/abcdefghijklmnopqrstuvwx/y';
    for (const [line, col] of [[0, 6], [1, 6], [2, 0]]) {
      expect(s.linkAt(line, col)).toMatchObject({ uri, text: uri, joined: true, line: 0, startCol: 4, endLine: 2, endCol: 3 });
    }
    expect(s.linkAt(2, 8)).toBeUndefined();
    // Another address, and text that starts after a blank row, are not the rest of one.
    expect(s.linkAt(3, 3)).toMatchObject({ uri: 'https://e.org/a/b/cd' });
    expect(s.linkAt(3, 3)?.joined).toBeUndefined();
    expect(s.linkAt(4, 3)).toMatchObject({ uri: 'https://e.org/other/' });
    // The last address takes in Hangul, as one the program wrapped would.
    expect(s.linkAt(6, 3)).toMatchObject({ uri: 'https://e.org/abcdef한글', joined: true });

    // Text without a blank before it, on a row that follows a full one.
    show('aaaa bbbb cccc ddddd', 'x(https://e.org/abcd', 'efgh rest');
    for (const line of [1, 2]) expect(s.linkAt(line, 2)).toMatchObject({ uri: 'https://e.org/abcdefgh', line: 1, startCol: 2 });
    // An address inside another is a part of it, on every row.
    show('up https://e.org/?u=', 'x&v=https://e.org/ab', 'cd rest');
    for (const line of [0, 1, 2]) expect(s.linkAt(line, 1 + 8 * +(line < 2))?.uri).toBe('https://e.org/?u=x&v=https://e.org/abcd');

    // What follows an address that ends with its row, and is no part of it.
    for (const next of ['HTTP/1.1', '$ ', '# ls', '❯ git', '%']) {
      show('get https://e.org/ab', next);
      expect(s.linkAt(0, 6)).toMatchObject({ uri: 'https://e.org/ab' });
    }
    show('get https://e.org/ab', '#top HTTP');
    expect(s.linkAt(0, 6)?.uri).toBe('https://e.org/ab#top');

    // The next row is not held yet: whether the address goes on there is not known.
    const part = new RemoteScreen(COLS, ROWS, { joinFullRows: () => true });
    part.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    part.scrollLines(4);
    part.apply(wireFrame('rows', { lines: [lineAt(6, 0, 'https://e.org/abcdef')] }));
    expect(part.linkAt(0, 3)).toBeUndefined();
    part.apply(wireFrame('rows', { lines: [lineAt(7, 0, 'gh and more')] }));
    expect(part.linkAt(0, 3)?.uri).toBe('https://e.org/abcdefgh');
  });

});
