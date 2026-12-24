// Glyph atlas: each distinct (text, bold/italic, colour, cell width) is
// rasterised once into an offscreen page at device pixels, and every later
// frame copies it with drawImage instead of shaping text again. Per-cell
// fillText is what made a full repaint slow on WebKit (WebKitGTK and
// Safari shape and rasterise each call); a copy from the atlas is not.
//
// The atlas belongs to one font + device pixel ratio + cell size: the
// renderer drops it when any of those change. Cell widths are never
// measured here — they come from the VT (narrow = 1 cell, wide = 2). Where
// a glyph sits in them is the caller's `place` (the renderer's GlyphFitter);
// without one a glyph wider than its cells is squeezed into them and a
// narrower one in a wide cell is centred. Asked once per entry. A slot is
// one cell high: ink that leaves the row is cut.

import { STYLE_BOLD, STYLE_ITALIC } from './cells.js';

export interface GlyphSlot {
  page: HTMLCanvasElement;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface GlyphPlace {
  font: string;
  dx: number;
  dy: number;
  maxWidth?: number;
}

export interface GlyphAtlasOptions {
  /** Cell size in device pixels. */
  cellWidth: number;
  cellHeight: number;
  /** Baseline offset inside the cell, device pixels. */
  baseline: number;
  /** CSS font shorthand at device-pixel size for the given style flags. */
  font: (flags: number) => string;
  /** Font, offset from the cell's left edge and baseline, and squeeze width of a glyph, in device pixels. */
  place?: (text: string, flags: number, wide: boolean) => GlyphPlace;
  /** Attached to this element (hidden), pages see fonts WebKit hides from a detached canvas. */
  host?: HTMLElement;
  /** Square page edge in device pixels. Default 1024. */
  pageSize?: number;
  /** Pages before the atlas starts over. Default 4. */
  maxPages?: number;
}

export interface GlyphAtlasStats {
  entries: number;
  pages: number;
  hits: number;
  misses: number;
  /** Times the atlas filled up and started over. */
  resets: number;
}

// Numeric key for single code points: cp (21 bits) + style + width bits.
const KEY_BOLD = 2 ** 21;
const KEY_ITALIC = 2 ** 22;
const KEY_WIDE = 2 ** 23;

export class GlyphAtlas {
  readonly stats: GlyphAtlasStats = { entries: 0, pages: 0, hits: 0, misses: 0, resets: 0 };
  private readonly opts: Required<Omit<GlyphAtlasOptions, 'place' | 'host'>> & Pick<GlyphAtlasOptions, 'place' | 'host'>;
  private pages: HTMLCanvasElement[] = [];
  private ctx: CanvasRenderingContext2D | null = null;
  private shelfX = 0;
  private shelfY = 0;
  /** fg colour -> numeric key -> slot (single code point glyphs). */
  private byColor = new Map<string, Map<number, GlyphSlot>>();
  /** Grapheme clusters (ZWJ emoji, combining marks): string key. */
  private clusters = new Map<string, GlyphSlot>();

  constructor(options: GlyphAtlasOptions) {
    this.opts = { pageSize: 1024, maxPages: 4, ...options };
  }

  /** Slot for one code point drawn in `fg` (wide = two cells). */
  glyph(codepoint: number, flags: number, fg: string, wide: boolean): GlyphSlot {
    const key =
      codepoint +
      (flags & STYLE_BOLD ? KEY_BOLD : 0) +
      (flags & STYLE_ITALIC ? KEY_ITALIC : 0) +
      (wide ? KEY_WIDE : 0);
    let byKey = this.byColor.get(fg);
    if (!byKey) {
      byKey = new Map();
      this.byColor.set(fg, byKey);
    }
    const hit = byKey.get(key);
    if (hit) {
      this.stats.hits++;
      return hit;
    }
    const slot = this.rasterise(String.fromCodePoint(codepoint), flags, fg, wide);
    // rasterise() may have started the atlas over; re-fetch the map.
    let fresh = this.byColor.get(fg);
    if (!fresh) {
      fresh = new Map();
      this.byColor.set(fg, fresh);
    }
    fresh.set(key, slot);
    return slot;
  }

  /** Slot for a multi-code-point cluster. */
  cluster(text: string, flags: number, fg: string, wide: boolean): GlyphSlot {
    const key = `${fg}\u0000${flags & (STYLE_BOLD | STYLE_ITALIC)}\u0000${wide ? 2 : 1}\u0000${text}`;
    const hit = this.clusters.get(key);
    if (hit) {
      this.stats.hits++;
      return hit;
    }
    const slot = this.rasterise(text, flags, fg, wide);
    this.clusters.set(key, slot);
    return slot;
  }

  /** Forget every glyph (font, dpr or cell size changed; or on dispose). */
  clear(): void {
    this.byColor.clear();
    this.clusters.clear();
    for (const page of this.pages) {
      page.width = 0;
      page.height = 0;
      page.remove();
    }
    this.pages = [];
    this.ctx = null;
    this.shelfX = this.shelfY = 0;
    this.stats.entries = 0;
    this.stats.pages = 0;
  }

  private newPage(): void {
    const page = document.createElement('canvas');
    page.width = page.height = this.opts.pageSize;
    this.pages.push(page);
    if (this.opts.host) {
      page.style.display = 'none';
      this.opts.host.append(page);
    }
    this.ctx = page.getContext('2d')!;
    this.ctx.textBaseline = 'alphabetic';
    this.shelfX = this.shelfY = 0;
    this.stats.pages = this.pages.length;
  }

  private allocate(width: number): { page: HTMLCanvasElement; x: number; y: number } {
    const { pageSize, maxPages, cellHeight } = this.opts;
    if (!this.ctx) this.newPage();
    if (this.shelfX + width > pageSize) {
      this.shelfX = 0;
      this.shelfY += cellHeight;
    }
    if (this.shelfY + cellHeight > pageSize) {
      if (this.pages.length >= maxPages) {
        // Full: start over. Callers hold no slot across frames.
        this.clear();
        this.stats.resets++;
      }
      this.newPage();
    }
    const at = { page: this.pages[this.pages.length - 1], x: this.shelfX, y: this.shelfY };
    this.shelfX += width;
    return at;
  }

  private rasterise(text: string, flags: number, fg: string, wide: boolean): GlyphSlot {
    this.stats.misses++;
    const { cellWidth, cellHeight, baseline } = this.opts;
    const sw = cellWidth * (wide ? 2 : 1);
    const { page, x, y } = this.allocate(sw);
    const ctx = this.ctx!;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, sw, cellHeight);
    ctx.clip();
    ctx.clearRect(x, y, sw, cellHeight);
    ctx.fillStyle = fg;
    let at = this.opts.place?.(text, flags, wide);
    if (!at) {
      ctx.font = this.opts.font(flags);
      const ink = ctx.measureText(text).width;
      at = { font: ctx.font, dx: wide && ink < sw ? Math.floor((sw - ink) / 2) : 0, dy: 0, maxWidth: sw };
    }
    ctx.font = at.font;
    if (at.maxWidth === undefined) ctx.fillText(text, x + at.dx, y + baseline + at.dy);
    else ctx.fillText(text, x + at.dx, y + baseline + at.dy, at.maxWidth);
    ctx.restore();
    this.stats.entries++;
    return { page, sx: x, sy: y, sw, sh: cellHeight };
  }
}
