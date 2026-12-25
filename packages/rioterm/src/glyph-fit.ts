// How a glyph sits in its cells. The VT decides how many cells a character
// takes; the font decides how wide it is, and a fallback font rarely agrees
// with the primary one. One place decides size and position, so the grid,
// the cursor, predictions, the composition text and the atlas draw a
// character the same way.
//
//  - Two-cell East Asian text grows until it fills its cells or the row
//    (never more than CJK_MAX) and is centred: at its natural size it
//    leaves gaps of half a letter between syllables.
//  - Two-cell emoji are sized by their ink to the height of the row.
//  - A one-cell symbol wider than its cell (① ℃) uses the next cell when
//    that is blank, else it shrinks as a whole. It never grows.
//  - Other letters and digits (Thai, Devanagari, Cyrillic from a fallback
//    font) keep their size and are only squeezed across when too wide:
//    scaling each one by its own width would give one word several sizes.

import { STYLE_BOLD, STYLE_ITALIC } from './cells.js';

/** East Asian Wide/Fullwidth ranges (coarse; outside them = unsure). */
export function isWideCodepoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo, leading consonants (medial/final are width 0)
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals .. CJK symbols and punctuation
    (cp >= 0x3041 && cp <= 0x33ff) || // Kana, Bopomofo, Hangul Compatibility Jamo .. CJK Compatibility
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK Compatibility Forms
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Extensions B and later
  );
}

/** Two-cell pictographs. Below U+0040: the base of a keycap (1️⃣). */
const isEmoji = (cp: number) => (cp >= 0x1f000 && cp < 0x20000) || (cp >= 0x2300 && cp <= 0x2bff) || cp < 0x40;

/** Largest enlargement of East Asian text: what the common line height of 1.2 allows. A taller row adds space, not size. */
const CJK_MAX = 1.2;
/** Ink above the baseline of East Asian glyphs, em (0.75-0.80 on the system faces, D2Coding and Nanum Gothic Coding). */
const CJK_ASCENT = 0.8;
/** Distinct glyphs (and pairs of them) remembered before starting over. */
const MAX_FITS = 8192;

export interface GlyphFit {
  /** Font size, CSS px. */
  size: number;
  /** Offset of the first glyph from the left cell edge and from the baseline, CSS px. */
  dx: number;
  dy: number;
  /** Advance at `size`, before any squeeze. */
  width: number;
  /** Letter spacing that puts the next glyph of the same `run` on its cells. */
  gap: number;
  /** Squeeze to this width (fillText maxWidth). */
  maxWidth: number | undefined;
  /** The ink leaves the row (Ỗ, ฎุ). */
  tall: boolean;
  /** Glyphs with the same non-zero value can share one fillText. */
  run: number;
}

export interface CellMetrics {
  /** All in CSS px, on whole device pixels of `dpr` except the font size. */
  fontSize: number;
  cellWidth: number;
  cellHeight: number;
  baseline: number;
  dpr: number;
}

export interface CellFont {
  fontFamily: string;
  /** CSS px. */
  fontSize: number;
  /** Multiple of the font size. */
  lineHeight: number;
  letterSpacing: number;
  fontWeight: 'normal' | 'bold' | number;
  fontWeightBold: 'normal' | 'bold' | number;
}

/** CSS font shorthand for a style at a size. */
export function fontOf(f: CellFont, flags = 0, size = f.fontSize): string {
  const italic = flags & STYLE_ITALIC ? 'italic ' : '';
  const w = flags & STYLE_BOLD ? f.fontWeightBold : f.fontWeight;
  const weight = w === 'normal' || w === 400 ? '' : `${w} `;
  return `${italic}${weight}${size}px ${f.fontFamily}`;
}

/** The cell of a font at a display scale. */
export function measureCell(ctx: CanvasRenderingContext2D, f: CellFont, dpr: number): CellMetrics {
  ctx.font = fontOf(f);
  const metrics = ctx.measureText('W');
  // Whole device pixels: cell edges stay sharp, and the cell keeps close to the font's own advance on every display.
  const cellWidth = Math.max(1, Math.round((metrics.width + f.letterSpacing) * dpr)) / dpr;
  const cellHeight = Math.max(1, Math.round(f.fontSize * f.lineHeight * dpr)) / dpr;
  // Up: accents need the room above more than descenders the room below.
  const baseline =
    Math.ceil(((cellHeight + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2) * dpr) / dpr;
  return { fontSize: f.fontSize, cellWidth, cellHeight, baseline, dpr };
}

export class GlyphFitter {
  /** Advance of the primary font. */
  readonly advance: number;
  /** Code point + style -> PRIMARY | TALL. */
  private primary = new Map<number, number>();
  private fits = new Map<number | string, GlyphFit>();
  private runs = new Map<string, number>();
  private pairs = new Map<string, boolean>();

  constructor(
    private readonly m: CellMetrics,
    private readonly font: (flags: number, size?: number) => string,
    /** A context whose canvas is in the document: WebKit hides user-installed fonts from a detached one. */
    private readonly context: () => CanvasRenderingContext2D,
  ) {
    this.advance = this.measure('W', font(0)).width;
  }

  /** The font draws it at the primary advance (its own face, not a fallback): it may join a run of text. */
  isPrimary(cp: number, flags: number): boolean {
    return (this.primaryBits(cp, flags) & 1) !== 0;
  }

  /** The ink of a primary glyph leaves the row. */
  isTall(cp: number, flags: number): boolean {
    return (this.primaryBits(cp, flags) & 2) !== 0;
  }

  /**
   * Fit of one character (`text` = `cp`, or a cluster starting with it).
   * `nextBlank`: nothing is drawn in the cell after it.
   */
  fit(text: string, cp: number, flags: number, wide: boolean, nextBlank: boolean): GlyphFit {
    const style = (flags & STYLE_BOLD ? 1 : 0) + (flags & STYLE_ITALIC ? 2 : 0) + (wide ? 4 : 0) + (nextBlank ? 8 : 0);
    const key = text.length > (cp > 0xffff ? 2 : 1) ? `${style} ${text}` : cp * 16 + style;
    let fit = this.fits.get(key);
    if (!fit) {
      if (this.fits.size >= MAX_FITS) this.fits.clear();
      this.fits.set(key, (fit = this.compute(text, cp, flags, wide, nextBlank)));
    }
    return fit;
  }

  /** Natural advance of text at the primary size. */
  widthOf(text: string, flags: number): number {
    return this.measure(text, this.font(flags)).width;
  }

  private compute(text: string, cp: number, flags: number, wide: boolean, nextBlank: boolean): GlyphFit {
    const { fontSize, cellWidth, cellHeight, baseline, dpr } = this.m;
    const box = cellWidth * (wide ? 2 : 1);
    const m = this.measure(text, this.font(flags));
    const single = text.length === (cp > 0xffff ? 2 : 1);
    // WebKit's measured box misses the height of stacked marks (NFD ế).
    const stacked = !single && (text.normalize('NFD').match(/\p{M}/gu)?.length ?? 0) > 1;
    const natural: GlyphFit = { size: fontSize, dx: 0, dy: 0, width: m.width, gap: 0, maxWidth: box, tall: stacked || this.leavesRow(m), run: 0 };
    // In a run it is not squeezed either (letter spacing takes the difference).
    if (single && !wide && this.isPrimary(cp, flags)) return { ...natural, maxWidth: undefined };
    const cjk = wide && isWideCodepoint(cp);
    const emoji = wide && !cjk && isEmoji(cp);
    if (!cjk && !emoji) {
      if (wide || m.width <= 0 || /[\p{L}\p{M}\p{Nd}]/u.test(String.fromCodePoint(cp))) return natural;
      // Symbols. A twentieth over the cell is squeezed: not worth another size or the next cell.
      if (m.width <= cellWidth * 1.05) return { ...natural, dx: Math.max(0, (box - m.width) / 2) };
      if (nextBlank && m.width <= cellWidth * 2) return { ...natural, maxWidth: undefined };
    }
    const ink = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    const tallest = cjk ? Math.max(1, Math.min(CJK_MAX, cellHeight / fontSize)) : emoji && ink > 0 ? cellHeight / ink : 1;
    const widest = (nextBlank && !wide ? 2 * cellWidth : box) / Math.max(m.width, 0.01);
    const size = Math.floor(fontSize * Math.min(tallest, widest) * 100) / 100;
    const scale = size / fontSize;
    // Measured again rather than scaled: over a long run a hinted advance would drift off the grid.
    const s = scale === 1 ? m : this.measure(text, this.font(flags, size));
    const up = (v: number) => Math.ceil(v * dpr) / dpr;
    let dy = 0;
    if (cjk) dy = Math.max(0, up(CJK_ASCENT * size - baseline)); // down only as far as the top needs
    else if (emoji) dy = up((cellHeight - ink * scale) / 2 + m.actualBoundingBoxAscent * scale - baseline);
    const gap = box - s.width;
    const tall = stacked || this.leavesRow(s, dy);
    // Only single code points share a fillText: letter spacing could pull a cluster apart.
    const run = cjk && single ? this.runOf(`${size} ${dy} ${gap.toFixed(3)} ${tall}`) : 0;
    return { size, dy, width: s.width, tall, run, gap: run ? gap : 0, dx: Math.max(0, gap / 2), maxWidth: undefined };
  }

  /**
   * Two glyphs of the same `run` keep their advances next to each other.
   * Fonts kern kana, and browsers trim the space between fullwidth
   * punctuation: such a pair would pull the rest of the run off its cells.
   */
  joins(a: string, b: string, flags: number, fit: GlyphFit): boolean {
    const key = `${fit.run} ${flags & (STYLE_BOLD | STYLE_ITALIC)} ${a}${b}`;
    let ok = this.pairs.get(key);
    if (ok === undefined) {
      if (this.pairs.size >= MAX_FITS) this.pairs.clear();
      const font = this.font(flags, fit.size);
      const apart = this.measure(a, font).width + this.measure(b, font).width;
      this.pairs.set(key, (ok = Math.abs(this.measure(a + b, font).width - apart) < 0.01));
    }
    return ok;
  }

  private runOf(kind: string): number {
    let run = this.runs.get(kind);
    if (!run) this.runs.set(kind, (run = this.runs.size + 1));
    return run;
  }

  private primaryBits(cp: number, flags: number): number {
    const key = cp + (flags & STYLE_BOLD ? 0x200000 : 0) + (flags & STYLE_ITALIC ? 0x400000 : 0);
    let bits = this.primary.get(key);
    if (bits === undefined) {
      const m = this.measure(String.fromCodePoint(cp), this.font(flags));
      bits = (cp <= 0xffff && Math.abs(m.width - this.advance) < 0.01 ? 1 : 0) + (this.leavesRow(m) ? 2 : 0);
      this.primary.set(key, bits);
    }
    return bits;
  }

  /** Within a device pixel of the edge counts: drawn ink reaches that far past the measured box. */
  private leavesRow(m: TextMetrics, dy = 0): boolean {
    const { baseline, cellHeight, dpr } = this.m;
    return (
      m.actualBoundingBoxAscent - dy > baseline - 1 / dpr ||
      m.actualBoundingBoxDescent + dy > cellHeight - baseline - 1 / dpr
    );
  }

  private measure(text: string, font: string): TextMetrics {
    const ctx = this.context();
    const { font: before, letterSpacing } = ctx;
    // Not where it is unsupported: setting it would make it look supported.
    if (letterSpacing !== undefined) ctx.letterSpacing = '0px';
    ctx.font = font;
    const m = ctx.measureText(text);
    ctx.font = before;
    if (letterSpacing !== undefined) ctx.letterSpacing = letterSpacing;
    return m;
  }
}
