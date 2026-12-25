// Theme: the host passes resolved colours; optional tokens fall back to
// the base palette, and packed colours resolve once per word.

import { describe, expect, it } from 'vitest';

import { COLOR_INDEXED, COLOR_NAMED, COLOR_RGB } from '../src/cells.js';
import { ColorResolver, defaultTheme, readableOn, themeExtra, type Theme } from '../src/theme.js';

describe('theme', () => {
  it('optional tokens fall back to the base colours', () => {
    const base: Theme = { ...defaultTheme };
    for (const k of ['cursorAccent', 'searchMatchBackground', 'searchActiveBackground', 'searchActiveForeground', 'scrollbarThumb'] as const) {
      delete base[k];
    }
    expect(themeExtra(base)).toEqual({
      cursorAccent: base.background,
      searchMatchBackground: base.brightBlack,
      searchActiveBackground: base.yellow,
      searchActiveForeground: base.black,
      scrollbarThumb: base.brightBlack,
    });
    expect(themeExtra({ ...base, cursorAccent: '#010203' }).cursorAccent).toBe('#010203');
  });

  it('resolves each packed word once and keeps the fg/bg roles apart', () => {
    const r = new ColorResolver(defaultTheme);
    const rgb = ((COLOR_RGB << 24) | 0x0180ff) >>> 0;
    expect(r.resolve(rgb, true)).toBe('#0180ff');
    expect(r.resolve(rgb, true)).toBe(r.resolve(rgb, true));
    expect(r.resolve((COLOR_INDEXED << 24) | 1, true)).toBe(defaultTheme.red);
    // An unknown named colour falls back by role: the cache must not mix roles.
    const unknown = (COLOR_NAMED << 24) | 300;
    expect(r.resolve(unknown, true)).toBe(defaultTheme.foreground);
    expect(r.resolve(unknown, false)).toBe(defaultTheme.background);
  });

  const lum = (css: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

  it('makes text readable on what is behind it, on the side it is on while that side can be read', () => {
    expect(readableOn('#e45649', '#e45649', 4.5)).toBe('#e45649'); // hidden on purpose
    expect(readableOn('#ffffff', '#1c1c1c', 4.5)).toBe('#ffffff');
    expect(readableOn('rgb(1 2 3)', '#000000', 4.5)).toBe('rgb(1 2 3)');
    // 3.51 at first and 3.67 at most: white stays white.
    expect(readableOn('#fafafa', '#e45649', 4.5)).toBe('#ffffff');
    // Light grey on light green cannot get lighter enough.
    expect(contrast(readableOn('#e5e5e5', '#98c379', 4.5), '#98c379')).toBeGreaterThanOrEqual(4.5);
    for (const bg of ['#ffffff', '#1c1c1c', '#777777'])
      for (const fg of ['#fefefe', '#ffff00', '#0000ff', '#767676', '#000001'])
        if (fg !== bg) expect(contrast(readableOn(fg, bg, 4.5), bg)).toBeGreaterThanOrEqual(3);
  });

  it('judges a cell by its own background, and leaves exact colours alone unless they are hard to see', () => {
    const theme: Theme = { ...defaultTheme, background: '#ffffff', foreground: '#383a42', white: '#fafafa', red: '#e45649' };
    const named = (n: number) => ((COLOR_NAMED << 24) | n) >>> 0;
    const rgb = (n: number) => ((COLOR_RGB << 24) | n) >>> 0;
    const as = new ColorResolver(theme);
    const readable = new ColorResolver({ ...theme, minimumContrast: 4.5 });
    const plain = named(257); // the terminal's background
    expect(as.text(named(7), plain, false)).toBe('#fafafa');
    expect(contrast(readable.text(named(7), plain, false), '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(readable.text(named(7), named(1), false)).toBe('#ffffff');
    // The background of the cell keeps its colour.
    expect(readable.resolve(named(1), false)).toBe('#e45649');
    // The same two words, turned around.
    expect(contrast(readable.text(named(1), named(7), true), '#e45649')).toBeGreaterThanOrEqual(3);
    // 3.5 on white: a program's own grey stays; a grey nobody sees does not.
    expect(readable.text(rgb(0x888888), plain, false)).toBe('#888888');
    expect(contrast(readable.text(rgb(0xf0f0f0), plain, false), '#ffffff')).toBeGreaterThanOrEqual(3);
  });
});
