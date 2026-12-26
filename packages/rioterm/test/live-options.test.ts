// @vitest-environment happy-dom
//
// Options a host changes on an open view (a terminal profile edited while
// the view shows a session): setOptions() applies them in place — no
// remount, no snapshot — and the mount-time options of the same names do
// the same thing. Plus the options that only exist here: font weights,
// letter spacing, transparency, the inactive cursor, macOS Option as Meta /
// Option-click selection, the fast-scroll modifier, and a padded parent.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultTheme, mountRemote, type MountRemoteOptions, type WireFrame, type WireInput, type WireModes } from '../src/remote-entry.js';
import { installRecordingContext, type RecordingContext } from './canvas-context.js';
import { pointerInit } from './pointer.js';
import { NO_MODES, wireFrame, type LooseLine } from './wire-frames.js';

const COLS = 20;
const ROWS = 4;
const lineAt = (id: number, y: number, s: string): LooseLine => ({ y, id, wrapped: false, runs: s ? [{ x: 0, text: s }] : [] });
const snapshot = (rows: string[], extra: Partial<WireFrame> = {}): WireFrame =>
  wireFrame('snapshot', { cols: COLS, rows: ROWS, lines: rows.map((s, y) => lineAt(y, y, s)), ...extra });
const modes = (m: Partial<WireModes>): WireModes => ({ ...NO_MODES, ...m });

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.useRealTimers();
});

/** navigator.platform for one test (isMac() reads it at event time). */
function platform(value: string) {
  const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
  Object.defineProperty(globalThis.navigator, 'platform', { value, configurable: true });
  cleanups.push(() => {
    if (desc) Object.defineProperty(globalThis.navigator, 'platform', desc);
    else delete (globalThis.navigator as unknown as Record<string, unknown>).platform;
  });
}

function mount(opts: MountRemoteOptions = {}, parentStyle: Partial<CSSStyleDeclaration> = {}) {
  const ctx = installRecordingContext();
  const parent = document.createElement('div');
  Object.assign(parent.style, parentStyle);
  document.body.appendChild(parent);
  const sent: WireInput[] = [];
  const copied: string[] = [];
  const h = mountRemote(parent, {
    cols: COLS,
    rows: ROWS,
    autoFocus: false,
    onInput: (e) => sent.push(e),
    onCopy: (t) => copied.push(t),
    ...opts,
  });
  cleanups.push(() => {
    h.dispose();
    parent.remove();
  });
  const cw = () => h.renderer.cellWidth;
  const ch = () => h.renderer.cellHeight;
  const held = pointerInit(cw);
  const mouse = (type: string, row: number, col: number, init: MouseEventInit = {}) => {
    const full = { bubbles: true, cancelable: true, ...held(type, col, init), clientY: row * ch() + 1, ...init };
    const e = type === 'wheel' ? new WheelEvent(type, full) : new MouseEvent(type, full);
    if (type === 'wheel') {
      for (const k of ['clientX', 'clientY', 'shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const) {
        const v = (full as Record<string, unknown>)[k] ?? false;
        if ((e as unknown as Record<string, unknown>)[k] !== v) Object.defineProperty(e, k, { value: v });
      }
    }
    (type === 'mousedown' || type === 'wheel' ? h.renderer.canvas : window).dispatchEvent(e);
  };
  const ta = () => parent.querySelector('textarea')!;
  const key = (k: string, { keyCode, ...init }: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    const letter = /^Key([A-Z])$/.exec(init.code ?? '')?.[1].charCodeAt(0);
    Object.defineProperty(e, 'keyCode', { value: keyCode ?? letter ?? 0 });
    ta().dispatchEvent(e);
  };
  const focus = () => ta().dispatchEvent(new FocusEvent('focus'));
  const blur = () => ta().dispatchEvent(new FocusEvent('blur'));
  return { h, ctx, sent, copied, mouse, key, focus, blur, parent };
}

// ------------------------------------------------------------ glyph options

describe('font weight and letter spacing', () => {
  it('regular and bold text use the configured weights, and setOptions changes them live', () => {
    const { h, ctx } = mount({ fontWeight: 300, fontWeightBold: 600 });
    h.apply(snapshot(['plain', '', '', '']));
    h.renderer.render();
    const fonts = () => ctx.take().filter((c) => c.op === 'fillText' && c.canvas === h.renderer.canvas).map((c) => c.font);
    expect(fonts()[0]).toMatch(/^300 14px /);
    h.setOptions({ fontWeight: 500 });
    h.renderer.render();
    expect(fonts()[0]).toMatch(/^500 14px /);
  });

  it('default weights keep the old font strings (normal = no token, bold = "bold")', () => {
    const { h } = mount();
    expect(h.renderer.fontCss).toMatch(/^14px /);
    h.setOptions({ fontWeight: 'bold' });
    expect(h.renderer.fontCss).toMatch(/^bold 14px /);
  });

  it('letter spacing widens the cell; glyph runs snap to the wider cell', () => {
    const { h, ctx } = mount();
    expect(h.renderer.cellWidth).toBe(8); // round(8.4)
    h.setOptions({ letterSpacing: 2 });
    expect(h.renderer.cellWidth).toBe(10); // round(8.4 + 2)
    h.apply(snapshot(['abc', '', '', '']));
    h.renderer.render();
    const run = ctx.take().find((c) => c.op === 'fillText' && c.args[0] === 'abc')!;
    expect(parseFloat(run.letterSpacing)).toBeCloseTo(10 - 8.4, 5);
    const mounted = mount({ letterSpacing: -1 });
    expect(mounted.h.renderer.cellWidth).toBe(7); // round(8.4 - 1)
  });

  it('a wider cell re-fits the owner grid (fewer columns in the same box)', () => {
    const resizes: Array<[number, number]> = [];
    const { h, parent } = mount({ onResize: (c, r) => resizes.push([c, r]) });
    Object.defineProperty(parent, 'clientWidth', { value: 99, configurable: true });
    Object.defineProperty(parent, 'clientHeight', { value: 100, configurable: true });
    h.setOptions({ letterSpacing: 2 });
    expect(resizes.at(-1)?.[0]).toBe(Math.floor(99 / 10));
  });
});

// ------------------------------------------------------------ transparency

describe('allowTransparency', () => {
  const alpha = (canvas: HTMLCanvasElement) => (canvas.getContext('2d') as unknown as RecordingContext).attributes?.alpha;

  it('opaque by default; transparent canvases clear each repainted row before its background', () => {
    const opaque = mount();
    expect(opaque.h.renderer.canvases.map(alpha)).toEqual(opaque.h.renderer.canvases.map(() => false));
    opaque.h.apply(snapshot(['x', '', '', '']));
    opaque.h.renderer.render();
    expect(opaque.ctx.take().filter((c) => c.op === 'clearRect')).toHaveLength(0);
    const clear = mount({ allowTransparency: true, theme: { ...defaultTheme, background: 'rgba(0,0,0,0.5)' } });
    expect(alpha(clear.h.renderer.canvas)).toBe(true);
    clear.h.apply(snapshot(['x', '', '', '']));
    clear.h.renderer.render();
    expect(clear.ctx.take().filter((c) => c.op === 'clearRect' && c.canvas === clear.h.renderer.canvas)).toHaveLength(ROWS);
  });

  it('setOptions rebuilds the canvases with the new alpha and repaints', () => {
    const { h, ctx } = mount();
    h.apply(snapshot(['x', '', '', '']));
    h.renderer.render();
    const before = h.renderer.canvas;
    h.setOptions({ allowTransparency: true });
    expect(h.renderer.canvas).not.toBe(before);
    expect(alpha(h.renderer.canvas)).toBe(true);
    expect(before.isConnected).toBe(false);
    h.renderer.render();
    expect(ctx.take().filter((c) => c.op === 'clearRect' && c.canvas === h.renderer.canvas)).toHaveLength(ROWS);
  });
});

// ------------------------------------------------------------ cursor

describe('cursor options', () => {
  const cursorOps = (ctx: ReturnType<typeof installRecordingContext>, canvas: HTMLCanvasElement) =>
    ctx
      .take()
      .filter((c) => c.canvas === canvas && c.op.endsWith('Rect') && c.fillStyle === defaultTheme.cursor)
      .map((c) => `${c.op}@${c.globalAlpha}`);

  it('inactive style: none draws nothing, dim draws the active shape at half strength — set live', () => {
    const { h, ctx, focus, blur } = mount();
    h.apply(snapshot(['x', '', '', '']));
    focus();
    blur();
    h.renderer.render();
    expect(cursorOps(ctx, h.renderer.canvas)).toEqual(['strokeRect@1']); // default 'outline'
    h.setOptions({ cursorInactiveStyle: 'none' });
    h.renderer.render();
    expect(cursorOps(ctx, h.renderer.canvas)).toEqual([]);
    h.setOptions({ cursorInactiveStyle: 'dim' });
    h.renderer.render();
    expect(cursorOps(ctx, h.renderer.canvas)).toEqual(['fillRect@0.5']);
    focus();
    h.renderer.render();
    expect(cursorOps(ctx, h.renderer.canvas)).toEqual(['fillRect@1']);
  });

  it('cursorBlink turns the local blink timer on and off live', () => {
    vi.useFakeTimers();
    const { h, focus } = mount();
    focus();
    const timer = () => (h.renderer as unknown as { blinkTimer?: unknown }).blinkTimer;
    expect(timer()).toBeUndefined();
    h.setOptions({ cursorBlink: true });
    expect(timer()).toBeDefined();
    h.setOptions({ cursorBlink: false });
    expect(timer()).toBeUndefined();
  });

  it('the frame’s blink state (wire v2) wins over the cursorBlink option, as the shape does', () => {
    vi.useFakeTimers();
    const { h, focus } = mount({ cursorBlink: false });
    focus();
    const timer = () => (h.renderer as unknown as { blinkTimer?: unknown }).blinkTimer;
    h.apply(snapshot(['x', '', '', ''], { cursor: { row: 0, col: 0, visible: true, shape: 'block', blinking: true } }));
    h.renderer.render();
    expect(timer()).toBeDefined(); // the program asked for a blinking cursor
    h.setOptions({ cursorBlink: true });
    h.apply(wireFrame('damage', { seq: 2, cols: COLS, rows: ROWS, cursor: { row: 0, col: 0, visible: true, shape: 'block', blinking: false }, lines: [] }));
    h.renderer.render();
    expect(timer()).toBeUndefined(); // steady per the VT, whatever the option says
  });

  it('the frame’s cursor shape wins over the local cursorStyle (the VT owns the shape)', () => {
    const { h, ctx, focus } = mount({ cursorStyle: 'bar' });
    h.apply(snapshot(['x', '', '', ''], { cursor: { row: 0, col: 0, visible: true, shape: 'underline' } }));
    focus();
    h.renderer.render();
    const ops = ctx.take().filter((c) => c.canvas === h.renderer.canvas && c.op === 'fillRect' && c.fillStyle === defaultTheme.cursor);
    expect(ops.map((c) => c.args[3])).toEqual([2]); // underline: 2px high
    h.setOptions({ cursorStyle: 'block' });
    expect(h.renderer.option('cursorStyle')).toBe('block');
  });
});

// ------------------------------------------------------------ keyboard

it('a key that types several characters types them; the name of a key is no text', () => {
  const { h, sent, key } = mount();
  h.apply(snapshot(['', '', '', '']));
  key('لا', { code: 'KeyB' });
  expect(sent.at(-1)).toEqual({ type: 'text', data: 'لا' });
  // A layout may put an arrow on a letter (Linux); F13 has no character.
  for (const [k, code] of [['ArrowLeft', 'KeyH'], ['Enter', 'Enter'], ['F13', 'F13'], ['Unidentified', 'KeyB'], ['Process', 'KeyB']]) {
    sent.length = 0;
    key(k, { code });
    expect(sent.filter((e) => e.type === 'text'), k).toEqual([]);
  }
});

describe('macOS Option key', () => {
  it('composes a character by default (Option+f = ƒ as text); with macOptionIsMeta it is alt + the key', () => {
    platform('MacIntel');
    const { h, sent, key } = mount();
    h.apply(snapshot(['', '', '', '']));
    key('ƒ', { code: 'KeyF', altKey: true });
    expect(sent.at(-1)).toEqual({ type: 'text', data: 'ƒ' });
    h.setOptions({ macOptionIsMeta: true });
    key('ƒ', { code: 'KeyF', altKey: true });
    expect(sent.at(-1)).toMatchObject({ type: 'key', key: 'f', mods: { alt: true } });
    key('Ï', { code: 'KeyF', altKey: true, shiftKey: true });
    expect(sent.at(-1)).toMatchObject({ type: 'key', key: 'F', mods: { alt: true, shift: true } });
    key('ArrowLeft', { code: 'ArrowLeft', altKey: true });
    expect(sent.at(-1)).toMatchObject({ type: 'key', key: 'ArrowLeft', mods: { alt: true } });
  });

  it('Option as Meta covers dead keys (Option+e is alt+e, not an accent); without it a dead key stays the browser’s', () => {
    platform('MacIntel');
    const { h, sent, key } = mount();
    h.apply(snapshot(['', '', '', '']));
    key('Dead', { code: 'KeyE', altKey: true });
    expect(sent).toEqual([]);
    h.setOptions({ macOptionIsMeta: true });
    key('Dead', { code: 'KeyE', altKey: true });
    expect(sent.at(-1)).toMatchObject({ type: 'key', key: 'e', mods: { alt: true } });
    key('Dead', { code: 'IntlRo', altKey: true }); // no base character: left alone
    expect(sent).toHaveLength(1);
  });

  it('Option as Meta sends the key of the layout, and what Shift makes of it there', () => {
    platform('MacIntel');
    const { h, sent, key } = mount({ macOptionIsMeta: true });
    h.apply(snapshot(['', '', '', '']));
    const meta = (k: string, code: string, keyCode: number, shiftKey = false) => {
      key(k, { code, keyCode, altKey: true, shiftKey });
      const e = sent.at(-1);
      return e?.type === 'key' ? e.key : e;
    };
    // A US layout: M-. M-> M-_ M-b, and digits as ever.
    expect([meta('≥', 'Period', 190), meta('˘', 'Period', 190, true)]).toEqual(['.', '>']);
    expect([meta('—', 'Minus', 189, true), meta('∫', 'KeyB', 66), meta('⁄', 'Digit1', 49, true)]).toEqual(['_', 'b', '1']);
    // Korean: Option leaves the symbols alone.
    expect([meta('.', 'Period', 190), meta('>', 'Period', 190, true), meta('_', 'Minus', 189, true)]).toEqual(['.', '>', '_']);
    // Russian: no Latin letters, so it is the key's place.
    expect([meta('и', 'KeyB', 66), meta('И', 'KeyB', 66, true)]).toEqual(['b', 'B']);
    // French: A is where Q is, the comma where M is, Shift+; is a full stop, and `:` needs no Shift.
    expect([meta('æ', 'KeyQ', 65), meta('Æ', 'KeyQ', 65, true), meta('∞', 'KeyM', 188)]).toEqual(['a', 'A', ',']);
    expect([meta('…', 'Comma', 190, true), meta('÷', 'Period', 186)]).toEqual(['.', ':']);
    // German: < > on the key beside the left Shift, + next to Ü, - and _ where the slash is, Shift+, for the semicolon.
    expect([meta('≤', 'Backquote', 188), meta('≥', 'Backquote', 190, true), meta('±', 'BracketRight', 187)]).toEqual(['<', '>', '+']);
    expect([meta('–', 'Slash', 189), meta('—', 'Slash', 189, true), meta('˛', 'Comma', 186, true)]).toEqual(['-', '_', ';']);
    // Dvorak has = where the German + is.
    expect([meta('≠', 'BracketRight', 187), meta('±', 'BracketRight', 187, true)]).toEqual(['=', '+']);
    // The numeric keypad's own symbols are chords too.
    expect([meta('-', 'NumpadSubtract', 109), meta('.', 'NumpadDecimal', 110), meta('5', 'Numpad5', 101)]).toEqual(['-', '.', '5']);
  });

  it('Option as Meta still types the symbols a layout has nowhere else', () => {
    platform('MacIntel');
    const { h, sent, key } = mount({ macOptionIsMeta: true });
    h.apply(snapshot(['', '', '', '']));
    const press = (k: string, code: string, shiftKey = false, keyCode = 0) => {
      key(k, { code, keyCode, altKey: true, shiftKey });
      return sent.at(-1);
    };
    // German @ [ |, French { , British #, the Korean backquote.
    for (const [k, code] of [['@', 'KeyL'], ['[', 'Digit5'], ['|', 'Digit7'], ['{', 'Digit5'], ['#', 'Digit3'], ['`', 'Backquote']]) {
      expect(press(k, code)).toEqual({ type: 'text', data: k });
    }
    expect(press(')', 'Minus', true)).toEqual({ type: 'text', data: ')' });
    // A key's own symbol is the chord: Korean M-. M-> M-!, and M-~ of a US layout, whose Option+Shift has a backquote.
    for (const [k, code, shift, sends, keyCode] of [
      ['.', 'Period', false, '.', 190], ['>', 'Period', true, '>', 190], ['!', 'Digit1', true, '1', 49], ['`', 'Backquote', true, '~', 192],
    ] as const) {
      expect(press(k, code, shift, keyCode)).toMatchObject({ type: 'key', key: sends, mods: { alt: true, shift } });
    }
  });

  it('elsewhere Alt is always Meta (the option does not apply)', () => {
    platform('Linux x86_64');
    const { h, sent, key } = mount({ macOptionIsMeta: false });
    h.apply(snapshot(['', '', '', '']));
    key('f', { code: 'KeyF', altKey: true });
    expect(sent.at(-1)).toMatchObject({ type: 'key', key: 'f', mods: { alt: true } });
  });
});

// ------------------------------------------------------------ pointer

describe('pointer options set live', () => {
  it('macOptionClickForcesSelection: Option+drag selects over mouse tracking instead of reporting', () => {
    platform('MacIntel');
    const { h, sent, mouse } = mount();
    h.apply(snapshot(['hello world', '', '', ''], { modes: modes({ mouse: 'click' }) }));
    mouse('mousedown', 0, 0, { altKey: true });
    mouse('mouseup', 0, 0, { altKey: true });
    expect(sent.filter((e) => e.type === 'mouse')).toHaveLength(2); // press + release go to the program (option off)
    sent.length = 0;
    h.setOptions({ macOptionClickForcesSelection: true });
    mouse('mousedown', 0, 0, { altKey: true });
    mouse('mousemove', 0, 4, { altKey: true });
    mouse('mouseup', 0, 4, { altKey: true });
    expect(sent.filter((e) => e.type === 'mouse')).toEqual([]);
    expect(h.getSelection()).toBe('hello'); // a plain selection, not a block
  });

  it('word separators, right-click word selection and copyOnSelect follow setOptions', () => {
    const { h, mouse, copied } = mount();
    h.apply(snapshot(['a.b c', '', '', '']));
    mouse('mousedown', 0, 0, { detail: 2 });
    mouse('mouseup', 0, 0);
    expect(h.getSelection()).toBe('a.b');
    h.setOptions({ wordSeparators: ' .' });
    mouse('mousedown', 0, 0, { detail: 2 });
    mouse('mouseup', 0, 0);
    expect(h.getSelection()).toBe('a');
    h.clearSelection();
    mouse('mousedown', 0, 4, { button: 2 });
    expect(h.screen.hasSelection()).toBe(false);
    h.setOptions({ rightClickSelectsWord: true });
    mouse('mousedown', 0, 4, { button: 2 });
    expect(h.getSelection()).toBe('c');
    expect(copied).toEqual([]);
    h.setOptions({ copyOnSelect: true });
    mouse('mousedown', 0, 0);
    mouse('mousemove', 0, 2);
    mouse('mouseup', 0, 2);
    expect(copied).toEqual(['a.b']);
  });

  it('scroll sensitivity and the fast-scroll modifier follow setOptions', () => {
    const { h, mouse } = mount();
    h.apply(wireFrame('snapshot', { cols: COLS, rows: ROWS, topId: 50, scrollbackLen: 50, lines: [0, 1, 2, 3].map((y) => lineAt(50 + y, y, 'r')) }));
    const top = () => h.screen.displayOffset();
    const wheel = (init: WheelEventInit = {}) => mouse('wheel', 0, 0, { deltaY: -1, deltaMode: WheelEvent.DOM_DELTA_LINE, ...init } as WheelEventInit);
    wheel();
    expect(top()).toBe(1);
    h.setOptions({ scrollSensitivity: 3 });
    wheel();
    expect(top()).toBe(4);
    wheel({ altKey: true }); // default fast modifier: alt × 5
    expect(top()).toBe(9);
    h.setOptions({ fastScrollModifier: 'ctrl', fastScrollSensitivity: 10 });
    wheel({ altKey: true }); // alt is no longer fast
    expect(top()).toBe(12);
    wheel({ ctrlKey: true });
    expect(top()).toBe(22);
  });

  it('linkModifier follows setOptions', () => {
    const links: string[] = [];
    const { h, mouse } = mount({ onLink: (u) => links.push(u), linkModifier: 'ctrl' });
    h.apply(snapshot(['go https://a.io/x', '', '', '']));
    mouse('mousedown', 0, 6);
    mouse('mouseup', 0, 6);
    expect(links).toEqual([]);
    h.setOptions({ linkModifier: 'none' });
    mouse('mousedown', 0, 6);
    mouse('mouseup', 0, 6);
    expect(links).toEqual(['https://a.io/x']);
  });
});

// ------------------------------------------------------------ padding

describe('a padded parent', () => {
  it('the owner fits the parent’s content box (client size less CSS padding)', () => {
    const resizes: Array<[number, number]> = [];
    const { h, parent } = mount({ onResize: (c, r) => resizes.push([c, r]) }, { padding: '10px 9px 5px 9px' });
    Object.defineProperty(parent, 'clientWidth', { value: h.renderer.cellWidth * 12 + 18, configurable: true });
    Object.defineProperty(parent, 'clientHeight', { value: h.renderer.cellHeight * 5 + 15, configurable: true });
    h.setFont({ fontSize: 14 }); // re-fit now (ResizeObserver does not fire in happy-dom)
    expect(resizes.at(-1)).toEqual([12, 5]);
  });

  it('a padding change is read on the next box change (ResizeObserver / font), not cached from mount', () => {
    const resizes: Array<[number, number]> = [];
    const { h, parent } = mount({ onResize: (c, r) => resizes.push([c, r]) });
    Object.defineProperty(parent, 'clientWidth', { value: h.renderer.cellWidth * 12 + 18, configurable: true });
    Object.defineProperty(parent, 'clientHeight', { value: h.renderer.cellHeight * 5 + 15, configurable: true });
    h.setFont({ fontSize: 14 });
    expect(resizes.at(-1)).toEqual([14, 5]); // no padding: 114 / 8
    parent.style.padding = '10px 9px 5px 9px';
    h.setFont({ fontSize: 14 });
    expect(resizes.at(-1)).toEqual([12, 5]);
  });
});
