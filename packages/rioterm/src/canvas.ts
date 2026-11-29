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
import { GlyphAtlas, type GlyphAtlasStats } from './glyph-atlas.js';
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
   * advance plus this, rounded up to a whole pixel; glyph runs snap to it.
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
   *    code points qualify is measured once and cached); wide, cluster and
   *    fallback-font glyphs are one fillText each.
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
  private onDprChange = () => this.remeasure();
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
    const probe = this.ctx;
    probe.font = this.font();
    const metrics = probe.measureText('W');
    this.cellWidth = Math.max(1, Math.ceil(metrics.width + this.opts.letterSpacing));
    this.cellHeight = Math.ceil(this.opts.fontSize * this.opts.lineHeight);
    this.baseline = Math.round(
      (this.cellHeight + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2,
    );
    this.resetAtlas();
  }

  /** The atlas is valid for one font, dpr and cell size; drop it when any changes. */
  private resetAtlas(): void {
    this.atlas?.clear();
    this.atlas = null;
    this.runSafe.clear();
    this.letterSpacing = this.measureLetterSpacing();
    if (this.opts.glyphCache === 'off' || this.opts.glyphCache === 'runs') return;
    const dpr = this.dpr;
    this.atlas = new GlyphAtlas({
      cellWidth: Math.round(this.cellWidth * dpr),
      cellHeight: Math.round(this.cellHeight * dpr),
      baseline: Math.round(this.baseline * dpr),
      font: (flags) => this.font(flags, this.opts.fontSize * dpr),
    });
  }

  /** Code point (+ style bits) -> may join a fillText run. Per font/dpr. */
  private runSafe = new Map<number, boolean>();
  /** CSS letter-spacing that snaps the primary advance to the cell; null = runs off. */
  private letterSpacing: string | null = null;
  private primaryAdvance = 0;

  private measureLetterSpacing(): string | null {
    if (this.opts.glyphCache !== 'runs' && this.opts.glyphCache !== 'runs-atlas') return null;
    const ctx = this.ctx;
    ctx.font = this.font();
    this.primaryAdvance = ctx.measureText('W').width;
    const gap = this.cellWidth - this.primaryAdvance;
    if (Math.abs(gap) < 0.001) return '0px';
    // Without canvas letterSpacing a run would drift off the grid.
    return 'letterSpacing' in ctx ? `${gap}px` : null;
  }

  /**
   * A glyph may join a run when the font draws it at the primary advance
   * (its own face, not a fallback). Measured once per code point and style;
   * the cell width itself always comes from the VT.
   */
  private canRun(codepoint: number, flags: number): boolean {
    if (codepoint > 0xffff) return false;
    const key = codepoint + (flags & STYLE_BOLD ? 0x10000 : 0) + (flags & STYLE_ITALIC ? 0x20000 : 0);
    let ok = this.runSafe.get(key);
    if (ok === undefined) {
      const ctx = this.ctx;
      const prevFont = ctx.font;
      // Measure the bare advance: the run's letterSpacing may be applied.
      const prevSpacing = ctx.letterSpacing;
      ctx.letterSpacing = '0px';
      ctx.font = this.font(flags);
      const w = ctx.measureText(String.fromCodePoint(codepoint)).width;
      ctx.font = prevFont;
      ctx.letterSpacing = prevSpacing;
      ok = Math.abs(w - this.primaryAdvance) < 0.01;
      this.runSafe.set(key, ok);
    }
    return ok;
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

  /** Change the font. Cell size is re-measured; the caller re-fits the grid. */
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
    const italic = flags & STYLE_ITALIC ? 'italic ' : '';
    const w = flags & STYLE_BOLD ? this.opts.fontWeightBold : this.opts.fontWeight;
    const weight = w === 'normal' || w === 400 ? '' : `${w} `;
    return `${italic}${weight}${size}px ${this.opts.fontFamily}`;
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
      band.ctx.imageSmoothingEnabled = false;
      band.ctx.textBaseline = 'alphabetic';
    });
    this.element.style.width = `${cols * this.cellWidth}px`;
    this.element.style.height = `${rows * this.cellHeight}px`;
    this.ctx = this.bands[0].ctx;
    this.fullRepaint = true;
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
    const cols = Math.max(2, Math.floor(width / this.cellWidth));
    const rows = Math.max(2, Math.floor(height / this.cellHeight));
    if (cols !== this.term.options.cols || rows !== this.term.options.rows) {
      this.term.resize(cols, rows);
      this.resizeCanvas();
    }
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

    let painted = 0;
    for (let row = 0; row < snap.rows; row++) {
      if (
        full ||
        snap.dirtyRows[row] ||
        (cursorMoved && (row === snap.cursorLine || row === prev?.line)) ||
        (selChanged && (touched(sel, row) || touched(this.prevSelRows, row))) ||
        (hoverDirty && (touched(hoverRows, row) || touched(this.prevHoverRows, row)))
      ) {
        this.renderRow(snap, row, cw, ch, shown && !hasOverlay && row === snap.cursorLine);
        painted++;
      }
    }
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
      ctx.font = this.font();
      const x = cell.col * cw;
      const y = cell.row * ch;
      if (cell.erase) {
        // Predicted deletion: mask the real glyph with the theme background.
        ctx.fillStyle = this.opts.theme.background;
        ctx.fillRect(x, y, cw, ch);
        continue;
      }
      ctx.fillStyle = this.opts.theme.foreground;
      ctx.globalAlpha = cell.flagged && dim ? 0.6 : 1;
      ctx.fillText(String.fromCodePoint(cell.codepoint), x, y + this.baseline);
      ctx.globalAlpha = 1;
      if (cell.flagged && !dim) {
        ctx.fillRect(x, y + ch - 2, cw, 1);
      }
    }
    if (overlay.cursor) {
      const ctx = (this.ctx = this.bandOf(overlay.cursor.row).ctx);
      ctx.fillStyle = this.opts.theme.cursor;
      ctx.fillRect(overlay.cursor.col * cw, overlay.cursor.row * ch, 2, ch);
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

  private renderRow(snap: Snapshot, row: number, cw: number, ch: number, cursor: boolean): void {
    this.ctx = this.bandOf(row).ctx;
    const ctx = this.ctx;
    const y = row * ch;
    const base = row * snap.cols * CELL_WORDS;
    const theme = this.opts.theme;
    const span = this.selectionSpan(snap, row);
    const decos = this.term.decorations?.(row);
    // Rows repaint independently, so a tall glyph (emoji, accents) must
    // not leave ink in a neighbouring row. Atlas slots are cell-sized and
    // cannot bleed; text drawn with fillText can.
    const clip = this.opts.glyphCache !== 'atlas';
    if (clip) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, y, snap.cols * cw, ch);
      ctx.clip();
    }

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

    this.drawGlyphs(snap, row, base, cw, ch, span, decos);

    // Lines (underline, strike) in the cell's foreground.
    for (let col = 0; col < snap.cols; col++) {
      const idx = base + col * CELL_WORDS;
      const flags = snap.cells[idx + 3];
      if (!(flags & (STYLE_ANY_UNDERLINE | STYLE_STRIKEOUT)) || flags & STYLE_HIDDEN) continue;
      const wide = (snap.cells[idx] >>> 21) & 0b11;
      if (wide === WIDE_SPACER) continue;
      const inverse = (flags & STYLE_INVERSE) !== 0;
      ctx.fillStyle = this.colors.resolve(snap.cells[idx + (inverse ? 2 : 1)], !inverse);
      const w = cw * (wide === WIDE_WIDE ? 2 : 1);
      if (flags & STYLE_ANY_UNDERLINE) ctx.fillRect(col * cw, y + ch - 2, w, 1);
      if (flags & STYLE_STRIKEOUT) ctx.fillRect(col * cw, y + Math.round(ch / 2), w, 1);
    }
    const hover = this.hoverSpan(row, snap.cols);
    if (hover) {
      ctx.fillStyle = theme.foreground;
      ctx.fillRect(hover[0] * cw, y + ch - 2, (hover[1] - hover[0] + 1) * cw, 1);
    }
    if (cursor) this.renderCursor(snap, cw, ch);
    if (clip) ctx.restore();
  }

  /**
   * Glyph pass of one row. Runs: consecutive run-safe cells with the same
   * colour, face and alpha become one fillText (spaces ride along). The
   * rest (wide, cluster, fallback face) go one by one, from the atlas when
   * it is on.
   */
  private drawGlyphs(
    snap: Snapshot,
    row: number,
    base: number,
    cw: number,
    ch: number,
    span: [number, number] | null,
    decos: RowDecoration[] | undefined,
  ): void {
    const ctx = this.ctx;
    const theme = this.opts.theme;
    const atlas = this.atlas;
    const runs = this.letterSpacing !== null;
    const y = row * ch;
    const ty = y + this.baseline;
    let currentFont = '';
    let alpha = 1;
    let fillStyle = '';
    // Open run state.
    let runText = '';
    let runCol = 0;
    let runFg = '';
    let runFace = -1;
    let runAlpha = 1;
    let runEndLen = 0; // runText length up to its last non-space glyph
    const setFace = (flags: number) => {
      const font = this.font(flags);
      if (font !== currentFont) {
        ctx.font = font;
        currentFont = font;
      }
    };
    const setAlpha = (a: number) => {
      if (a !== alpha) {
        ctx.globalAlpha = a;
        alpha = a;
      }
    };
    const flush = () => {
      if (runEndLen > 0) {
        setFace(runFace);
        setAlpha(runAlpha);
        if (fillStyle !== runFg) ctx.fillStyle = fillStyle = runFg;
        ctx.fillText(runText.slice(0, runEndLen), runCol * cw, ty);
      }
      runText = '';
      runEndLen = 0;
    };
    if (runs) ctx.letterSpacing = this.letterSpacing!;
    for (let col = 0; col < snap.cols; col++) {
      const idx = base + col * CELL_WORDS;
      const word = snap.cells[idx];
      const wide = (word >>> 21) & 0b11;
      if (wide === WIDE_SPACER) {
        if (runText) flush();
        continue;
      }
      const codepoint = word & 0x1fffff;
      const flags = snap.cells[idx + 3];
      if (codepoint === 0 || codepoint === 32 || flags & STYLE_HIDDEN) {
        // A blank keeps an open run going (it draws nothing either way).
        if (runText) runText += ' ';
        continue;
      }
      const inverse = (flags & STYLE_INVERSE) !== 0;
      let fg = this.colors.resolve(snap.cells[idx + (inverse ? 2 : 1)], !inverse);
      const deco = decos && this.decoAt(decos, col);
      if (deco?.active) fg = this.extra.searchActiveForeground;
      if (span && col >= span[0] && col <= span[1]) fg = theme.selectionForeground;
      const isWide = wide === WIDE_WIDE;
      const a = flags & STYLE_DIM ? 0.6 : 1;
      const face = flags & (STYLE_BOLD | STYLE_ITALIC);
      const clusterCell = (word & CELL_HAS_CLUSTER) !== 0;
      if (runs && !isWide && !clusterCell && this.canRun(codepoint, flags)) {
        if (runText && (fg !== runFg || face !== runFace || a !== runAlpha)) flush();
        if (!runText) {
          runCol = col;
          runFg = fg;
          runFace = face;
          runAlpha = a;
        }
        runText += String.fromCodePoint(codepoint);
        runEndLen = runText.length;
        continue;
      }
      if (runText) flush();
      // A cluster cell's word holds only the base codepoint; draw the
      // full text (ZWJ emoji, decomposed accents) in its place.
      const cluster = clusterCell ? this.term.clusterText(row, col) : undefined;
      setAlpha(a);
      if (atlas) {
        const slot = cluster
          ? atlas.cluster(cluster, flags, fg, isWide)
          : atlas.glyph(codepoint, flags, fg, isWide);
        // Slots are device pixels; at an integer dpr the copy is 1:1.
        const dpr = this.dpr;
        ctx.drawImage(slot.page, slot.sx, slot.sy, slot.sw, slot.sh, col * cw, y, slot.sw / dpr, slot.sh / dpr);
      } else {
        setFace(flags);
        if (fillStyle !== fg) ctx.fillStyle = fillStyle = fg;
        if (runs) ctx.letterSpacing = '0px';
        // maxWidth keeps a fallback-font glyph inside its cell(s).
        ctx.fillText(cluster ?? String.fromCodePoint(codepoint), col * cw, ty, cw * (isWide ? 2 : 1));
        if (runs) ctx.letterSpacing = this.letterSpacing!;
      }
    }
    if (runText) flush();
    if (runs) ctx.letterSpacing = '0px';
    if (alpha !== 1) ctx.globalAlpha = 1;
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
    switch (style) {
      case 'none':
        return;
      case 'outline':
        ctx.strokeStyle = this.opts.theme.cursor;
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cursorW - 1, ch - 1);
        return;
      case 'bar':
        ctx.fillRect(x, y, 2, ch);
        return;
      case 'underline':
        ctx.fillRect(x, y + ch - 2, cursorW, 2);
        return;
      default: {
        ctx.fillRect(x, y, cursorW, ch);
        // Repaint the glyph under the block in the accent colour.
        const codepoint = word & 0x1fffff;
        if (codepoint <= 32 || ((word >>> 21) & 0b11) === WIDE_SPACER) return;
        const flags = snap.cells[idx + 3];
        const cluster = word & CELL_HAS_CLUSTER ? this.term.clusterText(snap.cursorLine, snap.cursorCol) : undefined;
        const accent = this.extra.cursorAccent;
        if (this.atlas) {
          const slot = cluster
            ? this.atlas.cluster(cluster, flags, accent, isWide)
            : this.atlas.glyph(codepoint, flags, accent, isWide);
          const dpr = this.dpr;
          ctx.drawImage(slot.page, slot.sx, slot.sy, slot.sw, slot.sh, x, y, slot.sw / dpr, slot.sh / dpr);
        } else {
          ctx.font = this.font(flags);
          ctx.fillStyle = accent;
          ctx.fillText(cluster ?? String.fromCodePoint(codepoint), x, y + this.baseline, cursorW);
        }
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
