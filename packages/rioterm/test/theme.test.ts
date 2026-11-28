// Theme: the host passes resolved colours; optional tokens fall back to
// the base palette, and packed colours resolve once per word.

import { describe, expect, it } from 'vitest';

import { COLOR_INDEXED, COLOR_NAMED, COLOR_RGB } from '../src/cells.js';
import { ColorResolver, defaultTheme, themeExtra, type Theme } from '../src/theme.js';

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
});
