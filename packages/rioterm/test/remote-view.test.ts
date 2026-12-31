// @vitest-environment happy-dom
//
// Per-view behaviour of a remote VT view: viewport over row ids (follow
// bottom without pulling readers away, overscan requests), selection
// (drag, word, line, shift-extend, copy through the host), links (OSC 8
// and URLs, modifier, scaled observer), search highlight, cursor focus
// styles, host theme, accessibility mirror, pause/resume, and the input
// events a view sends. Nothing here is VT state: the VT is the frames.

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CanvasRenderer,
  DEFAULT_WORD_SEPARATORS,
  RemoteScreen,
  defaultTheme,
  mountRemote,
  renderStaticRows,
  type MountRemoteOptions,
  type RemoteHandle,
  type WireFrame,
  type WireInput,
  type WireModes,
} from '../src/remote-entry.js';
import { installRecordingContext, type RecordingContext } from './canvas-context.js';
import { pointerInit } from './pointer.js';
import { NO_MODES, cursorAt, wireFrame, type LooseFrame, type LooseLine } from './wire-frames.js';

const COLS = 20;
const ROWS = 4;
const text = (s: string) => {
  const widths = [...s].map((c) => (/[가-힣。]/u.test(c) ? 2 : 1));
  return widths.some((w) => w !== 1) ? { x: 0, text: s, widths } : { x: 0, text: s };
};
const lineAt = (id: number, y: number, s: string, wrapped = false): LooseLine => ({ y, id, wrapped, runs: s ? [text(s)] : [] });
const live = (top: number, rows: string[]) => rows.map((s, y) => lineAt(top + y, y, s));

// Row ids start at 0 and the VT keeps them all: scrollbackLen = topId.
function snapshot(top: number, rows: string[], extra: LooseFrame = {}): WireFrame {
  return wireFrame('snapshot', { cols: COLS, rows: ROWS, topId: top, scrollbackLen: top, lines: live(top, rows), ...extra });
}

let seq = 1;
function damage(top: number, rows: string[], extra: LooseFrame = {}): WireFrame {
  return wireFrame('damage', { seq: ++seq, cols: COLS, rows: ROWS, topId: top, scrollbackLen: top, lines: live(top, rows), ...extra });
}
const modes = (m: Partial<WireModes>): WireModes => ({ ...NO_MODES, ...m });

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  seq = 1;
});

function onAMac() {
  const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
  Object.defineProperty(globalThis.navigator, 'platform', { value: 'MacIntel', configurable: true });
  cleanups.push(() => (desc ? Object.defineProperty(globalThis.navigator, 'platform', desc) : delete (globalThis.navigator as unknown as Record<string, unknown>).platform));
}

function fakeTime() {
  vi.useFakeTimers();
  cleanups.push(() => vi.useRealTimers());
}

/** happy-dom has no `wheelDelta`. */
const wheelDeltas = (init: object) => Object.fromEntries(Object.entries(init).filter(([k]) => k.startsWith('wheelDelta')));

function mount(opts: MountRemoteOptions = {}) {
  const ctx = installRecordingContext();
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const sent: WireInput[] = [];
  const h = mountRemote(parent, { cols: COLS, rows: ROWS, autoFocus: false, onInput: (e) => sent.push(e), ...opts });
  cleanups.push(() => {
    h.dispose();
    parent.remove();
  });
  const cw = h.renderer.cellWidth;
  const ch = h.renderer.cellHeight;
  const at = (row: number, col: number) => ({ clientX: col * cw + 1, clientY: row * ch + 1 });
  const container = parent.firstElementChild as HTMLElement;
  const held = pointerInit(() => cw);
  const mouse = (type: string, row: number, col: number, init: MouseEventInit = {}) => {
    const E = type === 'wheel' ? WheelEvent : MouseEvent;
    const full = { bubbles: true, cancelable: true, ...at(row, col), ...held(type, col, init), ...init };
    const e = new E(type, full);
    // happy-dom's WheelEvent is not a MouseEvent (browsers' is): give it the
    // pointer position and modifiers a browser would carry.
    if (type === 'wheel') {
      const m = full as MouseEventInit;
      for (const [k, v] of Object.entries({ clientX: m.clientX, clientY: m.clientY, shiftKey: !!m.shiftKey, ctrlKey: !!m.ctrlKey, altKey: !!m.altKey, metaKey: !!m.metaKey, ...wheelDeltas(init) })) {
        if ((e as unknown as Record<string, unknown>)[k] !== v) Object.defineProperty(e, k, { value: v });
      }
    }
    (type === 'mousedown' || type === 'wheel' ? h.renderer.canvas : window).dispatchEvent(e);
    return e;
  };
  return { h, ctx, sent, mouse, container, parent };
}

// ------------------------------------------------------------ selection

describe('per-view selection', () => {
  it('stays while a key is pressed that no program gets', () => {
    const { h, sent, container } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    h.scrollLines(2);
    h.selectAll();
    const press = (key: string, code = key) => {
      const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
      container.querySelector('textarea')!.dispatchEvent(e);
      return e.defaultPrevented;
    };
    for (const key of ['NumLock', 'ScrollLock', 'AudioVolumeUp', 'PrintScreen', 'Copy']) expect(press(key)).toBe(false);
    expect([h.screen.hasSelection(), h.screen.displayOffset(), sent]).toEqual([true, 2, []]);
    // The keypad's 5 without Num Lock.
    expect(press('Clear', 'Numpad5')).toBe(true);
    expect([h.screen.hasSelection(), h.screen.displayOffset()]).toEqual([false, 0]);
    for (const key of ['F5', 'Insert', 'PageUp', 'Escape']) expect(press(key)).toBe(true);
    expect(sent).toHaveLength(5);
  });

  it('tells the host what a person selected, when the pointer lets go', () => {
    const told: string[] = [];
    const { h, mouse } = mount({ onSelect: (t) => told.push(t), rightClickSelectsWord: true });
    h.apply(snapshot(0, ['hello world', 'second', '', '']));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 4);
    expect(told).toEqual([]);
    mouse('mouseup', 0, 4);
    mouse('mousedown', 1, 3);
    mouse('mouseup', 1, 3); // a click selects nothing
    mouse('mousedown', 0, 7, { button: 2 });
    mouse('mousedown', 0, 7, { button: 2 }); // in the selection
    h.selectAll(); // the host's own
    expect(told).toEqual(['hello', 'world']);
  });

  it('tells it again when the rows came in which it goes on', () => {
    const told: number[] = [];
    let ask: [number, number] = [0, 0];
    const { h, mouse } = mount({ onSelect: (t) => told.push(t.length), requestRows: (from, n) => (ask = [from, n]) });
    const row = (id: number) => lineAt(id, Math.max(0, id - 10), 'y'.repeat(COLS), id < 13);
    h.apply(snapshot(10, [], { lines: [10, 11, 12, 13].map(row) }));
    mouse('mousedown', 0, 0, { detail: 2 });
    mouse('mouseup', 0, 0);
    expect(told).toEqual([4 * COLS]);
    h.apply(wireFrame('rows', { cols: COLS, lines: Array.from({ length: ask[1] }, (_, i) => row(ask[0] + i)) }));
    expect(told).toEqual([4 * COLS, 14 * COLS]);
    h.apply(damage(10, []));
    expect(told).toHaveLength(2);
  });

  it.each([
    ['of a selection that is no more', (h: RemoteHandle) => h.selectAll()],
    ['a minute later', () => void vi.advanceTimersByTime(60_000)],
  ])('but not %s', (_when, act) => {
    fakeTime();
    const told: string[] = [];
    let ask: [number, number] = [0, 0];
    const { h, mouse } = mount({ onSelect: (t) => told.push(t), requestRows: (from, n) => (ask = [from, n]) });
    const row = (id: number) => lineAt(id, Math.max(0, id - 10), 'y'.repeat(COLS), id < 13);
    h.apply(snapshot(10, [], { lines: [10, 11, 12, 13].map(row) }));
    mouse('mousedown', 0, 0, { detail: 2 });
    mouse('mouseup', 0, 0);
    act(h);
    h.apply(wireFrame('rows', { cols: COLS, lines: Array.from({ length: ask[1] }, (_, i) => row(ask[0] + i)) }));
    expect(told).toHaveLength(1);
  });

  it('drag selects; a plain click selects nothing and clears', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(0, ['hello world', 'second', '', '']));
    mouse('mousedown', 0, 0);
    mouse('mouseup', 0, 0);
    expect(h.screen.hasSelection()).toBe(false);
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 4);
    mouse('mouseup', 0, 4);
    expect(h.getSelection()).toBe('hello');
    mouse('mousedown', 1, 3);
    mouse('mouseup', 1, 3);
    expect(h.screen.hasSelection()).toBe(false);
  });

  it('double click selects a word, triple click the logical line across soft wraps', () => {
    const { h, mouse } = mount();
    h.apply(
      wireFrame('snapshot', {
        cols: COLS,
        rows: ROWS,
        // A soft-wrapped row is full to its last column (20).
        lines: [lineAt(0, 0, 'ls -la /tmp/fooooo/b', true), lineAt(1, 1, 'ar done'), lineAt(2, 2, 'next'), lineAt(3, 3, '')],
      }),
    );
    mouse('mousedown', 0, 9, { detail: 2 });
    mouse('mouseup', 0, 9);
    // The word continues over the wrap.
    expect(h.getSelection()).toBe('/tmp/fooooo/bar');
    mouse('mousedown', 1, 2, { detail: 3 });
    mouse('mouseup', 1, 2);
    expect(h.getSelection()).toBe('ls -la /tmp/fooooo/bar done');
  });

  it('double click selects a word whose wide character did not fit in the last column, from either side', () => {
    const { h, mouse } = mount({ cols: 9 });
    h.apply(wireFrame('snapshot', { cols: 9, rows: ROWS, lines: [lineAt(0, 0, '가나다라', true), lineAt(1, 1, '마바사'), lineAt(2, 2, ''), lineAt(3, 3, '')] }));
    for (const [row, col] of [[0, 2], [1, 2]]) {
      mouse('mousedown', row, col, { detail: 2 });
      mouse('mouseup', row, col);
      expect(h.getSelection()).toBe('가나다라마바사');
    }
  });

  it('double click takes both cells of full-width punctuation, from either', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(0, ['안녕。다음', '', '', '']));
    for (const col of [4, 5]) {
      mouse('mousedown', 0, col, { detail: 2 });
      mouse('mouseup', 0, col);
      expect([h.getSelection(), h.screen.selectionRange()?.start.col, h.screen.selectionRange()?.end.col]).toEqual(['。', 4, 5]);
    }
  });

  it('a word selection extends by whole words; shift-click extends', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(0, ['one two three four', '', '', '']));
    mouse('mousedown', 0, 5, { detail: 2 }); // "two"
    mouse('mousemove', 0, 15); // inside "four"
    mouse('mouseup', 0, 15);
    expect(h.getSelection()).toBe('two three four');
    h.clearSelection();
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 2);
    mouse('mouseup', 0, 2);
    mouse('mousedown', 0, 6, { shiftKey: true });
    mouse('mouseup', 0, 6);
    expect(h.getSelection()).toBe('one two');
  });

  it('a word ends at a table’s lines, at < > | and full-width punctuation, and before the end of the sentence', () => {
    const { h, mouse } = mount({ cols: 40 });
    const word = (line: string, on: string, options = {}) => {
      const widths = [...line].map((c) => (/[\u3000-\u30ff\uac00-\ud7a3\uff00-\uff60]/.test(c) ? 2 : 1));
      h.setOptions(options);
      h.apply(snapshot(0, [], { cols: 40, lines: [{ y: 0, id: 0, runs: [{ x: 0, text: line, widths }] }] }));
      const col = widths.slice(0, [...line].indexOf(on)).reduce((a, b) => a + b, 0);
      mouse('mousedown', 0, col, { detail: 2 });
      mouse('mouseup', 0, col);
      return h.getSelection();
    };
    expect(word('│name│size│', 'n')).toBe('name');
    expect(word('│name│size│', 'n', { wordSeparators: ' ' })).toBe('name');
    h.setOptions({ wordSeparators: DEFAULT_WORD_SEPARATORS });
    expect(word('cat<in|wc>out', 'n')).toBe('in');
    expect(word('「가나」다', '가')).toBe('가나');
    expect(word('at a.ts:12:3: bad', 's')).toBe('a.ts:12:3');
    expect(word('see foo.', 'f')).toBe('foo');
    // On the full stop itself the person means it; `..` is a name.
    expect(word('see foo.', '.')).toBe('foo.');
    expect(word('cd ../.. now', '/')).toBe('../..');
    expect(word('wait ... for', '.')).toBe('...');
  });

  it('a wide glyph is selected whole', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(0, ['a 한글 b', '', '', '']));
    mouse('mousedown', 0, 3, { detail: 2 }); // spacer half of 한
    mouse('mouseup', 0, 3);
    expect(h.getSelection()).toBe('한글');
  });

  it('copies through the host only on request, or on select with copyOnSelect', () => {
    const copied: Array<[string, unknown]> = [];
    const { h, mouse, container } = mount({ onCopy: (t, r) => copied.push([t, r]) });
    h.apply(snapshot(5, ['hello world', '', '', '']));
    mouse('mousedown', 0, 6);
    mouse('mousemove', 0, 10);
    mouse('mouseup', 0, 10);
    expect(copied).toEqual([]);
    const ta = container.querySelector('textarea')!;
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(copied).toEqual([['world', { start: { rowId: 5, col: 6 }, end: { rowId: 5, col: 10 }, block: false }]]);

    const auto: string[] = [];
    const second = mount({ onCopy: (t) => auto.push(t), copyOnSelect: true });
    second.h.apply(snapshot(0, ['abc', '', '', '']));
    second.mouse('mousedown', 0, 0);
    second.mouse('mousemove', 0, 1);
    second.mouse('mouseup', 0, 1);
    expect(auto).toEqual(['ab']);
  });

  it('selection keeps its rows while output scrolls (row ids), and dies on reflow (new epoch)', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    mouse('mousedown', 1, 0);
    mouse('mousemove', 1, 2);
    mouse('mouseup', 1, 2);
    h.apply(damage(12, ['r12', 'r13', 'r14', 'r15']));
    expect(h.getSelection()).toBe('r11');
    // A resync snapshot of the same epoch keeps it.
    h.apply(snapshot(12, ['r12', 'r13', 'r14', 'r15'], { seq: 5 }));
    expect(h.screen.hasSelection()).toBe(true);
    h.apply(snapshot(12, ['x', '', '', ''], { seq: 6, epoch: 1, cols: COLS + 5 }));
    expect(h.screen.hasSelection()).toBe(false);
  });
});

// ------------------------------------------------------------ links

describe('what a selection holds', () => {
  const select = ({ mouse }: ReturnType<typeof mount>, from: [number, number], to: [number, number], init: MouseEventInit = {}) => {
    mouse('mousedown', ...from, init);
    mouse('mousemove', ...to, init);
    mouse('mouseup', ...to, init);
  };

  it('a tab is copied with the blanks it passed; as columns where those count', () => {
    const v = mount();
    v.h.apply(snapshot(0, ['a\t      b\t  c', '\tall:   x', '', '']));
    select(v, [0, 0], [0, 19]);
    expect(v.h.getSelection()).toBe('a\tb\tc');
    select(v, [0, 3], [1, 19]);
    expect(v.h.getSelection()).toBe('     b\tc\n\tall:   x');
    select(v, [0, 0], [1, 9], { altKey: true });
    expect(v.h.getSelection()).toBe('a       b\n all:   x');
    v.mouse('mousedown', 0, 0, { detail: 2 });
    v.mouse('mouseup', 0, 0);
    expect(v.h.getSelection()).toBe('a');
    // Written where the line was longer: `delta` stood at 32, and 30 letters before the other tab.
    const wrapped = (rows: string[]) => {
      v.h.apply(snapshot(0, [], { epoch: 9, lines: rows.map((s, i) => lineAt(i, i, s, i === 0)) }));
      select(v, [0, 0], [1, 19]);
      return v.h.getSelection();
    };
    expect(wrapped(['x'.repeat(20), 'yyyy\t       z'.slice(0, 13), '', ''])).toBe(`${'x'.repeat(20)}yyyy\tz`);
    // Any line that a narrower window broke, with wide characters that do not fit at the end of a row.
    let random = 7;
    const pick = (n: number) => (random = (random * 48271) % 2147483647) % n;
    const words = ['the end', 'word', 'a', 'x1', '한', '글자', '값은 이것'];
    for (let round = 0; round < 600; round++) {
      let line = '';
      for (let i = pick(8) + 1; i > 0; i--) line += words[pick(words.length)] + '\t'.repeat(pick(3) + 1);
      line += '끝z';
      const cols = 9 + pick(round % 2 ? 12 : 60);
      const rows = [''];
      let [at, used] = [0, 0];
      const put = (c: string, w: number) => {
        if (used + w > cols) {
          rows.push('');
          used = 0;
        }
        rows[rows.length - 1] += c;
        used += w;
        at += w;
      };
      for (const c of line) {
        put(c, c >= '가' ? 2 : 1);
        if (c === '\t') while (at % 8) put('_', 1);
      }
      // The VT sends no blanks at the end of a row that nobody wrote.
      const lines = rows.map((r, i) => lineAt(i, i, r.replace(/_+$/, '').replaceAll('_', ' '), i < rows.length - 1));
      const screen = new RemoteScreen(cols, rows.length);
      screen.apply(wireFrame('snapshot', { cols, rows: rows.length, lines }));
      screen.selectAll();
      expect(screen.getSelection(), `${cols} columns`).toBe(line);
      const block = renderStaticRows(document.createElement('div'), wireFrame('rows', { cols, lines }));
      expect(block.text(), `${cols} columns`).toBe(line);
    }
    // A program that shows a file writes its tabs as blanks, and moves over blanks with tabs.
    v.h.apply(snapshot(0, ['a\t      b', '', '', ''], { epoch: 1, altScreen: true }));
    select(v, [0, 0], [0, 19]);
    expect(v.h.getSelection()).toBe('a       b');
    // There a tab adds nothing where a wide character did not fit.
    const alt = new RemoteScreen(12, 2);
    alt.apply(wireFrame('snapshot', { cols: 12, rows: 2, altScreen: true, lines: [lineAt(0, 0, 'a\t  efghijk', true), lineAt(1, 1, '한z')] }));
    alt.selectionBegin(0, 4);
    alt.selectionUpdate(1, 11);
    expect(alt.getSelection()).toBe('efghijk한z');
  });

  it('is copied by what is still here when its first row has gone out of the view', () => {
    const copied: unknown[] = [];
    const v = mount({ onCopy: (...told) => copied.push(told) });
    const rows = (top: number) => [0, 1, 2, 3].map((i) => `row ${top + i}`);
    v.h.apply(snapshot(0, rows(0)));
    select(v, [1, 4], [2, 4]);
    expect(v.h.getSelection()).toBe('1\nrow 2');
    for (let top = 1; top < 60; top++) v.h.apply(damage(top, rows(top)));
    expect(v.h.screen.selectionRange()).not.toBeNull();
    expect(v.h.screen.selectionHeld()).toBe(false);
    expect(() => v.h.getSelection()).not.toThrow();
    // Nothing of it is here: the host is told all the same, and asks the VT.
    v.h.apply(snapshot(0, rows(0), { epoch: 1 }));
    seq = 1;
    select(v, [1, 4], [1, 4]);
    for (let top = 1; top < 60; top++) v.h.apply(damage(top, rows(top), { epoch: 1 }));
    expect(v.h.getSelection()).toBe('');
    expect(v.h.copySelection()).toBe(true);
    expect(copied.at(-1)).toEqual(['', { start: { rowId: 1, col: 4 }, end: { rowId: 1, col: 4 }, block: false }]);
  });

  it('is given up when other text is drawn in its place, not when the same is or during a drag', () => {
    fakeTime();
    const v = mount();
    const draw = (top: number, rows: string[]) => {
      v.h.apply(damage(top, rows));
      vi.advanceTimersByTime(400);
      return v.h.getSelection();
    };
    v.h.apply(snapshot(0, ['one', 'two', 'three', '']));
    select(v, [1, 0], [1, 2]);
    expect(draw(0, ['ONE', 'two   ', 'four', ''])).toBe('two');
    // Cleared and written again.
    v.h.apply(damage(0, ['', '', '', '']));
    expect(draw(0, ['ONE', 'two', 'four', ''])).toBe('two');
    expect(draw(2, ['four', '', 'x', ''])).toBe('two');
    v.h.selectAll();
    expect(draw(2, ['five', '', 'x', ''])).toContain('five');
    v.mouse('mousedown', 0, 0);
    v.mouse('mousemove', 0, 3);
    expect(draw(2, ['six!', '', 'x', ''])).toBe('six!');
    v.mouse('mousemove', 0, 2);
    v.mouse('mouseup', 0, 2);
    expect(draw(2, ['six?', '', 'x', ''])).toBe('six');
    expect(draw(2, ['new', '', 'x', ''])).toBeUndefined();
  });

  it('a word and a line are whole, also in rows this view has not', () => {
    const rows = ['x '.padEnd(COLS, '-'), ...Array(900).fill('y'.repeat(COLS)), 'end of it', 'last', '', '', ''];
    const line = (id: number) => lineAt(id, 0, rows[id], id <= 900);
    const asked: Array<[number, number]> = [];
    const { h, mouse } = mount({ requestRows: (from, n) => asked.push([from, n]) });
    const top = rows.length - ROWS;
    const answer = () => {
      while (asked.length) {
        const [from, n] = asked.shift()!;
        // Output comes in between.
        h.apply(damage(top, []));
        h.apply(wireFrame('rows', { cols: COLS, lines: Array.from({ length: n }, (_, i) => line(from + i)) }));
        h.renderer.render();
      }
    };
    h.apply(snapshot(top, rows.slice(top)));
    h.scrollToRow(500, 'top');
    h.renderer.render();
    answer();
    const ends = () => {
      const { start, end } = h.screen.selectionRange()!;
      return [start.rowId, start.col, end.rowId, end.col];
    };
    mouse('mousedown', 1, 5, { detail: 2 });
    mouse('mouseup', 1, 5);
    answer();
    expect(ends()).toEqual([0, 2, 901, 2]);
    mouse('mousedown', 1, 5, { detail: 3 });
    mouse('mouseup', 1, 5);
    answer();
    expect(ends()).toEqual([0, 0, 901, COLS - 1]);
  });

  it('Shift+click selects from the last click, however far the view went, until a key is pressed', () => {
    const { h, mouse } = mount({ scrollbar: false });
    h.apply(snapshot(50, ['abcdef', 'b', 'c', 'd']));
    const click = (row: number, col: number, init: MouseEventInit = {}) => {
      mouse('mousedown', row, col, init);
      mouse('mouseup', row, col, init);
    };
    click(0, 2);
    h.scrollLines(20);
    click(1, 3, { shiftKey: true });
    expect(h.screen.selectionRange()).toMatchObject({ start: { rowId: 31, col: 4 }, end: { rowId: 50, col: 1 } });
    h.scrollToBottom();
    click(0, 2);
    document.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    click(1, 3, { shiftKey: true });
    expect(h.screen.hasSelection()).toBe(false);
  });
});

describe('a drag', () => {
  it('goes on while the wheel turns, also in a program that takes the wheel; another button does nothing', () => {
    const { h, mouse, sent } = mount({ macOptionClickForcesSelection: true, rightClickSelectsWord: true });
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { modes: modes({ mouse: 'drag', wheelToProgram: true }) }));
    const wheel = (up: number) => mouse('wheel', 1, 3, { deltaY: -up, deltaMode: WheelEvent.DOM_DELTA_LINE } as WheelEventInit);
    mouse('mousedown', 2, 0, { shiftKey: true, clientX: 1 });
    // Pressed, not moved: a click so far.
    wheel(1);
    expect(h.screen.hasSelection()).toBe(false);
    mouse('mousemove', 1, 3);
    wheel(10);
    expect(h.screen.selectionRange()).toMatchObject({ start: { rowId: 40 }, end: { rowId: 51 } });
    mouse('mousedown', 0, 0, { button: 2 });
    mouse('mouseup', 0, 0, { button: 2 });
    mouse('mousemove', 0, 3);
    expect(h.screen.selectionRange()).toMatchObject({ start: { rowId: 39 }, end: { rowId: 51 } });
    mouse('mouseup', 0, 3);
    expect(sent.filter((e) => e.type === 'mouse')).toEqual([]);
  });

  it('a program hears of each button that goes up', () => {
    fakeTime();
    const { h, mouse, sent } = mount();
    h.apply(snapshot(0, ['a', 'b', 'c', 'd'], { modes: modes({ mouse: 'drag' }) }));
    const heard = () => sent.splice(0).flatMap((e) => (e.type === 'mouse' ? [`${e.action.kind} ${e.button}`] : []));
    mouse('mousedown', 0, 0);
    mouse('mousedown', 0, 0, { button: 2 });
    mouse('mousemove', 0, 2);
    mouse('mouseup', 0, 2);
    mouse('mousemove', 0, 4);
    mouse('mouseup', 0, 4, { button: 2 });
    expect(heard()).toEqual(['press left', 'press right', 'move right', 'release left', 'move right', 'release right']);
    // One of them where no event told.
    mouse('mousedown', 0, 0);
    mouse('mousedown', 0, 0, { button: 2 });
    mouse('mousemove', 0, 2, { buttons: 2 });
    vi.advanceTimersByTime(200);
    mouse('mouseup', 0, 2, { button: 2 });
    expect(heard()).toEqual(['press left', 'press right', 'release left', 'release right']);
  });

  const px = (h: RemoteHandle, col: number) => ({ clientX: col * h.renderer.cellWidth });

  it('takes a cell once the pointer is past its middle, both ways, also in a block and a wide character', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(0, ['abcdefgh', '한글한글', 'ABCDEFGH', '']));
    const drag = (from: [number, number], to: [number, number], init: MouseEventInit = {}) => {
      mouse('mousedown', from[0], 0, { ...px(h, from[1]), ...init });
      mouse('mousemove', to[0], 0, { ...px(h, to[1]), ...init });
      mouse('mouseup', to[0], 0, { ...px(h, to[1]), ...init });
      return h.getSelection();
    };
    expect(drag([0, 1.2], [0, 4.2])).toBe('bcd');
    expect(drag([0, 1.8], [0, 4.8])).toBe('cde');
    expect(drag([0, 4.8], [0, 1.2])).toBe('bcde');
    expect(drag([0, 4.2], [0, 1.8])).toBe('cd');
    expect(drag([0, 2.1], [0, 2.4])).toBeUndefined();
    expect(drag([0, 2.1], [0, 2.9])).toBe('c');
    // Down to the edge of the next row: the row, and nothing of the next one.
    expect(drag([0, 0.2], [1, 0.2])).toBe('abcdefgh');
    expect(drag([1, 0.2], [0, 6.8])).toBe('h');
    expect(drag([1, 0.8], [1, 5.2])).toBe('한글한');
    expect(drag([1, 1.2], [1, 2.8])).toBeUndefined();
    expect(drag([0, 4.8], [2, 1.8], { altKey: true })).toBe('cde\n글한\nCDE');
  });

  it('goes on scrolling while it is held past the edge, faster the further it is', () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const { h, mouse } = mount({ overscan: 0 });
    const ch = h.renderer.cellHeight;
    h.renderer.element.getBoundingClientRect = () => new DOMRect(0, 0, COLS * h.renderer.cellWidth, ROWS * ch);
    h.apply(snapshot(1000, ['a', 'b', 'c', 'd']));
    const scrolled = (ms: number) => {
      const before = h.screen.displayOffset();
      vi.advanceTimersByTime(ms);
      return h.screen.displayOffset() - before;
    };
    mouse('mousedown', 2, 0);
    mouse('mousemove', 0, 0, { clientY: -1 });
    expect(h.screen.displayOffset()).toBe(1);
    const slow = scrolled(1000);
    expect(slow).toBeGreaterThan(5);
    mouse('mousemove', 0, 0, { clientY: -4 * ch });
    const fast = scrolled(1000);
    expect(fast).toBeGreaterThan(5 * slow);
    expect(h.screen.selectionRange()).toMatchObject({ start: { rowId: 1000 - 1 - slow - fast }, end: { rowId: 1001 } });
    // Back inside it stands still; below it goes down again, until the button goes up.
    mouse('mousemove', 1, 0);
    expect(scrolled(1000)).toBe(0);
    mouse('mousemove', 0, 0, { clientY: 5 * ch });
    expect(scrolled(1000)).toBeLessThan(-5);
    mouse('mouseup', 0, 0, { clientY: 5 * ch });
    expect(scrolled(1000)).toBe(0);
  });

  it('ends where the button went up unseen, for the view and for the program', () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const copied: string[] = [];
    const { h, mouse, sent } = mount({ onCopy: (t) => copied.push(t), copyOnSelect: true });
    h.apply(snapshot(0, ['hello world', '', '', '']));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 4);
    // The mouse is up before its last moves are handled: the `mouseup` that follows has the place.
    mouse('mousemove', 0, 9, { buttons: 0 });
    expect(copied).toEqual([]);
    mouse('mouseup', 0, 10);
    expect(h.getSelection()).toBe('hello world');
    // None follows.
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 4);
    mouse('mousemove', 0, 9, { buttons: 0 });
    vi.advanceTimersByTime(200);
    mouse('mousemove', 0, 10);
    expect(h.getSelection()).toBe('hello');
    // A window that comes to the front takes it.
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 2);
    window.dispatchEvent(new Event('blur'));
    mouse('mousemove', 0, 10);
    expect(copied).toEqual(['hello world', 'hello', 'hel']);
    // Another session has other rows.
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 2);
    h.forget();
    mouse('mousemove', 0, 10);
    mouse('mouseup', 0, 10);
    expect([h.screen.hasSelection(), copied.length]).toEqual([false, 3]);

    h.apply(snapshot(0, ['hello world', '', '', ''], { modes: modes({ mouse: 'drag' }) }));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 1, 2, { buttons: 0 });
    vi.advanceTimersByTime(200);
    mouse('mouseup', 1, 2);
    expect(sent.flatMap((e) => (e.type === 'mouse' ? [[e.action.kind, e.button, e.row]] : []))).toEqual([['press', 'left', 0], ['release', 'left', 1]]);
    // What was pressed in the program of another session is not let go in this one's.
    mouse('mousedown', 0, 0);
    const before = sent.length;
    h.forget();
    h.apply(snapshot(0, ['hello world', '', '', ''], { modes: modes({ mouse: 'drag' }), epoch: 1 }));
    mouse('mousemove', 1, 4);
    mouse('mouseup', 1, 4);
    expect(sent).toHaveLength(before);
  });

  it('Ctrl+click on a Mac is a right click, except for a program with the mouse and for links on Ctrl', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
    const platform = (value: string) => Object.defineProperty(globalThis.navigator, 'platform', { value, configurable: true });
    platform('Linux x86_64');
    cleanups.push(() => (desc ? Object.defineProperty(globalThis.navigator, 'platform', desc) : delete (globalThis.navigator as { platform?: string }).platform));
    const opened: string[] = [];
    const { h, mouse, sent } = mount({ rightClickSelectsWord: true, onLink: (uri) => opened.push(uri), linkModifier: 'meta' });
    const click = (col: number, init: MouseEventInit = { ctrlKey: true }) => {
      mouse('mousedown', 0, col, init);
      mouse('mouseup', 0, col, init);
    };
    h.apply(snapshot(0, ['one https://e.org/a', '', '', '']));
    click(1);
    expect(h.getSelection()).toBeUndefined();
    platform('MacIntel');
    click(1);
    expect(h.getSelection()).toBe('one');
    h.setOptions({ linkModifier: 'ctrl' });
    click(6);
    expect(opened).toEqual(['https://e.org/a']);
    h.setOptions({ linkModifier: 'meta' });
    h.apply(damage(0, ['one two', '', '', ''], { modes: modes({ mouse: 'click' }) }));
    click(5);
    expect(sent.at(-2)).toMatchObject({ type: 'mouse', action: { kind: 'press' }, button: 'left', mods: { ctrl: true } });
  });
});

describe('links', () => {
  it('activates on click with the modifier only, and underlines while armed', () => {
    const opened: string[] = [];
    const texts: string[] = [];
    const { h, mouse, container } = mount({
      onLink: (u, info) => {
        opened.push(u);
        texts.push(info.text);
      },
      linkModifier: 'ctrl',
    });
    h.apply(snapshot(0, ['x https://e.org/a', '', '', '']));
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5 * h.renderer.cellWidth + 1, clientY: 1 }));
    expect((h.renderer as unknown as { hoverLink: unknown }).hoverLink).toBeNull();
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ctrlKey: true, clientX: 5 * h.renderer.cellWidth + 1, clientY: 1 }));
    expect((h.renderer as unknown as { hoverLink: unknown }).hoverLink).toMatchObject({ line: 0, startCol: 2, endCol: 16 });
    mouse('mousedown', 0, 5);
    mouse('mouseup', 0, 5);
    expect(opened).toEqual([]);
    mouse('mousedown', 0, 5, { ctrlKey: true });
    mouse('mouseup', 0, 5, { ctrlKey: true });
    expect(opened).toEqual(['https://e.org/a']);
    expect(texts).toEqual(['https://e.org/a']);
  });

  it('opens the link that was pressed, not the one output moved under the pointer', () => {
    const opened: string[] = [];
    const { h, mouse } = mount({ onLink: (u) => opened.push(u), linkModifier: 'ctrl' });
    h.apply(snapshot(0, ['x', 'https://e.org/a', 'https://e.org/b', '']));
    mouse('mousedown', 1, 5, { ctrlKey: true });
    h.apply(damage(1, ['https://e.org/a', 'https://e.org/b', 'more', '']));
    mouse('mouseup', 1, 5, { ctrlKey: true });
    expect(opened).toEqual(['https://e.org/a']);
    // Also when it left the screen.
    mouse('mousedown', 0, 5, { ctrlKey: true });
    h.apply(damage(3, ['more', '', '', '']));
    mouse('mouseup', 0, 5, { ctrlKey: true });
    expect(opened).toEqual(['https://e.org/a', 'https://e.org/a']);
  });

  it('a hit under what covers the top rows is scrolled out from under it', () => {
    const { h } = mount();
    h.apply(snapshot(50, ['hit', 'b', 'hit', 'd'], { scrollbackLen: 50 }));
    const match = (row: number) => ({ startRowId: row, startCol: 0, endRowId: row, endCol: 2 });
    h.setSearchMatches([match(50), match(52)], -1);
    h.setActiveMatch(1, true, 2);
    expect(h.screen.displayOffset()).toBe(0);
    h.setActiveMatch(0, true, 2);
    expect(h.screen.displayOffset()).toBe(2);
  });

  it('underlines nothing after the window lost the focus: the modifier may be let go elsewhere', () => {
    const { h, container } = mount({ onLink: () => {}, linkModifier: 'ctrl' });
    h.apply(snapshot(0, ['x https://e.org/a', '', '', '']));
    container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, ctrlKey: true, clientX: 5 * h.renderer.cellWidth + 1, clientY: 1 }));
    const hover = () => (h.renderer as unknown as { hoverLink: unknown }).hoverLink;
    expect(hover()).not.toBeNull();
    window.dispatchEvent(new Event('blur'));
    expect(hover()).toBeNull();
    h.apply(damage(0, ['x https://e.org/a', 'more', '', '']));
    expect(hover()).toBeNull();
  });

  it('asks the host only while armed, and only where nothing else is a link', () => {
    const asked: Array<[string, number]> = [];
    let known = false;
    const opened: unknown[] = [];
    const { h, mouse, container } = mount({
      cols: 10,
      onLink: (uri, { kind, text }) => opened.push({ uri, kind, text }),
      linkModifier: 'ctrl',
      findLink: (text, at) => {
        asked.push([text.trimEnd(), at]);
        const start = text.indexOf('src/');
        return known && at >= start ? { uri: 'the file', start, end: start + 11 } : undefined;
      },
    });
    const hover = () => (h.renderer as unknown as { hoverLink: unknown }).hoverLink;
    const move = (row: number, col: number, ctrlKey = true) =>
      container.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, ctrlKey, clientX: col * h.renderer.cellWidth + 1, clientY: row * h.renderer.cellHeight + 1,
      }));
    h.apply(snapshot(0, [], { cols: 10, lines: [lineAt(0, 0, '한 src/a.t', true), lineAt(1, 1, 's:12 x'), lineAt(2, 2, 'http://a.b')] }));
    move(1, 1, false);
    expect(asked).toEqual([]);
    move(1, 1);
    expect(asked).toEqual([['한 src/a.ts:12 x', 10]]);
    expect(hover()).toBeNull();
    known = true;
    h.refreshLinks();
    expect(hover()).toMatchObject({ line: 0, startCol: 3, endLine: 1, endCol: 3 });
    mouse('mousedown', 1, 1, { ctrlKey: true });
    mouse('mouseup', 1, 1, { ctrlKey: true });
    expect(opened).toEqual([{ uri: 'the file', kind: 'host', text: 'src/a.ts:12' }]);
    move(0, 1);
    expect(asked.at(-1)).toEqual(['한 src/a.ts:12 x', 0]);
    expect(hover()).toBeNull();
    const before = asked.length;
    move(2, 3);
    expect(asked.length).toBe(before);
    expect(hover()).toMatchObject({ line: 2, startCol: 0 });
  });

  it('tells the host that it put an address together itself', () => {
    const opened: unknown[] = [];
    const { h, mouse } = mount({ joinFullRows: () => true, onLink: (uri, { event: _, ...info }) => opened.push([uri, info]) });
    h.apply(snapshot(0, ['https://e.org/abcdef', 'gh', '', 'https://e.org/x']));
    for (const line of [1, 3]) {
      mouse('mousedown', line, 0);
      mouse('mouseup', line, 0);
    }
    const [whole, plain] = ['https://e.org/abcdefgh', 'https://e.org/x'];
    expect(opened).toEqual([[whole, { kind: 'url', text: whole, joined: true }], [plain, { kind: 'url', text: plain }]]);
  });

  it('an address ends where the sentence around it goes on', () => {
    const { h } = mount({ cols: 60 });
    const at = (line: string) => {
      h.apply(snapshot(0, [line, '', '', ''], { cols: 60 }));
      return h.screen.linkAt(0, line.indexOf('http') + 1)?.uri;
    };
    for (const [line, uri] of [
      ['(PR https://e.org/pull/490)의 내용', 'https://e.org/pull/490'],
      ['https://e.org/a를 여세요', 'https://e.org/a'],
      ['https://e.org/a에서는 안 됩니다', 'https://e.org/a'],
      ['https://e.org/a입니다.', 'https://e.org/a'],
      ['「https://e.org/a」を開く', 'https://e.org/a'],
      ['https://e.org/a¬', 'https://e.org/a'],
      ['https://e.org/a↵', 'https://e.org/a'],
      ['https://e.org/a→https://e.org/b', 'https://e.org/a'],
      ['**See https://e.org/a**.', 'https://e.org/a'],
      ['(**See https://e.org/a**)', 'https://e.org/a'],
      ['**See https://e.org/a**입니다', 'https://e.org/a'],
      ['https://e.org/**', 'https://e.org/**'],
      ['**a** https://e.org/**', 'https://e.org/**'],
      ['/** all of https://e.org/** */', 'https://e.org/**'],
      ['https://e.org/*', 'https://e.org/*'],
      ['见 https://e.org/a，然后', 'https://e.org/a'],
      // Hangul that is the address's own stays.
      ['https://ko.e.org/wiki/한국', 'https://ko.e.org/wiki/한국'],
      ['https://ko.e.org/wiki/이순신', 'https://ko.e.org/wiki/이순신'],
      ['https://ko.e.org/wiki/C언어', 'https://ko.e.org/wiki/C언어'],
      ['https://ko.e.org/wiki/을지로1가', 'https://ko.e.org/wiki/을지로1가'],
      ['https://한국.kr/a?q=가', 'https://한국.kr/a?q=가'],
    ] as const) {
      expect(at(line), line).toBe(uri);
    }
    const last = (line: string) => (at(line), h.screen.linkAt(0, line.lastIndexOf('http') + 1)?.uri);
    for (const [line, uri] of [
      ['**A: https://a.org/** and **B: https://b.org/**', 'https://b.org/'],
      ['**A: https://a.org/x/**, **B: https://b.org/y**', 'https://b.org/y'],
      ['**A: https://a.org/** (see https://b.org/**)', 'https://b.org/**'],
    ] as const) {
      expect(last(line), line).toBe(uri);
    }
  });
});

describe('chords under a layout without Latin letters', () => {
  const press = (init: KeyboardEventInit) => {
    const copied: string[] = [];
    const { h, sent, mouse, container } = mount({ onCopy: (t) => copied.push(t) });
    h.apply(snapshot(0, ['abc', '', '', '']));
    if (init.shiftKey) {
      mouse('mousedown', 0, 0);
      mouse('mousemove', 0, 1);
      mouse('mouseup', 0, 1);
    }
    sent.length = 0;
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    container.querySelector('textarea')!.dispatchEvent(e);
    return { sent, copied };
  };

  it('Ctrl+C reaches the program with its place on the keyboard', () => {
    expect(press({ key: 'ㅊ', code: 'KeyC', ctrlKey: true }).sent).toMatchObject([
      { type: 'key', key: 'ㅊ', code: 'KeyC', action: 'press' },
    ]);
    expect(press({ key: 'с', code: 'KeyC', ctrlKey: true }).sent).toHaveLength(1);
  });

  it('Hangul without Ctrl is still the input method’s', () => {
    expect(press({ key: 'ㅊ', code: 'KeyC' }).sent).toEqual([]);
  });

  it('Ctrl+Shift+C copies', () => {
    const { sent, copied } = press({ key: 'ㅊ', code: 'KeyC', ctrlKey: true, shiftKey: true });
    expect(copied).toEqual(['ab']);
    expect(sent).toEqual([]);
  });
});

// ------------------------------------------------------------ search, cursor, theme

describe('decorations and styles', () => {
  const bgFills = (ctx: RecordingContext, canvas: HTMLCanvasElement, color: string) =>
    ctx.take().filter((c) => c.canvas === canvas && c.op === 'fillRect' && c.fillStyle === color);

  it('paints search hits in row-id coordinates; the active hit scrolls into view', () => {
    const { h, ctx } = mount({ theme: { ...defaultTheme, searchMatchBackground: '#111111', searchActiveBackground: '#222222' } });
    h.apply(snapshot(50, ['abc', 'def', 'ghi', 'jkl'], { scrollbackLen: 50 }));
    h.setSearchMatches([
      { startRowId: 50, startCol: 1, endRowId: 51, endCol: 0 },
      { startRowId: 10, startCol: 0, endRowId: 10, endCol: 2 },
    ]);
    expect(h.screen.decorations(0)).toEqual([{ start: 1, end: COLS - 1, active: false }]);
    expect(h.screen.decorations(1)).toEqual([{ start: 0, end: 0, active: false }]);
    h.renderer.render();
    expect(bgFills(ctx, h.renderer.canvas, '#111111').length).toBeGreaterThan(0);
    h.setActiveMatch(1);
    expect(h.screen.scrollRange().topRowId).toBe(8);
    expect(h.screen.decorations(2)).toEqual([{ start: 0, end: 2, active: true }]);
    h.renderer.render();
    expect(bgFills(ctx, h.renderer.canvas, '#222222').length).toBeGreaterThan(0);
  });

  it('cursor: block when focused, outline (inactive style) when not; observers are never focused', () => {
    const { h, ctx, container } = mount();
    h.apply(snapshot(0, ['x', '', '', '']));
    h.renderer.render();
    const cursorOps = () =>
      ctx.take().filter((c) => c.canvas === h.renderer.canvas && c.fillStyle === defaultTheme.cursor && c.op.endsWith('Rect')).map((c) => c.op);
    expect(cursorOps()).toEqual(['strokeRect']);
    container.querySelector('textarea')!.dispatchEvent(new FocusEvent('focus'));
    h.renderer.render();
    expect(cursorOps()).toEqual(['fillRect']);
    const obs = mount({ role: 'observer' });
    obs.h.apply(snapshot(0, ['x', '', '', '']));
    obs.h.renderer.render();
    expect(obs.ctx.take().filter((c) => c.canvas === obs.h.renderer.canvas && c.op === 'strokeRect')).toHaveLength(1);
  });

  it('host theme replaces colours and repaints', () => {
    const { h, ctx } = mount();
    h.apply(snapshot(0, ['x', '', '', '']));
    h.renderer.render();
    ctx.take();
    h.setTheme({ ...defaultTheme, background: '#abcdef' });
    h.renderer.render();
    expect(bgFills(ctx, h.renderer.canvas, '#abcdef')).toHaveLength(ROWS);
  });

  it('the colours a program set are drawn over the theme, also over a new one, until it takes them back', () => {
    const { h, ctx } = mount();
    const runs = [{ x: 0, text: 'ab', bg: 'ansi:1' }, { x: 2, text: 'cd', bg: 'ansi:200' }];
    h.apply(snapshot(0, [], { lines: [{ y: 0, id: 0, runs }] }));
    const drawn = () => {
      h.renderer.render();
      const calls = JSON.stringify(ctx.take());
      return ['#111111', '#222222', '#333333', '#444444', '#555555', '#666666', '#ff00d7', defaultTheme.red].filter((c) => calls.includes(c));
    };
    h.renderer.setFocused(true);
    expect(drawn()).toEqual(['#ff00d7', defaultTheme.red]);
    const colors = { type: 'colors', fg: '#111111', bg: '#222222', cursor: '#333333', palette: { 1: '#444444', 200: '#555555' } } as const;
    h.setColors(colors);
    expect(drawn()).toEqual(['#111111', '#222222', '#333333', '#444444', '#555555']);
    expect(h.renderer.theme.cursorAccent).toBe('#222222');
    // The same again is no reason to draw everything.
    h.setColors({ ...colors });
    expect(drawn()).toEqual([]);
    h.setTheme({ ...defaultTheme, red: '#666666', background: '#666666' });
    expect(drawn()).toEqual(['#111111', '#222222', '#333333', '#444444', '#555555']);
    h.setColors({ type: 'colors', fg: null, bg: null, cursor: null, palette: { 200: '#555555' } });
    expect(drawn()).toEqual(['#555555', '#666666']);
    // They were that session's.
    h.forget();
    expect(drawn()).toEqual(['#666666', '#ff00d7']);
  });
});

// ------------------------------------------------------------ accessibility, visibility

describe('accessibility mirror and visibility', () => {
  it('mirrors visible rows as a polite live region, throttled, and can be turned off', async () => {
    const { h, container } = mount({ accessibility: { throttleMs: 40 } });
    h.apply(snapshot(0, ['hello', 'world', '', '']));
    const region = container.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region.getAttribute('role')).toBe('log');
    await new Promise((r) => setTimeout(r, 60));
    expect([...region.children].map((c) => c.textContent)).toEqual(['hello', 'world', '', '']);
    h.apply(damage(0, ['hello!', 'world', '', '']));
    h.apply(damage(0, ['hello!!', 'world', '', '']));
    expect(region.children[0].textContent).toBe('hello');
    await new Promise((r) => setTimeout(r, 60));
    expect(region.children[0].textContent).toBe('hello!!');
    h.setAccessibility(false);
    expect(container.querySelector('[aria-live]')).toBeNull();
  });

  it('pause stops painting and drops damage; resume asks for a snapshot and repaints fully', () => {
    let resyncs = 0;
    const raf = vi.spyOn(globalThis, 'requestAnimationFrame');
    const { h } = mount({ onResync: () => resyncs++ });
    h.apply(snapshot(0, ['a', '', '', '']));
    h.renderer.render();
    h.pause();
    raf.mockClear();
    expect(h.apply(damage(0, ['b', '', '', '']))).toBe(false);
    expect(raf).not.toHaveBeenCalled();
    expect(resyncs).toBe(0);
    h.resume();
    expect(resyncs).toBe(1);
    const paints: number[] = [];
    (h.renderer as unknown as { opts: { onPaint: (p: { rows: number }) => void } }).opts.onPaint = (p) => paints.push(p.rows);
    h.apply(snapshot(0, ['b', '', '', ''], { seq: 9 }));
    h.renderer.render();
    expect(paints).toEqual([ROWS]);
    expect(h.screen.textRow(0)).toBe('b');
    raf.mockRestore();
  });
});

// ------------------------------------------------------------ input events

describe('input events a view sends', () => {
  const key = (ta: HTMLElement, k: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(e, 'keyCode', { value: 65 });
    ta.dispatchEvent(e);
    return e;
  };

  const mouseEvents = (sent: WireInput[]) =>
    sent.filter((e) => e.type === 'mouse').map((e) => {
      const m = e as Extract<WireInput, { type: 'mouse' }>;
      return [m.action.kind, m.button, m.row, m.col];
    });

  it('mouse reports only in mouse mode (owner); otherwise the pointer selects', () => {
    const { h, sent, mouse } = mount();
    h.apply(snapshot(0, ['abc', '', '', '']));
    mouse('mousedown', 1, 2);
    mouse('mousemove', 1, 3);
    mouse('mouseup', 1, 3);
    expect(mouseEvents(sent)).toEqual([]);
    expect(h.screen.hasSelection()).toBe(true);
    h.apply(damage(0, ['abc', '', '', ''], { modes: modes({ mouse: 'click' }) }));
    mouse('mousedown', 1, 2);
    mouse('mouseup', 1, 2);
    mouse('mousedown', 0, 1, { button: 2 });
    mouse('mouseup', 0, 1, { button: 2 });
    expect(mouseEvents(sent)).toEqual([
      ['press', 'left', 1, 2],
      ['release', 'left', 1, 2],
      ['press', 'right', 0, 1],
      ['release', 'right', 0, 1],
    ]);
    expect(sent.find((e) => e.type === 'mouse')).toEqual({
      type: 'mouse',
      action: { kind: 'press' },
      button: 'left',
      col: 2,
      row: 1,
      mods: { shift: false, ctrl: false, alt: false, meta: false },
    });
    // Shift overrides mouse mode: local selection.
    mouse('mousedown', 0, 0, { shiftKey: true });
    expect(mouseEvents(sent)).toHaveLength(4);
  });

  it('motion follows the mode: x10 presses only, click no motion, drag with a button, motion always', () => {
    const { h, sent, mouse } = mount();
    h.apply(snapshot(0, ['abc', '', '', ''], { modes: modes({ mouse: 'x10' }) }));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 3);
    mouse('mouseup', 0, 3);
    expect(mouseEvents(sent.splice(0))).toEqual([['press', 'left', 0, 0]]);
    expect(h.screen.hasSelection()).toBe(false);

    h.apply(damage(0, ['abc', '', '', ''], { modes: modes({ mouse: 'click' }) }));
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 3);
    mouse('mouseup', 0, 3);
    expect(mouseEvents(sent.splice(0))).toEqual([['press', 'left', 0, 0], ['release', 'left', 0, 3]]);

    h.apply(damage(0, ['abc', '', '', ''], { modes: modes({ mouse: 'drag' }) }));
    mouse('mousemove', 1, 1); // no button: not reported in drag mode
    mouse('mousedown', 0, 0, { button: 1 });
    mouse('mousemove', 0, 4);
    mouse('mouseup', 0, 4, { button: 1 });
    mouse('mousemove', 2, 2);
    expect(mouseEvents(sent.splice(0))).toEqual([['press', 'middle', 0, 0], ['move', 'middle', 0, 4], ['release', 'middle', 0, 4]]);

    h.apply(damage(0, ['abc', '', '', ''], { modes: modes({ mouse: 'motion' }) }));
    const over = (row: number, col: number) =>
      h.renderer.canvas.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: col * h.renderer.cellWidth + 1, clientY: row * h.renderer.cellHeight + 1 }),
      );
    over(3, 5);
    over(3, 5); // same cell: once
    expect(mouseEvents(sent.splice(0))).toEqual([['move', 'none', 3, 5]]);
  });

  it('wheel: Shift turns a wheel mouse sideways, and it scrolls all the same', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
    const platform = (value: string) => Object.defineProperty(globalThis.navigator, 'platform', { value, configurable: true });
    cleanups.push(() => (desc ? Object.defineProperty(globalThis.navigator, 'platform', desc) : delete (globalThis.navigator as unknown as Record<string, unknown>).platform));
    platform('MacIntel');
    const { h, sent, mouse } = mount({ fastScrollModifier: 'shift', fastScrollSensitivity: 5 });
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50, modes: modes({ mouse: 'click', wheelToProgram: true }) }));
    const sideways = (init: WheelEventInit) => mouse('wheel', 0, 0, { deltaX: -1, deltaY: 0, deltaMode: WheelEvent.DOM_DELTA_LINE, ...init } as WheelEventInit);
    sideways({ shiftKey: true });
    expect([h.screen.displayOffset(), sent.length]).toEqual([5, 0]);
    sideways({});
    platform('Linux x86_64');
    sideways({ shiftKey: true });
    expect([h.screen.displayOffset(), sent.length]).toEqual([10, 0]);
    // A full-screen program: no history here, but the host may know who keeps one.
    h.apply(snapshot(0, ['vim', '', '', ''], { seq: 2, epoch: 1, altScreen: true, modes: modes({ mouse: 'click', wheelToProgram: true }) }));
    sideways({ shiftKey: true });
    expect(sent).toMatchObject([{ type: 'mouse', action: { kind: 'wheel', lines: 5 }, mods: { shift: true } }]);
  });

  it('wheel: the rest of a swipe does not take the view up again after a key, nor go to another program', () => {
    fakeTime();
    onAMac();
    const { h, sent, mouse } = mount();
    const swipe = (times: number, dir = -1) => {
      for (let i = 0; i < times; i++) {
        mouse('wheel', 0, 0, { deltaY: dir, deltaMode: WheelEvent.DOM_DELTA_LINE } as WheelEventInit);
        vi.advanceTimersByTime(16);
      }
      return h.screen.displayOffset();
    };
    h.apply(snapshot(500, ['a', 'b', 'c', 'd']));
    expect(swipe(5)).toBe(5);
    document.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    expect(swipe(20)).toBe(0);
    vi.advanceTimersByTime(150);
    expect(swipe(5)).toBe(5);
    sent.length = 0;
    h.apply(damage(500, ['a', 'b', 'c', 'd'], { modes: modes({ mouse: 'click', wheelToProgram: true }) }));
    expect([swipe(5), sent.length]).toEqual([5, 0]);
    // The other way is another swipe.
    expect([swipe(3, 1), sent.length]).toEqual([5, 3]);
    // A syllable that is only being written, and a key the host sends itself.
    vi.advanceTimersByTime(150);
    h.apply(damage(500, ['a', 'b', 'c', 'd'], { modes: modes({}) }));
    expect(swipe(5)).toBe(10);
    const textarea = document.querySelector('textarea')!;
    textarea.value = 'ㅎ';
    textarea.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'ㅎ' }));
    expect(swipe(5)).toBe(0);
    vi.advanceTimersByTime(150);
    expect(swipe(5)).toBe(5);
    h.scrollToBottom();
    expect(swipe(5)).toBe(0);
  });

  it('wheel: a notch of a mouse is one report or three lines, however many pixels it is; a touchpad goes by pixels', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
    const platform = (value: string) => Object.defineProperty(globalThis.navigator, 'platform', { value, configurable: true });
    cleanups.push(() => (desc ? Object.defineProperty(globalThis.navigator, 'platform', desc) : delete (globalThis.navigator as unknown as Record<string, unknown>).platform));
    platform('Linux x86_64');
    const { h, sent, mouse } = mount();
    const wheel = (deltaY: number, wheelDeltaY: number, init: WheelEventInit = {}) =>
      mouse('wheel', 0, 0, { deltaY, wheelDeltaY, ...init } as WheelEventInit);
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    // WebKitGTK in a window 775 high, and in a low one.
    wheel(-84, 120);
    wheel(-54, 120);
    expect(h.screen.displayOffset()).toBe(6);
    // A fine wheel tells parts of a notch.
    for (let i = 0; i < 4; i++) wheel(21, -30);
    expect(h.screen.displayOffset()).toBe(3);
    // A touchpad: its wheelDelta is three times its pixels.
    const line = h.renderer.cellHeight;
    wheel(-2 * line, 6 * line);
    expect(h.screen.displayOffset()).toBe(5);

    const lines = () => sent.splice(0).map((e) => e.type === 'mouse' && e.action.kind === 'wheel' && e.action.lines);
    h.apply(damage(50, ['a', 'b', 'c', 'd'], { modes: modes({ mouse: 'click', wheelToProgram: true }) }));
    wheel(-84, 120);
    wheel(168, -240);
    expect(lines()).toEqual([1, -2]);
    // A pager without the mouse gets arrow keys, one for each line.
    h.apply(damage(50, ['a', 'b', 'c', 'd'], { seq: 3, modes: modes({ wheelToProgram: true }) }));
    wheel(-84, 120);
    expect(lines()).toEqual([3]);
    // Windows scrolls a notch by the lines a person set there, and so by its pixels.
    platform('Win32');
    wheel(-5 * line, 120);
    expect(lines()).toEqual([5]);
  });

  it('scrollbar: dragged to its end during output, the view follows again', () => {
    const { h, container } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    h.screen.scrollToLine(25);
    const thumb = container.querySelector<HTMLElement>('[data-rio-scrollbar="thumb"]')!;
    const height = ROWS * h.renderer.cellHeight;
    const at = (type: string, y: number) => thumb.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY: y }));
    at('pointerdown', 2);
    h.apply(damage(90, ['e', 'f', 'g', 'h']));
    // The thumb is as far down as it goes.
    const end = 2 + (height - 16) / 2;
    at('pointermove', end - 5);
    expect(h.screen.following).toBe(false);
    at('pointermove', end);
    at('pointerup', end);
    expect(h.screen.following).toBe(true);
  });

  it('wheel: fractions accumulate locally; the program gets one event when it takes the wheel; alt screen alone does nothing', () => {
    const { h, sent, mouse } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    // 0.7 line per event: 0.7, 1.4 (1 line, 0.4 kept), 1.1 (1 line) = 2 lines.
    for (let i = 0; i < 3; i++) mouse('wheel', 0, 0, { deltaY: -0.7, deltaMode: WheelEvent.DOM_DELTA_LINE } as WheelEventInit);
    expect(h.screen.displayOffset()).toBe(2);
    expect(sent).toEqual([]);
    // Alternate screen without wheelToProgram (no 1007): nothing to scroll, nothing sent.
    h.apply(snapshot(0, ['vim', '', '', ''], { seq: 2, epoch: 1, altScreen: true }));
    mouse('wheel', 0, 0, { deltaY: -2 * h.renderer.cellHeight } as WheelEventInit);
    expect(sent).toEqual([]);
    expect(h.screen.displayOffset()).toBe(0);
    // The VT says the wheel is the program's (alternate scroll or tracking): one event, positive = up.
    h.apply(damage(0, ['vim', '', '', ''], { seq: 3, epoch: 1, altScreen: true, modes: modes({ wheelToProgram: true }) }));
    mouse('wheel', 1, 2, { deltaY: -3 * h.renderer.cellHeight } as WheelEventInit);
    // Reversing drops the 0.1 line still held from above: -1.5 -> one line down.
    mouse('wheel', 1, 2, { deltaY: 1.5 * h.renderer.cellHeight } as WheelEventInit);
    expect(sent).toEqual([
      { type: 'mouse', action: { kind: 'wheel', lines: 3 }, button: 'none', col: 2, row: 1, mods: { shift: false, ctrl: false, alt: false, meta: false } },
      { type: 'mouse', action: { kind: 'wheel', lines: -1 }, button: 'none', col: 2, row: 1, mods: { shift: false, ctrl: false, alt: false, meta: false } },
    ]);
    // No arrow keys are synthesized by the view, ever.
    expect(sent.some((e) => e.type === 'key')).toBe(false);
    // Shift keeps the wheel local (the primary screen scrolls its own window).
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { seq: 4, epoch: 2, modes: modes({ mouse: 'click', wheelToProgram: true }) }));
    mouse('wheel', 0, 0, { deltaY: -2 * h.renderer.cellHeight, shiftKey: true } as WheelEventInit);
    expect(sent).toHaveLength(2);
    expect(h.screen.displayOffset()).toBe(2);

    const obs = mount({ role: 'observer' });
    obs.h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    obs.mouse('wheel', 0, 0, { deltaY: -3 * obs.h.renderer.cellHeight } as WheelEventInit);
    expect(obs.h.screen.displayOffset()).toBe(3);
    // Program wheel and mouse reports never leave an observer.
    obs.h.apply(damage(50, ['a', 'b', 'c', 'd'], { seq: 2, modes: modes({ mouse: 'motion', wheelToProgram: true }) }));
    obs.mouse('wheel', 0, 0, { deltaY: -2 * obs.h.renderer.cellHeight } as WheelEventInit);
    obs.mouse('mousedown', 0, 0);
    obs.mouse('mouseup', 0, 0);
    expect(obs.sent).toEqual([]);
    expect(obs.h.screen.displayOffset()).toBe(5);
  });

  it('the owner reports its grid through onResize, not onInput', () => {
    const sizes: Array<[number, number]> = [];
    const { h, sent } = mount({ onResize: (c, r) => sizes.push([c, r]) });
    h.screen.resize(40, 10);
    expect(sizes).toEqual([[40, 10]]);
    expect(sent).toEqual([]);
  });

  it('typing and pasting return a scrolled view to the bottom (scrollOnInput), unless turned off', () => {
    const { h, container, sent } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    h.scrollLines(10);
    const ta = container.querySelector('textarea')!;
    key(ta, 'x');
    expect(h.screen.following).toBe(true);
    h.scrollLines(10);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'pasted' } });
    ta.dispatchEvent(paste);
    expect(sent.at(-1)).toEqual({ type: 'paste', data: 'pasted' });
    expect(h.screen.following).toBe(true);

    const off = mount({ scrollOnInput: false });
    off.h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 }));
    off.h.scrollLines(10);
    key(off.container.querySelector('textarea')!, 'x');
    expect(off.h.screen.following).toBe(false);
  });

  it('customKeyHandler keeps host shortcuts away from the VT; focus is reported', () => {
    const { h, container, sent } = mount({ customKeyHandler: (e) => !(e.ctrlKey && e.key === '`') });
    h.apply(snapshot(0, ['', '', '', '']));
    const ta = container.querySelector('textarea')!;
    const e = key(ta, '`', { ctrlKey: true });
    expect(e.defaultPrevented).toBe(false);
    key(ta, 'b', { ctrlKey: true });
    ta.dispatchEvent(new FocusEvent('focus'));
    ta.dispatchEvent(new FocusEvent('blur'));
    expect(sent).toEqual([
      { type: 'key', key: 'b', code: '', mods: { shift: false, ctrl: true, alt: false, meta: false }, action: 'press' },
      { type: 'focus', focused: true },
      { type: 'focus', focused: false },
    ]);
  });

  it('a held key auto-repeats as action repeat; the first press stays press', () => {
    const { h, container, sent } = mount();
    h.apply(snapshot(0, ['', '', '', '']));
    const ta = container.querySelector('textarea')!;
    key(ta, 'ArrowLeft');
    key(ta, 'ArrowLeft', { repeat: true });
    key(ta, 'ArrowLeft', { repeat: true });
    expect(sent.map((e) => (e.type === 'key' ? e.action : e.type))).toEqual(['press', 'repeat', 'repeat']);
  });

  it('IME keys never reach customKeyHandler or the VT; composing is visible to the host', () => {
    const seen: string[] = [];
    const { h, container, sent } = mount({ customKeyHandler: (e) => (seen.push(e.key), true) });
    const ta = container.querySelector('textarea')!;
    expect(h.composing).toBe(false);
    const ime = (k: string, init: KeyboardEventInit & { keyCode?: number } = {}) => {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
      Object.defineProperty(e, 'keyCode', { value: init.keyCode ?? 65 });
      ta.dispatchEvent(e);
    };
    ime('Process', { keyCode: 229 });
    ime('ㅎ', { isComposing: true });
    ime('한');
    ime('Unidentified');
    const comp = (type: string, data: string) => {
      const e = new Event(type);
      Object.defineProperty(e, 'data', { value: data });
      ta.dispatchEvent(e);
    };
    comp('compositionstart', '');
    comp('compositionupdate', '하');
    expect(h.composing).toBe(true);
    ime('a', { isComposing: true });
    comp('compositionend', '하');
    expect(h.composing).toBe(false);
    expect(seen).toEqual([]);
    expect(sent).toEqual([{ type: 'text', data: '하' }]);
    // A plain key reaches the handler.
    key(ta, 'x');
    expect(seen).toEqual(['x']);
    const obs = mount({ role: 'observer' });
    expect(obs.h.composing).toBe(false);
  });
});

// ------------------------------------------------------------ IME placement

describe('IME placement: the input textarea follows the cursor', () => {
  /** Record programmatic writes of the textarea's value (the caret re-report). */
  function valueWrites(ta: HTMLTextAreaElement): string[] {
    let proto: object | null = ta;
    let desc: PropertyDescriptor | undefined;
    while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, 'value'))) proto = Object.getPrototypeOf(proto);
    const writes: string[] = [];
    Object.defineProperty(ta, 'value', {
      configurable: true,
      get() {
        return desc!.get!.call(this);
      },
      set(v: string) {
        writes.push(v);
        desc!.set!.call(this, v);
      },
    });
    return writes;
  }
  const comp = (ta: HTMLElement, type: string, data: string) => {
    const e = new Event(type);
    Object.defineProperty(e, 'data', { value: data });
    ta.dispatchEvent(e);
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const prompt = (col: number, extra: LooseFrame = {}) => damage(0, ['IME-READY', '', '', ''], { cursor: cursorAt(0, col), ...extra });

  it('sits on the cursor cell before any composition starts, and moves with each damage frame', () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    // Host display-font fallbacks must not be inherited by the hidden IME input.
    expect(ta.style.fontFamily).toBe('ui-sans-serif, system-ui, sans-serif');
    const cw = h.renderer.cellWidth;
    const ch = h.renderer.cellHeight;
    h.apply(snapshot(0, ['', '', '', '']));
    h.apply(damage(0, ['', 'IME-READY', '', ''], { cursor: cursorAt(1, 9) }));
    h.renderer.render();
    expect([ta.style.left, ta.style.top, ta.style.height]).toEqual([`${9 * cw}px`, `${ch}px`, `${ch}px`]);
    // The echo of a wide syllable moves the cursor two cells: so does the textarea.
    h.apply(damage(0, ['', 'IME-READY한', '', ''], { cursor: cursorAt(1, 11) }));
    h.renderer.render();
    expect(ta.style.left).toBe(`${11 * cw}px`);
    // compositionstart finds it already there.
    comp(ta, 'compositionstart', '');
    expect(ta.style.left).toBe(`${11 * cw}px`);
    comp(ta, 'compositionend', '');
  });

  /** WebKitGTK with in-page preedit off: the commit is inserted into the textarea, then compositionend. */
  const commitOnly = (ta: HTMLTextAreaElement, text: string) => {
    ta.value = text; // insertFromComposition (ignored by the input layer)
    comp(ta, 'compositionend', text);
  };

  it('WebKitGTK commit-only input: the clear of the commit reports the caret where the echo will put the cursor, before the echo', async () => {
    const { h, container, sent } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    await wait(120); // past the trailing report of the focus + first frame
    const writes = valueWrites(ta);
    const leftAtWrite: string[] = [];
    const record = Object.getOwnPropertyDescriptor(ta, 'value')!;
    Object.defineProperty(ta, 'value', { configurable: true, get: record.get, set(v: string) { leftAtWrite.push(ta.style.left); record.set!.call(this, v); } });
    // The key that commits 한 also starts the next syllable's preedit, which the
    // IME draws at the caret it knows now: the echo has not been painted yet.
    commitOnly(ta, '한');
    expect(sent.filter((e) => e.type === 'text')).toEqual([{ type: 'text', data: '한' }]);
    // Not moved while the commit is still in the textarea (the caret would be reported after it).
    expect(ta.style.left).toBe(`${9 * cw}px`);
    writes.length = 0;
    leftAtWrite.length = 0;
    await wait(0);
    // The commit's clear is the value change that reports the caret: placed by then.
    expect(writes).toEqual(['']);
    expect(leftAtWrite).toEqual([`${11 * cw}px`]);
    expect(ta.value).toBe('');
    // The echo lands where predicted: nothing moves, nothing more is reported.
    writes.length = 0;
    h.apply(prompt(11));
    h.renderer.render();
    expect(ta.style.left).toBe(`${11 * cw}px`);
    await wait(60);
    expect(writes).toEqual([]);
    expect(sent.filter((e) => e.type === 'text')).toEqual([{ type: 'text', data: '한' }]);
  });

  it('a late echo (a long host task before the frame) does not hold the caret back: 한글한글 at 9 lands on 11, 13, 15, 17', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    const caretAtCommit: number[] = [];
    const echoes: number[] = [];
    for (const syllable of ['한', '글', '한', '글']) {
      commitOnly(ta, syllable);
      await wait(0); // the commit's clear
      caretAtCommit.push(parseFloat(ta.style.left) / cw);
      // The echo is painted only after the next syllable started (late frame).
      echoes.push(9 + 2 * (echoes.length + 1));
    }
    expect(caretAtCommit).toEqual([11, 13, 15, 17]);
    // The echoes arrive late, in order: the caret never steps back to a cell already committed.
    const seen: number[] = [];
    for (const col of echoes) {
      h.apply(prompt(col));
      h.renderer.render();
      seen.push(parseFloat(ta.style.left) / cw);
    }
    expect(seen).toEqual([17, 17, 17, 17]);
  });

  it('a commit the program does not echo: the painted cursor wins again after 500 ms, and is re-reported', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    await wait(120);
    commitOnly(ta, '한');
    await wait(0);
    expect(ta.style.left).toBe(`${11 * cw}px`);
    const writes = valueWrites(ta);
    // Output that leaves the cursor put does not end the prediction.
    h.apply(prompt(9, { lines: live(0, ['IME-READY', 'x', '', '']) }));
    h.renderer.render();
    expect(ta.style.left).toBe(`${11 * cw}px`);
    await wait(520);
    expect(ta.style.left).toBe(`${9 * cw}px`);
    expect(writes).toEqual([' ', '']);
  });

  it('the echo going somewhere else wins at once (a program that moves the cursor its own way)', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    commitOnly(ta, '한');
    await wait(0);
    expect(ta.style.left).toBe(`${11 * cw}px`);
    h.apply(prompt(4));
    h.renderer.render();
    expect(ta.style.left).toBe(`${4 * cw}px`);
  });

  it('no prediction when the echo width is unsure or would wrap: the caret waits for the echo', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    commitOnly(ta, '😀'); // emoji: width depends on the VT
    await wait(0);
    expect(ta.style.left).toBe(`${9 * cw}px`);
    commitOnly(ta, 'e\u0301'); // a combining mark
    await wait(0);
    expect(ta.style.left).toBe(`${9 * cw}px`);
    h.apply(prompt(COLS - 2));
    h.renderer.render();
    commitOnly(ta, '한'); // ends on the last column: wrap-pending, not col + 2
    await wait(0);
    expect(ta.style.left).toBe(`${(COLS - 2) * cw}px`);
  });

  describe('Korean written in place (macOS: no composition events)', () => {
    const inPlace = (opts?: MountRemoteOptions) => {
      const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
      Object.defineProperty(globalThis.navigator, 'platform', { value: 'MacIntel', configurable: true });
      cleanups.push(() => {
        if (desc) Object.defineProperty(globalThis.navigator, 'platform', desc);
        else delete (globalThis.navigator as unknown as Record<string, unknown>).platform;
      });
      const m = mount(opts);
      const ta = m.container.querySelector('textarea')!;
      const overlay = ta.nextElementSibling as HTMLElement;
      const write = (inputType: string, data: string, keep: number) => {
        ta.value = ta.value.slice(0, keep) + data;
        ta.dispatchEvent(new InputEvent('input', { inputType, data }));
      };
      const shown = () => [overlay.style.display === 'none' ? null : overlay.firstChild?.textContent, parseFloat(overlay.style.left) / m.h.renderer.cellWidth];
      return { ...m, ta, write, shown };
    };

    it('the next syllable is drawn after the one just sent, before and after its echo', () => {
      const { h, ta, sent, write, shown } = inPlace();
      h.apply(snapshot(0, ['', '', '', '']));
      ta.focus();
      h.apply(prompt(9));
      h.renderer.render();
      write('insertText', 'ㅎ', 0);
      write('insertReplacementText', '한', 0);
      expect(shown()).toEqual(['한', 9]);
      write('insertText', 'ㄱ', 1);
      expect(sent.filter((e) => e.type === 'text')).toEqual([{ type: 'text', data: '한' }]);
      expect(shown()).toEqual(['ㄱ', 11]);
      h.apply(prompt(11));
      h.renderer.render();
      expect(shown()).toEqual(['ㄱ', 11]);
      // Output that moves the cursor elsewhere takes what is being written along.
      h.apply(prompt(3));
      h.renderer.render();
      expect(shown()).toEqual(['ㄱ', 3]);
    });

    it('writing on the history brings the live screen back first; a press of the mouse sends the syllable first', () => {
      const { h, ta, sent, mouse, write, shown } = inPlace();
      h.apply(snapshot(6, ['a', 'b', 'c', 'd'], { cursor: cursorAt(3, 5) }));
      h.renderer.render();
      h.scrollLines(3);
      h.renderer.render();
      expect(h.scrollState().follow).toBe(false);
      h.apply(prompt(9)); // the program goes on meanwhile, out of view
      h.renderer.render();
      write('insertText', 'ㅎ', 0);
      expect(h.scrollState().follow).toBe(true);
      expect(shown()).toEqual(['ㅎ', 9]);
      expect(sent.filter((e) => e.type === 'text')).toEqual([]);
      mouse('mousedown', 0, 0, { button: 2 });
      expect(sent.filter((e) => e.type === 'text')).toEqual([{ type: 'text', data: 'ㅎ' }]);
      expect(shown()[0]).toBeNull();
      expect(ta.value).toBe('');
      // A host that writes past the field asks for it.
      write('insertText', '가', 0);
      h.settleInput();
      expect(sent.filter((e) => e.type === 'text').map((e) => e.data)).toEqual(['ㅎ', '가']);
    });
  });

  it('in-page preedit (compositionstart right after the commit): the preedit is placed at the predicted caret', () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    h.apply(prompt(9));
    h.renderer.render();
    comp(ta, 'compositionstart', '');
    comp(ta, 'compositionupdate', '한');
    comp(ta, 'compositionend', '한');
    comp(ta, 'compositionstart', '');
    comp(ta, 'compositionupdate', 'ㄱ');
    const overlay = [...container.querySelectorAll('span')].find((e) => e.textContent === 'ㄱ')!;
    expect(overlay.style.left).toBe(`${11 * cw}px`);
    expect(ta.style.left).toBe(`${11 * cw}px`);
    comp(ta, 'compositionend', 'ㄱ');
  });

  it('a burst moving the cursor every frame re-reports at most once per 50 ms, the last position included', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    ta.focus();
    await wait(60);
    const writes = valueWrites(ta);
    for (let col = 1; col <= 5; col++) {
      h.apply(prompt(col));
      h.renderer.render();
    }
    expect(writes).toEqual([' ', '']); // leading edge only
    expect(ta.style.left).toBe(`${5 * cw}px`);
    await wait(70);
    expect(writes).toEqual([' ', '', ' ', '']); // one trailing report
  });

  it('no re-report while composing, unfocused, or when a frame leaves the cursor put', async () => {
    const { h, container } = mount();
    const ta = container.querySelector('textarea')!;
    const cw = h.renderer.cellWidth;
    h.apply(snapshot(0, ['', '', '', '']));
    const writes = valueWrites(ta);
    // Unfocused: the textarea still follows, but nothing is reported.
    h.apply(prompt(3));
    h.renderer.render();
    expect(ta.style.left).toBe(`${3 * cw}px`);
    expect(writes).toEqual([]);
    ta.focus();
    await wait(60);
    writes.length = 0;
    // Same cursor, new text: nothing moves.
    h.apply(prompt(3, { lines: live(0, ['IME-READY!', '', '', '']) }));
    h.renderer.render();
    expect(writes).toEqual([]);
    // An open composition owns the textarea: output moving the cursor leaves it alone.
    comp(ta, 'compositionstart', '');
    comp(ta, 'compositionupdate', 'ㅎ');
    h.apply(prompt(7));
    h.renderer.render();
    expect(ta.style.left).toBe(`${3 * cw}px`);
    await wait(60);
    expect(writes).toEqual([]);
    comp(ta, 'compositionend', 'ㅎ');
  });
});

export type { RemoteHandle };
