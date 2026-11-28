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
  RemoteScreen,
  defaultTheme,
  mountRemote,
  type MountRemoteOptions,
  type RemoteHandle,
  type WireFrame,
  type WireInput,
  type WireLine,
} from '../src/remote-entry.js';
import { installRecordingContext, type RecordingContext } from './canvas-context.js';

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

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  seq = 1;
});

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
  const mouse = (type: string, row: number, col: number, init: MouseEventInit = {}) => {
    const E = type === 'wheel' ? WheelEvent : MouseEvent;
    const e = new E(type, { bubbles: true, cancelable: true, ...at(row, col), ...init });
    (type === 'mousedown' || type === 'wheel' ? h.renderer.canvas : window).dispatchEvent(e);
    return e;
  };
  return { h, ctx, sent, mouse, container, parent };
}

// ------------------------------------------------------------ selection

describe('per-view selection', () => {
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
    h.apply({
      ...snapshot(0, []),
      // A soft-wrapped row is full to its last column (20).
      lines: [lineAt(0, 0, 'ls -la /tmp/fooooo/b', true), lineAt(1, 1, 'ar done'), lineAt(2, 2, 'next'), lineAt(3, 3, '')],
    } as WireFrame);
    mouse('mousedown', 0, 9, { detail: 2 });
    mouse('mouseup', 0, 9);
    // The word continues over the wrap.
    expect(h.getSelection()).toBe('/tmp/fooooo/bar');
    mouse('mousedown', 1, 2, { detail: 3 });
    mouse('mouseup', 1, 2);
    expect(h.getSelection()).toBe('ls -la /tmp/fooooo/bar done');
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

  it('selection keeps its rows while output scrolls (row ids), and dies on reflow', () => {
    const { h, mouse } = mount();
    h.apply(snapshot(10, ['r10', 'r11', 'r12', 'r13']));
    mouse('mousedown', 1, 0);
    mouse('mousemove', 1, 2);
    mouse('mouseup', 1, 2);
    h.apply(damage(12, ['r12', 'r13', 'r14', 'r15']));
    expect(h.getSelection()).toBe('r11');
    h.apply({ ...snapshot(12, ['x', '', '', '']), cols: COLS + 5 } as WireFrame);
    expect(h.screen.hasSelection()).toBe(false);
  });
});

// ------------------------------------------------------------ links

describe('links', () => {
  it('activates on click with the modifier only, and underlines while armed', () => {
    const opened: string[] = [];
    const { h, mouse, container } = mount({ onLink: (u) => opened.push(u), linkModifier: 'ctrl' });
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
  });
});

// ------------------------------------------------------------ search, cursor, theme

describe('decorations and styles', () => {
  const bgFills = (ctx: RecordingContext, canvas: HTMLCanvasElement, color: string) =>
    ctx.take().filter((c) => c.canvas === canvas && c.op === 'fillRect' && c.fillStyle === color);

  it('paints search hits in row-id coordinates; the active hit scrolls into view', () => {
    const { h, ctx } = mount({ theme: { ...defaultTheme, searchMatchBackground: '#111111', searchActiveBackground: '#222222' } });
    h.apply(snapshot(50, ['abc', 'def', 'ghi', 'jkl'], { scrollbackLen: 50 } as Partial<WireFrame>));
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
    h.apply({ ...snapshot(0, ['b', '', '', '']), seq: 9 } as WireFrame);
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

  it('mouse reports only in mouse mode (owner); otherwise the pointer selects', () => {
    const { h, sent, mouse } = mount();
    h.apply(snapshot(0, ['abc', '', '', '']));
    mouse('mousedown', 1, 2);
    mouse('mousemove', 1, 3);
    mouse('mouseup', 1, 3);
    expect(sent.filter((e) => e.type === 'mouse')).toEqual([]);
    h.apply(damage(0, ['abc', '', '', ''], { modes: { mouse: true } }));
    mouse('mousedown', 1, 2);
    mouse('mouseup', 1, 2);
    expect(sent.filter((e) => e.type === 'mouse').map((e) => (e as { action: string }).action)).toEqual(['press', 'release']);
    // Shift overrides mouse mode: local selection.
    mouse('mousedown', 0, 0, { shiftKey: true });
    expect(sent.filter((e) => e.type === 'mouse')).toHaveLength(2);
  });

  it('wheel: fractions accumulate; alternate screen sends arrows; observer scrolls locally and sends nothing', () => {
    const { h, sent, mouse } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 } as Partial<WireFrame>));
    // 0.7 line per event: 0.7, 1.4 (1 line, 0.4 kept), 1.1 (1 line) = 2 lines.
    for (let i = 0; i < 3; i++) mouse('wheel', 0, 0, { deltaY: -0.7, deltaMode: WheelEvent.DOM_DELTA_LINE } as WheelEventInit);
    expect(h.screen.displayOffset()).toBe(2);
    h.apply(damage(0, ['vim', '', '', ''], { altScreen: true }));
    mouse('wheel', 0, 0, { deltaY: -2 * h.renderer.cellHeight } as WheelEventInit);
    expect(sent.filter((e) => e.type === 'key').map((e) => (e as { key: string }).key)).toEqual(['ArrowUp', 'ArrowUp']);

    const obs = mount({ role: 'observer' });
    obs.h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 } as Partial<WireFrame>));
    obs.mouse('wheel', 0, 0, { deltaY: -3 * obs.h.renderer.cellHeight } as WheelEventInit);
    expect(obs.h.screen.displayOffset()).toBe(3);
    // Neither alternate-screen arrows nor program mouse reports leave an observer.
    obs.h.apply({ ...damage(0, ['vim', '', '', ''], { altScreen: true, modes: { mouse: true } }), seq: 2 } as WireFrame);
    obs.mouse('wheel', 0, 0, { deltaY: -2 * obs.h.renderer.cellHeight } as WheelEventInit);
    obs.mouse('mousedown', 0, 0);
    obs.mouse('mouseup', 0, 0);
    expect(obs.sent).toEqual([]);
  });

  it('typing and pasting return a scrolled view to the bottom (scrollOnInput), unless turned off', () => {
    const { h, container, sent } = mount();
    h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 } as Partial<WireFrame>));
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
    off.h.apply(snapshot(50, ['a', 'b', 'c', 'd'], { scrollbackLen: 50 } as Partial<WireFrame>));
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
      { type: 'key', key: 'b', code: '', mods: { shift: false, ctrl: true, alt: false, meta: false } },
      { type: 'focus', focused: true },
      { type: 'focus', focused: false },
    ]);
  });
});

export type { RemoteHandle };
