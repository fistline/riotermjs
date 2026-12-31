// Canvas2D renderer for the vanilla API. react-rioterm does not use this;
// it renders DOM from the same snapshots.

import {
  CELL_WORDS,
  STYLE_BOLD,
  STYLE_DIM,
  STYLE_HIDDEN,
  STYLE_INVERSE,
  STYLE_ITALIC,
  STYLE_ANY_UNDERLINE,
  STYLE_STRIKEOUT,
  WIDE_SPACER,
  WIDE_WIDE,
  CELL_HAS_CLUSTER,
  type RenderSource,
  type RowDecoration,
  type Snapshot,
} from './cells.js';
import { drawCellGlyph, isCellGlyph } from './cell-glyphs.js';
import { GlyphAtlas, type GlyphAtlasStats, type GlyphSlot } from './glyph-atlas.js';
import { fontOf, GlyphFitter, isWideCodepoint, measureCell, type GlyphFit } from './glyph-fit.js';
import type { PreeditPicture } from './input.js';
import type { Overlay, OverlaySource } from './overlay.js';
import { ColorResolver, defaultTheme, themeExtra, type Theme } from './theme.js';

export type CursorStyle = 'block' | 'bar' | 'underline';
/** Cursor while the view does not have focus. 'dim' = the focused shape at half strength. */
export type InactiveCursorStyle = CursorStyle | 'outline' | 'none' | 'dim';
/** CSS font-weight: 'normal' | 'bold' | 100..900. */
export type FontWeight = 'normal' | 'bold' | number;

export interface CanvasRendererOptions {
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  theme?: Theme;
  cursorStyle?: CursorStyle;
  /** Cursor while the view does not have focus. Default 'outline'. */
  cursorInactiveStyle?: InactiveCursorStyle;
  /** Blink the cursor locally (no terminal traffic), only while focused. Default false. */
  cursorBlink?: boolean;
  /** Weight of regular text. Default 'normal'. */
  fontWeight?: FontWeight;
  /** Weight of bold (SGR 1) text. Default 'bold'. */
  fontWeightBold?: FontWeight;
  /**
   * Extra CSS px between cells (may be negative). The cell is the measured
   * advance plus this, rounded to a whole device pixel; glyph runs snap to it.
   * Default 0.
   */
  letterSpacing?: number;
  /**
   * Paint on transparent canvases: a theme colour with alpha (rgba, #rrggbbaa)
   * lets what is behind the view show through. Off, the canvases are opaque
   * (cheaper to composite). Default false.
   */
  allowTransparency?: boolean;
  /**
   * How glyphs reach the canvas.
   *  - 'runs' (default): consecutive primary-font glyphs of one style are
   *    one fillText (advance snapped to the cell with letterSpacing; which
   *    code points qualify is measured once and cached), and so are wide
   *    glyphs of one size; clusters and fallback-font glyphs are one
   *    fillText each.
   *  - 'runs-atlas': runs, and the other glyphs copied from a per-font/dpr
   *    glyph atlas.
   *  - 'atlas': every glyph copied from the atlas.
   *  - 'off': one fillText per cell.
   * Measured (120x40 full redraw, interleaved A/B): 'runs' is fastest on
   * WebKit (Playwright WebKit DPR 2, WebKitGTK) and as fast as any on
   * Chromium; atlas copies (drawImage from a canvas) are the slowest WebKit
   * path, so the atlas is opt-in.
   */
  glyphCache?: 'runs' | 'runs-atlas' | 'atlas' | 'off';
  /**
   * Rows per canvas band (0 = one canvas). WebKit re-uploads a whole
   * canvas when any pixel of it changes; bands keep a one-row update to
   * one band. Default 10.
   */
  bandRows?: number;
  /** Called after each painted frame (rows repainted, time spent). */
  onPaint?: (info: PaintInfo) => void;
}

export interface PaintInfo {
  /** Rows repainted this frame (0..rows). */
  rows: number;
  /** Milliseconds spent issuing draw calls for the frame. */
  ms: number;
}

/**
 * Hovered link run. `endLine` (default `line`) lets a URL that wraps
 * across rows underline every row it covers; columns are inclusive.
 */
export interface HoverRange {
  line: number;
  startCol: number;
  endCol: number;
  endLine?: number;
}

const BLINK_MS = 530;

/** What setOptions() may change after construction. */
export type CanvasLiveOptions = Pick<
  CanvasRendererOptions,
  'cursorStyle' | 'cursorInactiveStyle' | 'cursorBlink' | 'fontWeight' | 'fontWeightBold' | 'letterSpacing' | 'allowTransparency'
>;

type ResolvedOptions = Required<Omit<CanvasRendererOptions, 'onPaint'>> & Pick<CanvasRendererOptions, 'onPaint'>;

interface Band {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** First grid row of the band. */
  row: number;
  rows: number;
}

/** One draw call of a row, in CSS px of the grid. */
interface Ink {
  text: string;
  /** Code point to draw as geometry (cell-glyphs.ts) instead of text; 0 = text. */
  shape: number;
  /** Copy from the atlas instead. Asked when it is drawn: a full atlas starts over and drops older slots. */
  slot?: () => GlyphSlot;
  /** Left edge of the text, or of the cell for a shape or slot. */
  x: number;
  /** Top of the row. */
  y: number;
  /** Distance of the baseline from the top of the row. */
  baseline: number;
  /** Cells it covers. */
  cells: number;
  font: string;
  gap: string;
  maxWidth: number | undefined;
  fg: string;
  alpha: number;
  /** Its ink leaves the row. */
  tall: boolean;
}

export class CanvasRenderer {
  /** Holds the band canvases; the mount point (see DOMRenderer.element). */
  readonly element: HTMLElement;
  cellWidth = 0;
  cellHeight = 0;
  private bands: Band[] = [];

  /** The first band's canvas (the only one when bandRows is 0). */
  get canvas(): HTMLCanvasElement {
    return this.bands[0].canvas;
  }

  /** Every band canvas, top to bottom. */
  get canvases(): HTMLCanvasElement[] {
    return this.bands.map((b) => b.canvas);
  }

  private term: RenderSource;
  private ctx: CanvasRenderingContext2D;
  private colors: ColorResolver;
  private extra: ReturnType<typeof themeExtra>;
  private opts: ResolvedOptions;
  private dpr: number;
  private baseline = 0;
  private atlas: GlyphAtlas | null = null;
  /** Repaint every row on the next frame (resize, dpr/font change, overlay). */
  private fullRepaint = true;
  private prevCursor: { line: number; col: number; shown: boolean; focused: boolean } | null = null;
  private prevSelRows: [number, number] | null = null;
  private prevSelKey = '';
  private hoverDirty = false;
  private prevHoverRows: [number, number] | null = null;
  private hadOverlay = false;
  private blinkOn = true;
  private blinkTimer: ReturnType<typeof setInterval> | undefined;
  /** Unknown focus counts as focused; mounts report blur/focus. */
  private focused = true;
  private paused = false;
  private dprQuery: MediaQueryList | undefined;
  private scaleListeners: Array<() => void> = [];
  private onDprChange = () => {
    this.remeasure();
    for (const fn of this.scaleListeners) fn();
  };
  private raf = 0;
  private sub: { dispose(): void };
  private hoverLink: HoverRange | null = null;

  /** Optional predictive-echo overlay (mosh-style); set by open(). */
  predictions: OverlaySource | null = null;

  constructor(term: RenderSource, options: CanvasRendererOptions = {}) {
    this.term = term;
    this.opts = {
      fontFamily:
        options.fontFamily ??
        'ui-monospace, "Cascadia Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
      fontSize: options.fontSize ?? 14,
      lineHeight: options.lineHeight ?? 1.3,
      theme: options.theme ?? defaultTheme,
      cursorStyle: options.cursorStyle ?? 'block',
      cursorInactiveStyle: options.cursorInactiveStyle ?? 'outline',
      cursorBlink: options.cursorBlink ?? false,
      fontWeight: options.fontWeight ?? 'normal',
      fontWeightBold: options.fontWeightBold ?? 'bold',
      letterSpacing: finiteOr(options.letterSpacing, 0),
      allowTransparency: options.allowTransparency ?? false,
      glyphCache: options.glyphCache ?? 'runs',
      bandRows: Math.max(0, Math.floor(options.bandRows ?? 10)),
      onPaint: options.onPaint,
    };
    this.colors = new ColorResolver(this.opts.theme);
    this.extra = themeExtra(this.opts.theme);
    this.dpr = globalThis.devicePixelRatio || 1;

    this.element = document.createElement('div');
    Object.assign(this.element.style, { position: 'relative', lineHeight: '0' });
    this.addBand();
    this.ctx = this.bands[0].ctx;

    this.measure();
    term.setCellSize(this.cellWidth, this.cellHeight);
    this.resizeCanvas();
    this.watchDpr();
    this.syncBlink();
    this.sub = term.onUpdate(() => this.schedule());
    this.schedule();
  }

  /** Font metrics, measured once per font/dpr (not per frame). */
  private measure(): void {
    const cell = measureCell(this.ctx, this.opts, this.dpr);
    this.cellWidth = cell.cellWidth;
    this.cellHeight = cell.cellHeight;
    this.baseline = cell.baseline;
    this.fitter = new GlyphFitter(cell, (flags, size) => this.font(flags, size), () => this.ctx);
    this.letterSpacing = this.measureLetterSpacing();
    this.spills = [];
    this.resetAtlas();
  }

  /** The atlas is valid for one font, dpr, cell size and theme; drop it when any changes. */
  private resetAtlas(): void {
    this.atlas?.clear();
    this.atlas = null;
    if (this.opts.glyphCache === 'off' || this.opts.glyphCache === 'runs') return;
    const dpr = this.dpr;
    this.atlas = new GlyphAtlas({
      cellWidth: Math.round(this.cellWidth * dpr),
      cellHeight: Math.round(this.cellHeight * dpr),
      baseline: Math.round(this.baseline * dpr),
      font: (flags) => this.font(flags, this.opts.fontSize * dpr),
      place: (text, flags, wide) => {
        const fit = this.fitter.fit(text, text.codePointAt(0)!, flags, wide, false);
        const maxWidth = fit.maxWidth === undefined ? undefined : fit.maxWidth * dpr;
        return { font: this.font(flags, fit.size * dpr), dx: fit.dx * dpr, dy: fit.dy * dpr, maxWidth };
      },
      host: this.element,
    });
  }

  private fitter!: GlyphFitter;
  /** CSS letter-spacing that snaps the primary advance to the cell; null = runs off. */
  private letterSpacing: string | null = null;

  private measureLetterSpacing(): string | null {
    if (this.opts.glyphCache !== 'runs' && this.opts.glyphCache !== 'runs-atlas') return null;
    const gap = this.cellWidth - this.fitter.advance;
    if (Math.abs(gap) < 0.001) return '0px';
    // Without canvas letterSpacing a run would drift off the grid.
    return 'letterSpacing' in this.ctx ? `${gap}px` : null;
  }

  /** Glyph cache counters (null when the atlas is off). */
  atlasStats(): GlyphAtlasStats | null {
    return this.atlas ? { ...this.atlas.stats } : null;
  }

  /** Moving to a monitor with another devicePixelRatio: re-measure and repaint. */
  private watchDpr(): void {
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.dprQuery = globalThis.matchMedia?.(`(resolution: ${this.dpr}dppx)`);
    this.dprQuery?.addEventListener('change', this.onDprChange);
  }

  private remeasure(): void {
    this.dpr = globalThis.devicePixelRatio || 1;
    this.measure();
    this.term.setCellSize(this.cellWidth, this.cellHeight);
    this.resizeCanvas();
    this.watchDpr();
    this.schedule();
  }

  /**
   * Called after the display scale changed (window moved to another monitor,
   * page zoom): the cell was measured again and may have another size, so
   * the mount fits the grid again.
   */
  onScaleChange(fn: () => void): { dispose(): void } {
    this.scaleListeners.push(fn);
    return { dispose: () => void (this.scaleListeners = this.scaleListeners.filter((f) => f !== fn)) };
  }

  /** Colours resolved by the host (semantic tokens -> CSS colours). Repaints everything. */
  setTheme(theme: Theme): void {
    this.opts.theme = theme;
    this.colors = new ColorResolver(theme);
    this.extra = themeExtra(theme);
    this.resetAtlas();
    this.fullRepaint = true;
    this.schedule();
  }

  get theme(): Theme {
    return this.opts.theme;
  }

  /** Change the font (or, with {}, measure it again: it loaded late). The caller re-fits the grid. */
  setFont(font: { fontFamily?: string; fontSize?: number; lineHeight?: number }): void {
    if (font.fontFamily !== undefined) this.opts.fontFamily = font.fontFamily;
    if (font.fontSize !== undefined) this.opts.fontSize = font.fontSize;
    if (font.lineHeight !== undefined) this.opts.lineHeight = font.lineHeight;
    this.remeasure();
  }

  /**
   * Change rendering options of a live view (a profile edited while the view
   * is open). Weight and spacing re-measure the cell (the caller re-fits, as
   * after setFont); transparency rebuilds the canvases (a 2D context's alpha
   * is fixed when it is created); cursor options repaint.
   */
  setOptions(next: CanvasLiveOptions): void {
    const o = this.opts;
    let metrics = false;
    let repaint = false;
    if (next.cursorStyle !== undefined && next.cursorStyle !== o.cursorStyle) {
      o.cursorStyle = next.cursorStyle;
      repaint = true;
    }
    if (next.cursorInactiveStyle !== undefined && next.cursorInactiveStyle !== o.cursorInactiveStyle) {
      o.cursorInactiveStyle = next.cursorInactiveStyle;
      repaint = true;
    }
    if (next.cursorBlink !== undefined && next.cursorBlink !== o.cursorBlink) {
      o.cursorBlink = next.cursorBlink;
      this.syncBlink();
      repaint = true;
    }
    if (next.fontWeight !== undefined && next.fontWeight !== o.fontWeight) {
      o.fontWeight = next.fontWeight;
      metrics = true;
    }
    if (next.fontWeightBold !== undefined && next.fontWeightBold !== o.fontWeightBold) {
      o.fontWeightBold = next.fontWeightBold;
      metrics = true;
    }
    if (next.letterSpacing !== undefined && finiteOr(next.letterSpacing, 0) !== o.letterSpacing) {
      o.letterSpacing = finiteOr(next.letterSpacing, 0);
      metrics = true;
    }
    if (next.allowTransparency !== undefined && next.allowTransparency !== o.allowTransparency) {
      o.allowTransparency = next.allowTransparency;
      for (const band of this.bands.splice(0)) band.canvas.remove();
      this.addBand();
      this.ctx = this.bands[0].ctx;
      this.resizeCanvas();
      metrics = true;
    }
    if (metrics) {
      this.remeasure();
      return;
    }
    if (repaint) {
      this.fullRepaint = true;
      this.schedule();
    }
  }

  /** Current value of a live option. */
  option<K extends keyof CanvasLiveOptions>(key: K): Required<CanvasLiveOptions>[K] {
    return this.opts[key] as Required<CanvasLiveOptions>[K];
  }

  /** Focus decides the cursor style (active vs inactive) and blinking. */
  setFocused(focused: boolean): void {
    if (focused === this.focused) return;
    this.focused = focused;
    this.blinkOn = true;
    this.syncBlink();
    this.schedule();
  }

  /** The source's blink state (wire v2 cursor bit 4); undefined = the source has none → the option. */
  private sourceBlink: boolean | undefined;
  /** Blink when the source says so (the VT resolved DECSCUSR over the user default), else per the option. */
  private get blinks(): boolean {
    return this.sourceBlink ?? this.opts.cursorBlink;
  }

  private syncBlink(): void {
    const want = this.blinks && this.focused && !this.paused;
    if (want && !this.blinkTimer) {
      this.blinkTimer = setInterval(() => {
        this.blinkOn = !this.blinkOn;
        this.schedule();
      }, BLINK_MS);
    } else if (!want && this.blinkTimer) {
      clearInterval(this.blinkTimer);
      this.blinkTimer = undefined;
      this.blinkOn = true;
    }
  }

  /** Stop painting (hidden tab, minimised window). No rAF, no blink timer. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.syncBlink();
  }

  /** Paint again; the first frame repaints every row. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.fullRepaint = true;
    this.syncBlink();
    this.schedule();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** Cursor cell in CSS px relative to the canvas (IME preedit/candidate placement). */
  cursorRect(): { x: number; y: number; width: number; height: number } {
    const snap = this.lastSnap;
    const line = snap?.cursorLine ?? 0;
    const col = snap?.cursorCol ?? 0;
    return { x: col * this.cellWidth, y: line * this.cellHeight, width: this.cellWidth, height: this.cellHeight };
  }

  private lastSnap: Snapshot | undefined;
  private cursorListeners: Array<() => void> = [];
  /** Cursor cell and cell size last handed to cursor listeners. */
  private notifiedCursor = { line: -1, col: -1, w: 0, h: 0 };

  /**
   * Called after a painted frame in which the cursor cell (or the cell size:
   * font, dpr) changed, so a mount can keep its input element on the cursor
   * (IME placement). Not called for frames where it stayed put.
   */
  onCursorMove(fn: () => void): { dispose(): void } {
    this.cursorListeners.push(fn);
    return { dispose: () => void (this.cursorListeners = this.cursorListeners.filter((f) => f !== fn)) };
  }

  private notifyCursor(line: number, col: number): void {
    const n = this.notifiedCursor;
    if (n.line === line && n.col === col && n.w === this.cellWidth && n.h === this.cellHeight) return;
    this.notifiedCursor = { line, col, w: this.cellWidth, h: this.cellHeight };
    for (const fn of this.cursorListeners) fn();
  }

  /** CSS font shorthand of the regular face (IME preedit overlay). */
  get fontCss(): string {
    return this.font();
  }

  /** All layout runs in CSS px; the context transform carries the dpr. */
  private font(flags = 0, size = this.opts.fontSize): string {
    return fontOf(this.opts, flags, size);
  }

  private addBand(): Band {
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    const band: Band = { canvas, ctx: canvas.getContext('2d', { alpha: this.opts.allowTransparency })!, row: 0, rows: 0 };
    this.bands.push(band);
    this.element.appendChild(canvas);
    return band;
  }

  /**
   * Size the bands for the grid. Each band's transform is shifted up by
   * its first row, so drawing code uses grid coordinates in any band.
   */
  private resizeCanvas(): void {
    const { cols, rows } = this.term.options;
    const per = this.opts.bandRows > 0 ? this.opts.bandRows : rows;
    const count = Math.max(1, Math.ceil(rows / per));
    while (this.bands.length < count) this.addBand();
    while (this.bands.length > count) this.bands.pop()!.canvas.remove();
    this.bands.forEach((band, i) => {
      band.row = i * per;
      band.rows = Math.min(per, rows - band.row);
      band.canvas.width = Math.round(cols * this.cellWidth * this.dpr);
      band.canvas.height = Math.round(band.rows * this.cellHeight * this.dpr);
      band.canvas.style.width = `${cols * this.cellWidth}px`;
      band.canvas.style.height = `${band.rows * this.cellHeight}px`;
      // Setting width/height resets the context state.
      band.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, -band.row * this.cellHeight * this.dpr);
      // Atlas slots are copied 1:1. Without an atlas it stays on: WebKit draws emoji as images, rough when scaled without it.
      band.ctx.imageSmoothingEnabled = !this.usesAtlas;
      band.ctx.textBaseline = 'alphabetic';
    });
    this.element.style.width = `${cols * this.cellWidth}px`;
    this.element.style.height = `${rows * this.cellHeight}px`;
    this.ctx = this.bands[0].ctx;
    this.fullRepaint = true;
  }

  private get usesAtlas(): boolean {
    return this.opts.glyphCache === 'atlas' || this.opts.glyphCache === 'runs-atlas';
  }

  private bandOf(row: number): Band {
    const per = this.opts.bandRows > 0 ? this.opts.bandRows : Number.MAX_SAFE_INTEGER;
    return this.bands[Math.min(this.bands.length - 1, Math.floor(row / per))];
  }

  /** Resize the grid to fill `width` x `height` CSS pixels. */
  fit(width: number, height: number): void {
    // A hidden or collapsed container (display: none, zero-sized tab)
    // must not fold the grid down and churn a reflow; wait for space.
    if (width < this.cellWidth || height < this.cellHeight) return;
    // The epsilon: 880 / 8.8 is 99.99999999999999.
    const cols = Math.max(2, Math.floor(width / this.cellWidth + 1e-6));
    const rows = Math.max(2, Math.floor(height / this.cellHeight + 1e-6));
    const { cols: hadCols, rows: hadRows } = this.term.options;
    this.term.resize(cols, rows);
    if (cols !== hadCols || rows !== hadRows) this.resizeCanvas();
  }

  schedule(): void {
    if (this.raf || this.paused) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  /** Repaint every row on the next frame (decorations changed outside the source). */
  invalidate(): void {
    this.fullRepaint = true;
    this.schedule();
  }

  /** Underline the hovered link run (null clears it). */
  setHoverLink(link: HoverRange | null): void {
    const a = this.hoverLink;
    const same =
      link === a ||
      (link !== null &&
        a !== null &&
        link.line === a.line &&
        link.startCol === a.startCol &&
        link.endCol === a.endCol &&
        (link.endLine ?? link.line) === (a.endLine ?? a.line));
    if (same) return;
    this.hoverLink = link;
    this.hoverDirty = true;
    this.schedule();
  }

  /**
   * Cell under a client point. The canvas may be CSS-scaled (observer
   * views fit a shared grid into a smaller box), so the scale comes from
   * the rendered box against the unscaled grid size.
   */
  cellAt(clientX: number, clientY: number): { col: number; row: number; sideRight: boolean } {
    const rect = this.element.getBoundingClientRect();
    const { cols, rows } = this.term.options;
    const sx = rect.width > 0 ? rect.width / (cols * this.cellWidth) : 1;
    const sy = rect.height > 0 ? rect.height / (rows * this.cellHeight) : 1;
    const x = (clientX - rect.left) / sx;
    const y = (clientY - rect.top) / sy;
    const col = Math.min(Math.max(0, Math.floor(x / this.cellWidth)), cols - 1);
    const row = Math.min(Math.max(0, Math.floor(y / this.cellHeight)), rows - 1);
    const sideRight = x - col * this.cellWidth > this.cellWidth / 2;
    return { col, row, sideRight };
  }

  render(): void {
    const t0 = performance.now();
    const snap = this.term.snapshot();
    this.lastSnap = snap;
    if (snap.cursorBlinking !== this.sourceBlink) {
      this.sourceBlink = snap.cursorBlinking;
      this.syncBlink();
    }
    const last = this.bands[this.bands.length - 1];
    if (
      this.canvas.width !== Math.round(snap.cols * this.cellWidth * this.dpr) ||
      last.row + last.rows !== snap.rows
    ) {
      this.resizeCanvas();
    }
    const cw = this.cellWidth;
    const ch = this.cellHeight;

    // Predictive echo owns the cursor while it has unconfirmed guesses: the
    // authoritative cursor still sits behind them (the server has not echoed
    // yet), so painting the frontier instead avoids a block over predicted text.
    // A fault in prediction must never break the frame, so it can't take the
    // terminal down with it; fall back to the plain cursor.
    let overlay: Overlay | undefined;
    try {
      overlay = this.predictions?.overlay(snap);
    } catch (err) {
      console.error('rioterm: prediction overlay failed', err);
      overlay = undefined;
    }
    const hasOverlay = !!overlay && (overlay.cells.length > 0 || !!overlay.cursor);
    // Overlay cells are not tracked per row; repaint fully while one shows
    // and once more when it goes away.
    const full = this.fullRepaint || hasOverlay || this.hadOverlay;
    this.hadOverlay = hasOverlay;

    const inView = snap.cursorInView ?? snap.displayOffset === 0;
    const shown =
      snap.cursorVisible && inView && (!this.blinks || !this.focused || this.blinkOn);
    const prev = this.prevCursor;
    const cursorMoved =
      !prev ||
      prev.line !== snap.cursorLine ||
      prev.col !== snap.cursorCol ||
      prev.shown !== shown ||
      prev.focused !== this.focused;
    const sel: [number, number] | null = snap.selection
      ? [snap.selection.startLine, snap.selection.endLine]
      : null;
    const selKey = snap.selection ? JSON.stringify(snap.selection) : '';
    const selChanged = selKey !== this.prevSelKey;
    const h = this.hoverLink;
    const hoverRows: [number, number] | null = h ? [h.line, h.endLine ?? h.line] : null;
    const hoverDirty = this.hoverDirty;
    const touched = (rows: [number, number] | null, row: number) =>
      rows !== null && row >= rows[0] && row <= rows[1];

    // Row -> its draw calls; undefined = the row stays as it is.
    const paint: Array<Ink[] | undefined> = [];
    for (let row = 0; row < snap.rows; row++) {
      if (
        full ||
        snap.dirtyRows[row] ||
        (cursorMoved && (row === snap.cursorLine || row === prev?.line)) ||
        (selChanged && (touched(sel, row) || touched(this.prevSelRows, row))) ||
        (hoverDirty && (touched(hoverRows, row) || touched(this.prevHoverRows, row)))
      ) {
        paint[row] = this.layoutRow(snap, row);
      }
    }
    if (!full) {
      // Ink a changed row had, or will have, outside itself: its neighbours are painted with it.
      const inky = paint.map((ink, row) => !!ink && (!!this.spills[row]?.length || ink.some((i) => i.tall)));
      inky.forEach((on, row) => {
        if (!on) return;
        if (row > 0) paint[row - 1] ??= this.layoutRow(snap, row - 1);
        if (row + 1 < snap.rows) paint[row + 1] ??= this.layoutRow(snap, row + 1);
      });
    }
    this.spills.length = snap.rows;
    let painted = 0;
    paint.forEach((ink, row) => {
      if (!ink) return;
      painted++;
      this.spills[row] = ink.filter((i) => i.tall);
    });
    const cursorRow = shown && !hasOverlay ? snap.cursorLine : -1;
    for (const band of this.bands) this.paintBand(snap, band, paint, cw, ch);
    this.carryInk(paint, snap.cols * cw, ch);
    // Last, over any ink: underlines and the cursor.
    paint.forEach((_, row) => {
      this.ctx = this.bandOf(row).ctx;
      this.paintLines(snap, row, cw, ch, row === cursorRow);
    });
    this.fullRepaint = false;
    this.prevCursor = { line: snap.cursorLine, col: snap.cursorCol, shown, focused: this.focused };
    this.prevSelRows = sel;
    this.prevSelKey = selKey;
    this.hoverDirty = false;
    this.prevHoverRows = hoverRows;
    // Moving the cursor restarts the blink in the visible phase.
    if (cursorMoved && this.blinks && prev && (prev.line !== snap.cursorLine || prev.col !== snap.cursorCol)) {
      this.blinkOn = true;
    }

    if (hasOverlay) this.renderPredictions(overlay!, cw, ch);
    this.opts.onPaint?.({ rows: painted, ms: performance.now() - t0 });
    this.notifyCursor(snap.cursorLine, snap.cursorCol);
  }

  private renderPredictions(overlay: Overlay, cw: number, ch: number): void {
    const dim = this.predictions?.markStyle !== 'underline';
    for (const cell of overlay.cells) {
      const ctx = (this.ctx = this.bandOf(cell.row).ctx);
      const x = cell.col * cw;
      const y = cell.row * ch;
      if (cell.erase) {
        // Predicted deletion: mask the real glyph with the theme background.
        ctx.fillStyle = this.opts.theme.background;
        ctx.fillRect(x, y, cw, ch);
        continue;
      }
      const fg = this.opts.theme.foreground;
      this.drawInk(ctx, [this.glyphInk('', cell.codepoint, 0, false, false, cell.col, y, fg, cell.flagged && dim ? 0.6 : 1)]);
      if (cell.flagged && !dim) {
        ctx.fillStyle = fg;
        ctx.fillRect(x, y + ch - 2 * this.line, cw, this.line);
      }
    }
    if (overlay.cursor) {
      const ctx = (this.ctx = this.bandOf(overlay.cursor.row).ctx);
      ctx.fillStyle = this.opts.theme.cursor;
      ctx.fillRect(overlay.cursor.col * cw, overlay.cursor.row * ch, 2 * this.line, ch);
    }
  }

  /** Selected column span of a row, or null. */
  private selectionSpan(snap: Snapshot, row: number): [number, number] | null {
    const sel = snap.selection;
    if (!sel || row < sel.startLine || row > sel.endLine) return null;
    if (sel.isBlock) return [sel.startCol, sel.endCol];
    return [row === sel.startLine ? sel.startCol : 0, row === sel.endLine ? sel.endCol : snap.cols - 1];
  }

  private decoAt(decos: RowDecoration[] | undefined, col: number): RowDecoration | undefined {
    if (!decos) return undefined;
    for (const d of decos) if (col >= d.start && col <= d.end) return d;
    return undefined;
  }

  /** Thickness of a thin line: one CSS px on whole device pixels. */
  private get line(): number {
    return Math.max(1, Math.round(this.dpr)) / this.dpr;
  }

  /**
   * Per row, the text whose ink leaves it (stacked accents, Thai vowels,
   * descenders at a tight line height), as last painted. A neighbour that
   * repaints alone puts it back.
   */
  private spills: Ink[][] = [];

  /**
   * Paint the rows of one canvas that need it. Adjacent rows are painted
   * together in passes (backgrounds, then glyphs), so ink may reach into
   * the next row; rows that are not painted are clipped out. The order is
   * the same whether a row is painted alone or with all others: a partial
   * repaint leaves the pixels of a full one.
   */
  private paintBand(snap: Snapshot, band: Band, paint: Array<Ink[] | undefined>, cw: number, ch: number): void {
    const ctx = (this.ctx = band.ctx);
    const end = band.row + band.rows;
    for (let from = band.row; from < end; from++) {
      if (!paint[from]) continue;
      let to = from;
      while (to + 1 < end && paint[to + 1]) to++;
      const above = from > band.row ? this.spills[from - 1] : undefined;
      const below = to + 1 < end ? this.spills[to + 1] : undefined;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, from * ch, snap.cols * cw, (to - from + 1) * ch);
      // WebKit skips a fillText whose line box (font metrics, not ink) misses the bounds of the clip. For the ink of
      // the rows around, the clip reaches into them left of the canvas, where nothing shows.
      if (above?.length) ctx.rect(-2, (from - 1) * ch, 1, ch);
      if (below?.length) ctx.rect(-2, (to + 1) * ch, 1, ch);
      ctx.clip();
      for (let row = from; row <= to; row++) this.paintBackground(snap, row, cw, ch);
      if (above) this.drawInk(ctx, above);
      for (let row = from; row <= to; row++) this.drawInk(ctx, paint[row]!);
      if (below) this.drawInk(ctx, below);
      ctx.restore();
      from = to;
    }
  }

  /** Hidden canvas for {@link carryInk}. */
  private scratch: HTMLCanvasElement | undefined;

  /**
   * Ink that crosses from one band to the next. Text outside a canvas is
   * not drawn at all (see paintBand), so both rows of a border are drawn on
   * a scratch canvas and the needed half is copied. All are drawn before
   * the first copy: a copy of a changed canvas is what costs.
   */
  private carryInk(paint: Array<Ink[] | undefined>, width: number, ch: number): void {
    const jobs = this.bands
      .slice(1)
      .flatMap(({ row }) => [{ from: row, to: row - 1 }, { from: row - 1, to: row }])
      .filter(({ from, to }) => paint[to] && this.spills[from]?.length);
    if (!jobs.length) return;
    const dpr = this.dpr;
    const w = Math.round(width * dpr);
    const h = Math.round(ch * dpr);
    if (!this.scratch) {
      this.scratch = document.createElement('canvas');
      this.scratch.style.display = 'none';
      this.element.append(this.scratch); // in the document: see GlyphFitter
    }
    const canvas = this.scratch;
    if (canvas.width !== w || canvas.height < 2 * h * jobs.length) {
      canvas.width = w;
      canvas.height = 2 * h * jobs.length;
    }
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, w, canvas.height);
    jobs.forEach(({ from, to }, i) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 2 * i * h, w, 2 * h);
      ctx.clip();
      ctx.setTransform(dpr, 0, 0, dpr, 0, (2 * i - Math.min(from, to)) * h);
      this.drawInk(ctx, this.spills[from]);
      ctx.restore();
    });
    jobs.forEach(({ from, to }, i) => {
      const y = (2 * i + (to > from ? 1 : 0)) * h;
      this.bandOf(to).ctx.drawImage(canvas, 0, y, w, h, 0, to * ch, w / dpr, h / dpr);
    });
  }

  private paintBackground(snap: Snapshot, row: number, cw: number, ch: number): void {
    const ctx = this.ctx;
    const y = row * ch;
    const base = row * snap.cols * CELL_WORDS;
    const theme = this.opts.theme;
    const span = this.selectionSpan(snap, row);
    const decos = this.term.decorations?.(row);

    // A translucent background would pile up over the previous paint.
    if (this.opts.allowTransparency) ctx.clearRect(0, y, snap.cols * cw, ch);

    // Background pass, merging equal-color runs.
    let runStart = 0;
    let runColor = '';
    const flushBg = (end: number) => {
      if (runColor) {
        ctx.fillStyle = runColor;
        ctx.fillRect(runStart * cw, y, (end - runStart) * cw, ch);
      }
    };
    for (let col = 0; col < snap.cols; col++) {
      const flags = snap.cells[base + col * CELL_WORDS + 3];
      const inverse = (flags & STYLE_INVERSE) !== 0;
      let bg = this.colors.resolve(snap.cells[base + col * CELL_WORDS + (inverse ? 1 : 2)], inverse);
      const deco = decos && this.decoAt(decos, col);
      if (deco) bg = deco.active ? this.extra.searchActiveBackground : this.extra.searchMatchBackground;
      if (span && col >= span[0] && col <= span[1]) bg = theme.selectionBackground;
      if (bg !== runColor) {
        flushBg(col);
        runStart = col;
        runColor = bg;
      }
    }
    flushBg(snap.cols);
  }

  /** Underline and strike in the cell's foreground, the hovered link, and the cursor. */
  private paintLines(snap: Snapshot, row: number, cw: number, ch: number, cursor: boolean): void {
    const ctx = this.ctx;
    const y = row * ch;
    const base = row * snap.cols * CELL_WORDS;
    const line = this.line;
    for (let col = 0; col < snap.cols; col++) {
      const idx = base + col * CELL_WORDS;
      const flags = snap.cells[idx + 3];
      if (!(flags & (STYLE_ANY_UNDERLINE | STYLE_STRIKEOUT)) || flags & STYLE_HIDDEN) continue;
      const wide = (snap.cells[idx] >>> 21) & 0b11;
      if (wide === WIDE_SPACER) continue;
      ctx.fillStyle = this.colors.text(snap.cells[idx + 1], snap.cells[idx + 2], (flags & STYLE_INVERSE) !== 0);
      const w = cw * (wide === WIDE_WIDE ? 2 : 1);
      if (flags & STYLE_ANY_UNDERLINE) ctx.fillRect(col * cw, y + ch - 2 * line, w, line);
      if (flags & STYLE_STRIKEOUT) ctx.fillRect(col * cw, y + Math.round((ch / 2) * this.dpr) / this.dpr, w, line);
    }
    const hover = this.hoverSpan(row, snap.cols);
    if (hover) {
      ctx.fillStyle = this.opts.theme.foreground;
      ctx.fillRect(hover[0] * cw, y + ch - 2 * line, (hover[1] - hover[0] + 1) * cw, line);
    }
    if (cursor) this.renderCursor(snap, cw, ch);
  }

  /** One character of a cell, with the size and place its fit gives it. */
  private glyphInk(
    cluster: string, cp: number, flags: number, wide: boolean, nextBlank: boolean,
    col: number, y: number, fg: string, alpha: number,
  ): Ink & { fit?: GlyphFit } {
    const x = col * this.cellWidth;
    const ink = { text: '', shape: 0, x, y, baseline: this.baseline, cells: wide ? 2 : 1, font: '', gap: '0px', maxWidth: undefined, fg, alpha, tall: false };
    if (!cluster && isCellGlyph(cp)) return { ...ink, shape: cp };
    const atlas = this.atlas;
    if (atlas) {
      return { ...ink, slot: () => (cluster ? atlas.cluster(cluster, flags, fg, wide) : atlas.glyph(cp, flags, fg, wide)) };
    }
    const text = cluster || String.fromCodePoint(cp);
    const fit = this.fitter.fit(text, cp, flags, wide, nextBlank);
    return {
      ...ink, text, x: x + fit.dx, baseline: this.baseline + fit.dy, font: this.font(flags, fit.size),
      gap: `${fit.gap}px`, maxWidth: fit.maxWidth, tall: fit.tall, fit,
    };
  }

  /**
   * Draw calls of one row. Runs: consecutive primary-font cells with the
   * same colour, face and alpha become one fillText (spaces ride along),
   * and so do consecutive wide glyphs of one fit. The rest go one by one,
   * from the atlas when it is on. Text at the primary size comes first:
   * switching fonts back and forth costs more than the glyphs.
   */
  private layoutRow(
    snap: Snapshot,
    row: number,
    clusterText: (row: number, col: number) => string | undefined = (r, c) => this.term.clusterText(r, c),
    span = this.selectionSpan(snap, row),
    decos = this.term.decorations?.(row),
  ): Ink[] {
    const primary: Ink[] = [];
    const others: Ink[] = [];
    const cw = this.cellWidth;
    const y = row * this.cellHeight;
    const base = row * snap.cols * CELL_WORDS;
    const runs = this.letterSpacing !== null;
    // Open run of primary glyphs.
    let run: Ink | undefined;
    let runFace = -1;
    let runEnd = 0; // length up to its last non-space glyph
    const flush = () => {
      if (run) run.text = run.text.slice(0, runEnd);
      run = undefined;
    };
    // Open run of wide glyphs: its draw call and run, last glyph, face and the column it reaches.
    let wideInk: Ink | undefined;
    let wideRun = 0;
    let wideLast = '';
    let wideFace = -1;
    let wideEnd = -1;
    for (let col = 0; col < snap.cols; col++) {
      const idx = base + col * CELL_WORDS;
      const word = snap.cells[idx];
      const wide = (word >>> 21) & 0b11;
      if (wide === WIDE_SPACER) {
        flush();
        continue;
      }
      const codepoint = word & 0x1fffff;
      const flags = snap.cells[idx + 3];
      if (codepoint === 0 || codepoint === 32 || flags & STYLE_HIDDEN) {
        // A blank keeps an open run going (it draws nothing either way).
        if (run) run.text += ' ';
        continue;
      }
      const inverse = (flags & STYLE_INVERSE) !== 0;
      // A shape is part of the picture its neighbours' backgrounds make, not something to read.
      let fg = isCellGlyph(codepoint)
        ? this.colors.resolve(snap.cells[idx + (inverse ? 2 : 1)], !inverse)
        : this.colors.text(snap.cells[idx + 1], snap.cells[idx + 2], inverse);
      const deco = decos && this.decoAt(decos, col);
      if (deco?.active) fg = this.extra.searchActiveForeground;
      if (span && col >= span[0] && col <= span[1]) fg = this.opts.theme.selectionForeground;
      const isWide = wide === WIDE_WIDE;
      const alpha = flags & STYLE_DIM ? 0.6 : 1;
      const face = flags & (STYLE_BOLD | STYLE_ITALIC);
      const clusterCell = (word & CELL_HAS_CLUSTER) !== 0;
      if (runs && !isWide && !clusterCell && !isCellGlyph(codepoint) && this.fitter.isPrimary(codepoint, flags)) {
        if (run && (fg !== run.fg || face !== runFace || alpha !== run.alpha)) flush();
        if (!run) {
          run = {
            text: '', shape: 0, x: col * cw, y, baseline: this.baseline, cells: 0, font: this.font(flags),
            gap: this.letterSpacing!, maxWidth: undefined, fg, alpha, tall: false,
          };
          runFace = face;
          primary.push(run);
        }
        run.text += String.fromCodePoint(codepoint);
        runEnd = run.text.length;
        if (!run.tall && this.fitter.isTall(codepoint, flags)) run.tall = true;
        continue;
      }
      flush();
      // A cluster cell's word holds only the base codepoint; draw the
      // full text (ZWJ emoji, decomposed accents) in its place.
      const cluster = (clusterCell && clusterText(row, col)) || '';
      const next = !isWide && col + 1 < snap.cols ? snap.cells[idx + CELL_WORDS] & 0x1fffff : -1;
      const ink = this.glyphInk(cluster, codepoint, flags, isWide, next === 0 || next === 32, col, y, fg, alpha);
      const { fit, text } = ink;
      if (
        runs && fit?.run && wideInk && fit.run === wideRun && face === wideFace && wideEnd === col &&
        fg === wideInk.fg && alpha === wideInk.alpha && this.fitter.joins(wideLast, text, flags, fit)
      ) {
        wideInk.text += text;
      } else {
        others.push((wideInk = ink));
        wideRun = fit?.run ?? 0;
        wideFace = face;
      }
      wideLast = text;
      wideEnd = col + 2;
    }
    flush();
    return primary.concat(others);
  }

  private drawInk(ctx: CanvasRenderingContext2D, inks: Ink[]): void {
    if (!inks.length) return;
    const dpr = this.dpr;
    const spacing = this.letterSpacing !== null;
    // Setting a context property costs even when it does not change.
    let font = '';
    let gap = '';
    let fg = '';
    let alpha = -1;
    for (const ink of inks) {
      if (ink.alpha !== alpha) ctx.globalAlpha = alpha = ink.alpha;
      if (ink.slot) {
        // Slots are device pixels: the copy is 1:1.
        const { page, sx, sy, sw, sh } = ink.slot();
        ctx.drawImage(page, sx, sy, sw, sh, ink.x, ink.y, sw / dpr, sh / dpr);
        continue;
      }
      if (ink.fg !== fg) ctx.fillStyle = fg = ink.fg;
      if (ink.shape) {
        const px = (v: number) => Math.round(v * dpr);
        drawCellGlyph(ctx, ink.shape, px(ink.x), px(ink.y), px(ink.cells * this.cellWidth), px(this.cellHeight), dpr);
        continue;
      }
      if (spacing && ink.gap !== gap) ctx.letterSpacing = gap = ink.gap;
      if (ink.font !== font) ctx.font = font = ink.font;
      const y = ink.y + ink.baseline;
      if (ink.maxWidth === undefined) ctx.fillText(ink.text, ink.x, y);
      else ctx.fillText(ink.text, ink.x, y, ink.maxWidth);
    }
    if (gap !== '' && gap !== '0px') ctx.letterSpacing = '0px';
    if (alpha !== 1) ctx.globalAlpha = 1;
  }

  /** A composition written at a cell (px), as {@link PreeditOverlay} takes it. It goes on in the rows below, and moves up from the last one. */
  paintPreedit(text: string, foreground: string, background: string, at: { x: number; y: number }): PreeditPicture | undefined {
    const { cols, rows } = this.term.options;
    const col = Math.round(at.x / this.cellWidth);
    const picture = this.paintText(text, foreground, background, col, cols);
    if (!picture) return undefined;
    const more = Math.round(parseFloat(picture.style.height) / this.cellHeight) - 1;
    const row = Math.round(at.y / this.cellHeight);
    const up = Math.max(0, Math.min(row, row + more - rows + 1));
    return { picture, left: more ? -col * this.cellWidth : 0, top: -up * this.cellHeight, end: (more - up) * this.cellHeight };
  }

  /**
   * Text that is not in the grid (an IME composition), drawn as the grid
   * would draw it: undefined when it has nothing to draw. What does not fit
   * into a grid of `limit` columns from `start` on goes on in more rows; the
   * picture is of whole rows then.
   */
  paintText(text: string, foreground: string, background: string, start = 0, limit = Infinity): HTMLCanvasElement | undefined {
    const clusters = Array.from(new Intl.Segmenter().segment(text), ({ segment }) => ({
      text: segment,
      wide: isWideCodepoint(segment.codePointAt(0)!) || /^\p{Emoji_Presentation}/u.test(segment),
    }));
    let cols = clusters.reduce((n, c) => n + (c.wide ? 2 : 1), 0);
    if (!cols) return undefined;
    /** Each row's first and last column. */
    const spans = [[0, 0]];
    const places = clusters.map(({ wide }) => {
      const width = wide ? 2 : 1;
      let span = spans[spans.length - 1];
      if (start + cols > limit && (spans.length === 1 ? start : 0) + span[1] + width > limit) spans.push((span = [0, 0]));
      span[1] += width;
      return { col: span[1] - width, row: spans.length - 1 };
    });
    const folded = spans.length > 1;
    if (folded) {
      cols = limit;
      spans[0] = [start, start + spans[0][1]];
      for (const p of places) if (p.row === 0) p.col += start;
    }
    const canvas = document.createElement('canvas');
    canvas.style.display = 'none';
    this.element.append(canvas); // in the document while it is drawn: see GlyphFitter
    const { dpr, cellWidth: cw, cellHeight: ch } = this;
    canvas.width = Math.round(cols * cw * dpr);
    canvas.height = Math.round(spans.length * ch * dpr);
    Object.assign(canvas.style, { width: `${cols * cw}px`, height: `${spans.length * ch}px` });
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = background;
    spans.forEach(([from, to], row) => ctx.fillRect(from * cw, row * ch, (to - from) * cw, ch));
    clusters.forEach(({ text: t, wide }, i) => {
      const cp = t.codePointAt(0)!;
      const { col, row } = places[i];
      if (cp > 32) this.drawInk(ctx, [this.glyphInk(t.length > (cp > 0xffff ? 2 : 1) ? t : '', cp, 0, wide, false, col, row * ch, foreground, 1)]);
    });
    ctx.fillStyle = foreground;
    spans.forEach(([from, to], row) => ctx.fillRect(from * cw, (row + 1) * ch - 2 * this.line, (to - from) * cw, this.line));
    canvas.remove();
    canvas.style.display = '';
    return canvas;
  }

  private hoverSpan(row: number, cols: number): [number, number] | null {
    const h = this.hoverLink;
    if (!h) return null;
    const endLine = h.endLine ?? h.line;
    if (row < h.line || row > endLine) return null;
    return [row === h.line ? h.startCol : 0, row === endLine ? h.endCol : cols - 1];
  }

  private renderCursor(snap: Snapshot, cw: number, ch: number): void {
    const ctx = this.ctx;
    const x = snap.cursorCol * cw;
    const y = snap.cursorLine * ch;
    const idx = (snap.cursorLine * snap.cols + snap.cursorCol) * CELL_WORDS;
    const word = snap.cells[idx];
    // A block or underline over a wide glyph covers both of its cells.
    const isWide = ((word >>> 21) & 0b11) === WIDE_WIDE;
    const cursorW = isWide ? cw * 2 : cw;
    const active = snap.cursorShape ?? this.opts.cursorStyle;
    let style = this.focused ? active : this.opts.cursorInactiveStyle;
    if (style === 'dim') {
      style = active;
      ctx.globalAlpha = 0.5;
    }
    ctx.fillStyle = this.opts.theme.cursor;
    try {
      this.paintCursor(style, snap, ctx, x, y, cw, ch, cursorW, word, idx, isWide);
    } finally {
      ctx.globalAlpha = 1;
    }
  }

  private paintCursor(
    style: InactiveCursorStyle,
    snap: Snapshot,
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    cw: number,
    ch: number,
    cursorW: number,
    word: number,
    idx: number,
    isWide: boolean,
  ): void {
    const line = this.line;
    switch (style) {
      case 'none':
        return;
      case 'outline':
        ctx.strokeStyle = this.opts.theme.cursor;
        ctx.lineWidth = line;
        ctx.strokeRect(x + line / 2, y + line / 2, cursorW - line, ch - line);
        return;
      case 'bar':
        ctx.fillRect(x, y, 2 * line, ch);
        return;
      case 'underline':
        ctx.fillRect(x, y + ch - 2 * line, cursorW, 2 * line);
        return;
      default: {
        ctx.fillRect(x, y, cursorW, ch);
        // Repaint the glyph under the block in the accent colour.
        const codepoint = word & 0x1fffff;
        if (codepoint <= 32 || ((word >>> 21) & 0b11) === WIDE_SPACER) return;
        const flags = snap.cells[idx + 3];
        if (flags & STYLE_HIDDEN) return;
        const cluster = (word & CELL_HAS_CLUSTER && this.term.clusterText(snap.cursorLine, snap.cursorCol)) || '';
        const next = !isWide && snap.cursorCol + 1 < snap.cols ? snap.cells[idx + CELL_WORDS] & 0x1fffff : -1;
        const ink = this.glyphInk(cluster, codepoint, flags, isWide, next === 0 || next === 32, snap.cursorCol, y, this.extra.cursorAccent, ctx.globalAlpha);
        // Cut at the block: ink outside it keeps the colour of the text.
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, cursorW, ch);
        ctx.clip();
        this.drawInk(ctx, [ink]);
        ctx.restore();
      }
    }
  }

  dispose(): void {
    this.sub.dispose();
    if (this.raf) cancelAnimationFrame(this.raf);
    if (this.blinkTimer) clearInterval(this.blinkTimer);
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.atlas?.clear();
    this.element.remove();
  }
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
