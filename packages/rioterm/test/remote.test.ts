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
  type WireInput,
} from '../src/remote-entry.js';
import { installRecordingContext } from './canvas-context.js';
import { cursorAt as cursor, wireFrame, type LooseFrame, type LooseLine } from './wire-frames.js';

function snapshot(lines: LooseLine[], extra: LooseFrame = {}) {
  return wireFrame('snapshot', { cols: 10, rows: 4, lines, ...extra });
}

const cell = (snap: ReturnType<RemoteScreen['snapshot']>, row: number, col: number) =>
  Array.from(snap.cells.subarray((row * snap.cols + col) * CELL_WORDS, (row * snap.cols + col + 1) * CELL_WORDS));

describe('RemoteScreen', () => {
  it('packs wide, emoji and decomposed cells from the VT widths; cursor after 한🚀é is col 5', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(
      snapshot([{ y: 0, runs: [{ x: 0, text: '한🚀e\u0301', widths: [2, 2, 1, 0] }] }], {
        cursor: cursor(0, 5),
      }),
    );
    const snap = s.snapshot();
    expect(s.textRow(0)).toBe('한🚀e\u0301');
    expect((cell(snap, 0, 0)[0] >>> 21) & 3).toBe(WIDE_WIDE);
    expect((cell(snap, 0, 1)[0] >>> 21) & 3).toBe(WIDE_SPACER);
    expect(cell(snap, 0, 2)[0] & 0x1fffff).toBe(0x1f680);
    expect(cell(snap, 0, 4)[0] & CELL_HAS_CLUSTER).toBe(CELL_HAS_CLUSTER);
    expect(s.clusterText(0, 4)).toBe('e\u0301');
    expect([snap.cursorLine, snap.cursorCol]).toEqual([0, 5]);
  });

  it('joins ZWJ sequences by per-code-point widths; v0 per-grapheme widths are refused', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const s = new RemoteScreen(10, 4);
    s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: family + '|', widths: [2, 0, 0, 0, 0, 1] }] }]));
    expect(s.clusterText(0, 0)).toBe(family);
    expect(s.textRow(0)).toBe(family + '|');
    expect(s.snapshot().cells[2 * CELL_WORDS] & 0x1fffff).toBe(0x7c);
    // One width per grapheme (v0) is not a v1 run: refused, nothing changes.
    expect(s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: family + '|', widths: [2, 1] }] }], { seq: 2 }))).toBe(false);
    expect(s.protocolErrors).toBe(1);
    expect(s.textRow(0)).toBe(family + '|');
  });

  it('maps colours and attributes', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(
      snapshot([{ y: 0, runs: [{ x: 1, text: 'ab', fg: 'ansi:1', bg: '#0180ff', flags: 1 | 8 }] }]),
    );
    const c = cell(s.snapshot(), 0, 1);
    expect(c[1]).toBe((COLOR_INDEXED << 24) | 1);
    expect(c[2]).toBe(((COLOR_RGB << 24) | 0x0180ff) >>> 0);
    expect(c[3]).toBe(STYLE_BOLD | STYLE_INVERSE);
  });

  it('a damage frame dirties only its rows; a seq gap or another epoch asks for a resync', () => {
    const s = new RemoteScreen(10, 4);
    let resyncs = 0;
    s.onResync(() => resyncs++);
    // Damage before any snapshot: there is nothing to apply it to.
    expect(s.apply(wireFrame('damage', { seq: 1 }))).toBe(false);
    expect(resyncs).toBe(1);
    s.apply(snapshot([]));
    s.snapshot();
    s.apply(wireFrame('damage', { seq: 2, cursor: cursor(2, 1), lines: [{ y: 2, runs: [{ x: 0, text: 'x' }] }] }));
    expect(s.snapshot().dirtyRows).toEqual([false, false, true, false]);
    expect(s.apply(wireFrame('damage', { seq: 9 }))).toBe(false);
    expect(resyncs).toBe(2);
    // seq 3 follows, but from an epoch this view does not have.
    expect(s.apply(wireFrame('damage', { seq: 3, epoch: 1 }))).toBe(false);
    expect(resyncs).toBe(3);
    expect(s.apply(wireFrame('damage', { seq: 3 }))).toBe(true);
  });

  it('a snapshot of another size reallocates the grid', () => {
    const s = new RemoteScreen(10, 4);
    s.apply(snapshot([{ y: 1, runs: [{ x: 15, text: 'end' }] }], { cols: 20, rows: 2 }));
    const snap = s.snapshot();
    expect([snap.cols, snap.rows, snap.cells.length]).toEqual([20, 2, 20 * 2 * CELL_WORDS]);
    expect(s.textRow(1)).toBe(' '.repeat(15) + 'end');
  });

  it('rejects a run whose widths do not match its text, and undecodable bytes', () => {
    const s = new RemoteScreen(10, 4);
    let resyncs = 0;
    s.onResync(() => resyncs++);
    expect(s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: 'abc', widths: [1] }] }]))).toBe(false);
    expect(s.protocolErrors).toBe(1);
    expect(resyncs).toBe(1);
    expect(s.apply(new Uint8Array([2, 1]))).toBe(false);
    expect(s.protocolErrors).toBe(2);
    expect(resyncs).toBe(2);
  });

  it('addresses rows by stable id: scrolling requests missing history, selection follows its row', () => {
    const asked: Array<[number, number]> = [];
    const s = new RemoteScreen(10, 4, { requestRows: (start, count) => asked.push([start, count]), overscan: 0 });
    const text = (id: number) => ({ x: 0, text: `r${id}` });
    const live = (top: number): LooseLine[] => [0, 1, 2, 3].map((y) => ({ y, runs: [text(top + y)] }));
    s.apply(snapshot(live(10), { topId: 10, scrollbackLen: 10 }));
    s.snapshot();
    // Select row id 11 (viewport line 1), then the screen scrolls by one.
    s.selectionBegin(1, 0);
    s.selectionUpdate(1, 2);
    s.apply(wireFrame('damage', { seq: 2, topId: 11, scrollbackLen: 11, cursor: cursor(3, 0), lines: live(11) }));
    const snap = s.snapshot();
    expect(snap.selection).toMatchObject({ startLine: 0, endLine: 0 });
    expect(s.getSelection()).toBe('r11');
    // Two lines into history: the view holds id 10 (old live row) but has never seen id 9.
    s.scrollLines(2);
    s.snapshot();
    expect(asked).toEqual([[9, 1]]);
    // A rows answer from another epoch is dropped; from this one it lands.
    expect(s.apply(wireFrame('rows', { seq: 2, epoch: 5, lines: [{ y: 0, id: 9, runs: [{ x: 0, text: 'stale' }] }] }))).toBe(false);
    expect(s.apply(wireFrame('rows', { seq: 2, lines: [{ y: 0, id: 9, runs: [text(9)] }] }))).toBe(true);
    s.snapshot();
    expect(s.textRow(0)).toBe('r9');
    expect(s.displayOffset()).toBe(2);
  });

  it('resolves OSC 8 links from the frame link table', () => {
    const s = new RemoteScreen(20, 2);
    s.apply(
      snapshot(
        [{ y: 0, runs: [{ x: 0, text: 'see ' }, { x: 4, text: 'docs', link: 7 }] }],
        { cols: 20, rows: 2, links: [{ id: 7, uri: 'https://example.com/docs' }] },
      ),
    );
    expect(s.linkAt(0, 5)).toMatchObject({ uri: 'https://example.com/docs', kind: 'osc8', startCol: 4, endCol: 7, text: 'docs' });
    expect(s.linkAt(0, 1)).toBeUndefined();
  });

  it('reports the text a link shows, so a host can tell it from the target', () => {
    // OSC 8 text that wraps keeps one text; a detected URL's text is the URL.
    const s = new RemoteScreen(10, 3);
    s.apply(
      snapshot(
        [
          { y: 0, wrapped: true, runs: [{ x: 0, text: 'go ' }, { x: 3, text: 'https:/', link: 1 }] },
          { y: 1, runs: [{ x: 0, text: '/a.io', link: 1 }, { x: 5, text: ' ok' }] },
          { y: 2, runs: [{ x: 0, text: 'x ' }, { x: 2, text: 'here', link: 2 }] },
        ],
        { cols: 10, rows: 3, links: [{ id: 1, uri: 'https://a.io' }, { id: 2, uri: 'https://evil.example/' }] },
      ),
    );
    expect(s.linkAt(0, 4)).toMatchObject({ kind: 'osc8', text: 'https://a.io' });
    expect(s.linkAt(1, 1)).toMatchObject({ kind: 'osc8', text: 'https://a.io' });
    expect(s.linkAt(2, 3)).toMatchObject({ kind: 'osc8', uri: 'https://evil.example/', text: 'here' });

    const u = new RemoteScreen(30, 1);
    u.apply(snapshot([{ y: 0, runs: [{ x: 0, text: 'see https://e.org/a.' }] }], { cols: 30, rows: 1 }));
    expect(u.linkAt(0, 6)).toMatchObject({ kind: 'url', uri: 'https://e.org/a', text: 'https://e.org/a' });
  });

  it('a wide character that did not fit leaves no space in the copied text or in an address', () => {
    const wide = (x: number, text: string) => ({ x, text, widths: [...text].map(() => 2) });
    const s = new RemoteScreen(5, 5);
    s.apply(
      snapshot(
        [
          { y: 0, wrapped: true, runs: [wide(0, '가나')] },
          // Here the program wrote a space in the last column.
          { y: 1, wrapped: true, runs: [{ ...wide(0, '다라'), text: '다라 ', widths: [2, 2, 1] }] },
          { y: 2, runs: [wide(0, '마')] },
        ],
        { cols: 5, rows: 5 },
      ),
    );
    s.selectionBegin(0, 0);
    s.selectionUpdate(2, 4);
    expect(s.getSelection()).toBe('가나다라 마');

    const u = new RemoteScreen(17, 2);
    u.apply(
      snapshot(
        [
          { y: 0, wrapped: true, runs: [{ x: 0, text: 'https://e.org/w/' }] },
          { y: 1, runs: [wide(0, '한국')] },
        ],
        { cols: 17, rows: 2 },
      ),
    );
    expect(u.linkAt(0, 3)).toMatchObject({ uri: 'https://e.org/w/한국' });
  });

  it('drives CanvasRenderer: one damaged row repaints one row', () => {
    installRecordingContext();
    const s = new RemoteScreen(10, 4);
    const paints: PaintInfo[] = [];
    const r = new CanvasRenderer(s, { onPaint: (p) => paints.push(p) });
    s.apply(snapshot([{ y: 0, runs: [{ x: 0, text: 'hi' }] }], { cursor: cursor(0, 2) }));
    r.render();
    expect(paints.at(-1)!.rows).toBe(4);
    s.apply(wireFrame('damage', { seq: 2, cursor: cursor(0, 3), lines: [{ y: 0, runs: [{ x: 0, text: 'hi!' }] }] }));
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
      { type: 'key', key: 'Enter', code: '', mods: { shift: false, ctrl: false, alt: false, meta: false }, action: 'press' },
      { type: 'key', key: 'c', code: '', mods: { shift: false, ctrl: true, alt: false, meta: false }, action: 'press' },
      { type: 'text', data: '한' },
    ]);
    h.dispose();
    parent.remove();
  });

  it('asks for its size again when a frame of the former size came in between', () => {
    installRecordingContext();
    const parent = document.body.appendChild(document.createElement('div'));
    let width = 960;
    Object.defineProperty(parent, 'clientWidth', { get: () => width });
    Object.defineProperty(parent, 'clientHeight', { value: 400 });
    const asked: number[] = [];
    const h = mountRemote(parent, { role: 'owner', fontSize: 14, autoFocus: false, onResize: (cols) => asked.push(cols) });
    h.setFont({});
    const wide = h.screen.options.cols, rows = h.screen.options.rows;
    asked.length = 0;
    width = 480;
    h.setFont({});
    h.apply(wireFrame('snapshot', { cols: wide, rows, lines: [] })); // sent before the program was resized
    expect(h.screen.options.cols).toBe(wide);
    width = 960;
    h.setFont({});
    expect(asked).toEqual([wide / 2, wide]);
    h.setFont({});
    expect(asked.length).toBe(2);
    h.dispose();
    parent.remove();
  });

  it('observer has no input surface and never sends', () => {
    installRecordingContext();
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const sent: unknown[] = [];
    const h = mountRemote(parent, { role: 'observer', onInput: (e) => sent.push(e), onResize: (c, r) => sent.push([c, r]) });
    expect(parent.querySelector('textarea')).toBeNull();
    h.screen.resize(40, 10);
    expect(sent).toEqual([]);
    h.dispose();
    parent.remove();
  });
});
