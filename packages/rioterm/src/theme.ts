// Packed cell colors -> CSS. The wasm side never resolves named/indexed
// colors; the theme lives here (matching how canario resolves them on the
// Swift side). Named payloads are rio-vt NamedColor discriminants.

import { COLOR_INDEXED, COLOR_NAMED, COLOR_RGB } from './cells.js';

export interface Theme {
  foreground: string;
  background: string;
  cursor: string;
  selectionForeground: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
  /** Numbered colours (0 to 255, `#rrggbb`) in place of the ones above and of the standard palette. */
  palette?: Record<number, string>;
  /** Glyph colour under a block cursor (default: background). */
  cursorAccent?: string;
  /** Search hits (renderer-side highlight of ranges found by the VT). */
  searchMatchBackground?: string;
  searchActiveBackground?: string;
  searchActiveForeground?: string;
  /** Scrollbar thumb of mounted views. */
  scrollbarThumb?: string;
  /**
   * Least contrast (WCAG ratio, 1 to 21) of text against the background of its own cell. Absent: colours are drawn as
   * they are. One palette colours text and backgrounds alike, so a palette that suits the terminal's background says
   * nothing about white on red: only the cell does.
   */
  minimumContrast?: number;
}

/** Optional theme keys with their fallbacks, so hosts may pass only the 21 base colours. */
export function themeExtra(theme: Theme): Required<Pick<Theme, 'cursorAccent' | 'searchMatchBackground' | 'searchActiveBackground' | 'searchActiveForeground' | 'scrollbarThumb'>> {
  return {
    cursorAccent: theme.cursorAccent ?? theme.background,
    searchMatchBackground: theme.searchMatchBackground ?? theme.brightBlack,
    searchActiveBackground: theme.searchActiveBackground ?? theme.yellow,
    searchActiveForeground: theme.searchActiveForeground ?? theme.black,
    scrollbarThumb: theme.scrollbarThumb ?? theme.brightBlack,
  };
}

/**
 * The colours a program set for itself (OSC 4, 10, 11, 12), as the VT sends them: always all of them. What is null or
 * missing is the theme's.
 */
export interface ProgramColors {
  type: 'colors';
  /** `#rrggbb`, as every colour here. */
  fg: string | null;
  bg: string | null;
  cursor: string | null;
  /** The numbered ones that were changed. */
  palette: Record<number, string>;
}

/** A theme with a program's colours over it. */
export function withProgramColors(theme: Theme, colors: ProgramColors): Theme {
  const own = (color: string | null | undefined) => (color && channels(color) ? color : undefined);
  const background = own(colors.bg);
  const cursor = own(colors.cursor);
  return {
    ...theme,
    foreground: own(colors.fg) ?? theme.foreground,
    background: background ?? theme.background,
    cursor: cursor ?? theme.cursor,
    // The theme's colour under its cursor says nothing about another cursor or background.
    cursorAccent: background || cursor ? (background ?? theme.background) : theme.cursorAccent,
    palette: { ...theme.palette, ...Object.fromEntries(Object.entries(colors.palette ?? {}).filter(([, c]) => own(c))) },
  };
}

/** Rio's default color scheme (rio-vt config/colors/defaults.rs). */
export const defaultTheme: Theme = {
  foreground: '#FFFFFF',
  background: '#0F0D0E',
  cursor: '#F712FF',
  selectionForeground: '#44C9F0',
  selectionBackground: '#1C191A',
  black: '#393A3D',
  red: '#FF1261',
  green: '#2AD947',
  yellow: '#FCBA28',
  blue: '#2D9AFF',
  magenta: '#DD30FF',
  cyan: '#17D5DF',
  white: '#E7E7E7',
  brightBlack: '#6B6B6B',
  brightRed: '#C55555',
  brightGreen: '#AAC474',
  brightYellow: '#FECA88',
  brightBlue: '#82B8C8',
  brightMagenta: '#C28CB8',
  brightCyan: '#93D3C3',
  brightWhite: '#F8F8F8',
  cursorAccent: '#0F0D0E',
  searchMatchBackground: '#6B6B6B',
  searchActiveBackground: '#FCBA28',
  searchActiveForeground: '#0F0D0E',
  scrollbarThumb: '#6B6B6B',
};

// NamedColor discriminants past the 16 ANSI entries.
const NAMED_FOREGROUND = 256;
const NAMED_BACKGROUND = 257;
const NAMED_CURSOR = 258;
const NAMED_DIM_BLACK = 259; // ..266 = DimWhite
const NAMED_LIGHT_FOREGROUND = 267;
const NAMED_DIM_FOREGROUND = 268;

function hexChannel(value: number): string {
  return value.toString(16).padStart(2, '0');
}

function dim(color: string): string {
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  return `#${hexChannel((r * 2 / 3) | 0)}${hexChannel((g * 2 / 3) | 0)}${hexChannel((b * 2 / 3) | 0)}`;
}

/** The standard xterm 256-color palette, with slots 0-15 from the theme. */
export function buildPalette(theme: Theme): string[] {
  const palette: string[] = [
    theme.black,
    theme.red,
    theme.green,
    theme.yellow,
    theme.blue,
    theme.magenta,
    theme.cyan,
    theme.white,
    theme.brightBlack,
    theme.brightRed,
    theme.brightGreen,
    theme.brightYellow,
    theme.brightBlue,
    theme.brightMagenta,
    theme.brightCyan,
    theme.brightWhite,
  ];
  const steps = [0, 95, 135, 175, 215, 255];
  for (let r = 0; r < 6; r++)
    for (let g = 0; g < 6; g++)
      for (let b = 0; b < 6; b++)
        palette.push(`#${hexChannel(steps[r])}${hexChannel(steps[g])}${hexChannel(steps[b])}`);
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10;
    palette.push(`#${hexChannel(v)}${hexChannel(v)}${hexChannel(v)}`);
  }
  for (const [index, color] of Object.entries(theme.palette ?? {})) {
    if (Number(index) < palette.length) palette[Number(index)] = color;
  }
  return palette;
}

/** What a colour a program picked itself (256 colours, RGB) is held to at most: it is changed only where it is hard to see. */
const LEAST_FOR_EXACT = 3;

const channels = (css: string): [number, number, number] | undefined => {
  const hex = /^#([0-9a-f]{6})$/i.exec(css);
  if (!hex) return undefined;
  const v = parseInt(hex[1], 16);
  return [v >> 16, (v >> 8) & 0xff, v & 0xff];
};
const luminance = (rgb: readonly number[]): number => {
  const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/**
 * `fg` with at least `least` contrast on `bg`, changed no more than that needs. It stays on its side of the background
 * (white on red stays white) unless even the end of that side is hard to read there. Text in the colour of its
 * background is hidden on purpose, and a colour that is not `#rrggbb` cannot be judged: both stay.
 */
export function readableOn(fg: string, bg: string, least: number): string {
  const text = channels(fg);
  const back = channels(bg);
  if (!text || !back || text.join() === back.join()) return fg;
  const behind = luminance(back);
  const own = luminance(text);
  if (ratio(own, behind) >= least) return fg;
  const side = own >= behind ? 1 : 0;
  const end = ratio(side, behind) >= Math.min(least, LEAST_FOR_EXACT) ? side : 1 - side;
  for (let step = 1; step <= 20; step++) {
    const mixed = text.map((v) => Math.round(v + (end * 255 - v) * (step / 20)));
    if (ratio(luminance(mixed), behind) >= least) return `#${mixed.map(hexChannel).join('')}`;
  }
  return end ? '#ffffff' : '#000000';
}

export class ColorResolver {
  readonly theme: Theme;
  private palette: string[];
  /** Text colour by the packed words of its cell. */
  private texts = new Map<number, string>();
  /** Packed word (+ fg/bg role bit) -> CSS string; avoids a string per cell per frame. */
  private cache = new Map<number, string>();

  constructor(theme: Theme = defaultTheme) {
    this.theme = theme;
    this.palette = buildPalette(theme);
  }

  /** Resolve one packed color word to a CSS color. */
  resolve(packed: number, isForeground: boolean): string {
    // Packed words use 26 bits (kind << 24 | payload); bit 27 keys the role.
    const key = isForeground ? packed + 0x8000000 : packed;
    let css = this.cache.get(key);
    if (css === undefined) {
      css = this.resolveUncached(packed, isForeground);
      if (this.cache.size > 4096) this.cache.clear();
      this.cache.set(key, css);
    }
    return css;
  }

  /** The colour of a cell's text, from the cell's two words: readable on the cell's background if the theme asks for it. */
  text(fgWord: number, bgWord: number, inverse: boolean): string {
    const word = inverse ? bgWord : fgWord;
    const least = this.theme.minimumContrast ?? 1;
    if (least <= 1) return this.resolve(word, !inverse);
    // Two words of 26 bits and the role fit into the 53 bits of a number.
    const key = (inverse ? 2 ** 52 : 0) + fgWord * 2 ** 26 + bgWord;
    let css = this.texts.get(key);
    if (css === undefined) {
      const index = word >>> 24 === COLOR_INDEXED ? word & 0xffffff : undefined;
      const exact = word >>> 24 === COLOR_RGB || (index !== undefined && (index > 15 || !!this.theme.palette?.[index]));
      const bg = this.resolve(inverse ? fgWord : bgWord, inverse);
      css = readableOn(this.resolve(word, !inverse), bg, exact ? Math.min(least, LEAST_FOR_EXACT) : least);
      if (this.texts.size > 4096) this.texts.clear();
      this.texts.set(key, css);
    }
    return css;
  }

  private resolveUncached(packed: number, isForeground: boolean): string {
    const kind = packed >>> 24;
    const payload = packed & 0xffffff;
    switch (kind) {
      case COLOR_RGB:
        return `#${hexChannel((payload >> 16) & 0xff)}${hexChannel((payload >> 8) & 0xff)}${hexChannel(payload & 0xff)}`;
      case COLOR_INDEXED:
        return this.palette[payload] ?? this.theme.foreground;
      case COLOR_NAMED:
      default:
        return this.named(payload, isForeground);
    }
  }

  private named(value: number, isForeground: boolean): string {
    if (value < 16) return this.palette[value];
    switch (value) {
      case NAMED_FOREGROUND:
        return this.theme.foreground;
      case NAMED_BACKGROUND:
        return this.theme.background;
      case NAMED_CURSOR:
        return this.theme.cursor;
      case NAMED_LIGHT_FOREGROUND:
        return this.theme.brightWhite;
      case NAMED_DIM_FOREGROUND:
        return dim(this.theme.foreground);
      default:
        if (value >= NAMED_DIM_BLACK && value <= NAMED_DIM_BLACK + 7) {
          return dim(this.palette[value - NAMED_DIM_BLACK]);
        }
        return isForeground ? this.theme.foreground : this.theme.background;
    }
  }
}
