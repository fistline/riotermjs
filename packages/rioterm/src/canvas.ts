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
  type Snapshot,
} from './cells.js';
import type { Overlay, PredictionEngine } from './predict.js';
import { ColorResolver, defaultTheme, type Theme } from './theme.js';

export interface CanvasRendererOptions {
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  theme?: Theme;
  cursorStyle?: 'block' | 'bar' | 'underline';
  /** Blink the cursor locally (no terminal traffic). Default false. */
  cursorBlink?: boolean;
  /** Called after each painted frame (rows repainted, time spent). */
  onPaint?: (info: PaintInfo) => void;
}

export interface PaintInfo {
  /** Rows repainted this frame (0..rows). */
  rows: number;
  /** Milliseconds spent issuing draw calls for the frame. */
  ms: number;
}

const BLINK_MS = 530;

export class CanvasRenderer {
  readonly canvas: HTMLCanvasElement;
  cellWidth = 0;
  cellHeight = 0;

  /** Common mount point across renderers (see DOMRenderer.element). */
  get element(): HTMLElement {
    return this.canvas;
  }

  private term: RenderSource;
  private ctx: CanvasRenderingContext2D;
  private colors: ColorResolver;
  private opts: Required<Omit<CanvasRendererOptions, 'onPaint'>> & Pick<CanvasRendererOptions, 'onPaint'>;
  private dpr: number;
  private baseline = 0;
  /** Repaint every row on the next frame (resize, dpr/font change, overlay). */
  private fullRepaint = true;
  private prevCursor: { line: number; col: number; shown: boolean } | null = null;
  private prevSelRows: [number, number] | null = null;
  private prevSelKey = '';
  private hoverDirty = false;
  private prevHoverLine = -1;
  private hadOverlay = false;
  private blinkOn = true;
  private blinkTimer: ReturnType<typeof setInterval> | undefined;
  private dprQuery: MediaQueryList | undefined;
  private onDprChange = () => this.remeasure();
  private raf = 0;
  private sub: { dispose(): void };
  private hoverLink: { line: number; startCol: number; endCol: number } | null = null;

  /** Optional predictive-echo overlay (mosh-style); set by open(). */
  predictions: PredictionEngine | null = null;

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
      cursorBlink: options.cursorBlink ?? false,
      onPaint: options.onPaint,
    };
    this.colors = new ColorResolver(this.opts.theme);
    this.dpr = globalThis.devicePixelRatio || 1;

    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;

    this.measure();
    term.setCellSize(this.cellWidth, this.cellHeight);
    this.resizeCanvas();
    this.watchDpr();
    if (this.opts.cursorBlink) {
      this.blinkTimer = setInterval(() => {
        this.blinkOn = !this.blinkOn;
        this.schedule();
      }, BLINK_MS);
    }
    this.sub = term.onUpdate(() => this.schedule());
    this.schedule();
  }

  /** Font metrics, measured once per font/dpr (not per frame). */
  private measure(): void {
    const probe = this.ctx;
    probe.font = this.font();
    const metrics = probe.measureText('W');
    this.cellWidth = Math.ceil(metrics.width);
    this.cellHeight = Math.ceil(this.opts.fontSize * this.opts.lineHeight);
    this.baseline = Math.round(
      (this.cellHeight + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2,
    );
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

  /** Cursor cell in CSS px relative to the canvas (IME preedit/candidate placement). */
  cursorRect(): { x: number; y: number; width: number; height: number } {
    const snap = this.lastSnap;
    const line = snap?.cursorLine ?? 0;
    const col = snap?.cursorCol ?? 0;
    return { x: col * this.cellWidth, y: line * this.cellHeight, width: this.cellWidth, height: this.cellHeight };
  }

  private lastSnap: Snapshot | undefined;

  /** CSS font shorthand of the regular face (IME preedit overlay). */
  get fontCss(): string {
    return this.font();
  }

  /** All layout runs in CSS px; the context transform carries the dpr. */
  private font(flags = 0): string {
    const italic = flags & STYLE_ITALIC ? 'italic ' : '';
    const bold = flags & STYLE_BOLD ? 'bold ' : '';
    return `${italic}${bold}${this.opts.fontSize}px ${this.opts.fontFamily}`;
  }

  private resizeCanvas(): void {
    const { cols, rows } = this.term.options;
    this.canvas.width = Math.round(cols * this.cellWidth * this.dpr);
    this.canvas.height = Math.round(rows * this.cellHeight * this.dpr);
    this.canvas.style.width = `${cols * this.cellWidth}px`;
    this.canvas.style.height = `${rows * this.cellHeight}px`;
    // Setting width/height resets the context state.
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.fullRepaint = true;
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
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  /** Underline the hovered OSC 8 link run (null clears it). */
  setHoverLink(link: { line: number; startCol: number; endCol: number } | null): void {
    const same =
      link === this.hoverLink ||
      (link !== null &&
        this.hoverLink !== null &&
        link.line === this.hoverLink.line &&
        link.startCol === this.hoverLink.startCol &&
        link.endCol === this.hoverLink.endCol);
    if (same) return;
    this.hoverLink = link;
    this.hoverDirty = true;
    this.schedule();
  }

  cellAt(clientX: number, clientY: number): { col: number; row: number; sideRight: boolean } {
    const rect = this.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const col = Math.min(
      Math.max(0, Math.floor(x / this.cellWidth)),
      this.term.options.cols - 1,
    );
    const row = Math.min(
      Math.max(0, Math.floor(y / this.cellHeight)),
      this.term.options.rows - 1,
    );
    const sideRight = x - col * this.cellWidth > this.cellWidth / 2;
    return { col, row, sideRight };
  }

  render(): void {
    const t0 = performance.now();
    const snap = this.term.snapshot();
    this.lastSnap = snap;
    if (
      this.canvas.width !== Math.round(snap.cols * this.cellWidth * this.dpr) ||
      this.canvas.height !== Math.round(snap.rows * this.cellHeight * this.dpr)
    ) {
      this.resizeCanvas();
    }
    const ctx = this.ctx;
    const cw = this.cellWidth;
    const ch = this.cellHeight;
    ctx.textBaseline = 'alphabetic';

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

    const shown =
      snap.cursorVisible && snap.displayOffset === 0 && (!this.opts.cursorBlink || this.blinkOn);
    const prev = this.prevCursor;
    const cursorMoved =
      !prev || prev.line !== snap.cursorLine || prev.col !== snap.cursorCol || prev.shown !== shown;
    const sel: [number, number] | null = snap.selection
      ? [snap.selection.startLine, snap.selection.endLine]
      : null;
    const selKey = snap.selection ? JSON.stringify(snap.selection) : '';
    const selChanged = selKey !== this.prevSelKey;
    const hoverLine = this.hoverLink?.line ?? -1;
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
        (hoverDirty && (row === hoverLine || row === this.prevHoverLine))
      ) {
        this.renderRow(snap, row, cw, ch, shown && !hasOverlay && row === snap.cursorLine);
        painted++;
      }
    }
    this.fullRepaint = false;
    this.prevCursor = { line: snap.cursorLine, col: snap.cursorCol, shown };
    this.prevSelRows = sel;
    this.prevSelKey = selKey;
    this.hoverDirty = false;
    this.prevHoverLine = hoverLine;
    // Moving the cursor restarts the blink in the visible phase.
    if (cursorMoved && this.opts.cursorBlink && prev && (prev.line !== snap.cursorLine || prev.col !== snap.cursorCol)) {
      this.blinkOn = true;
    }

    if (hasOverlay) this.renderPredictions(overlay!, cw, ch);
    this.opts.onPaint?.({ rows: painted, ms: performance.now() - t0 });
  }

  private renderPredictions(overlay: Overlay, cw: number, ch: number): void {
    const ctx = this.ctx;
    const dim = this.predictions?.markStyle !== 'underline';
    ctx.font = this.font();
    for (const cell of overlay.cells) {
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
      ctx.fillStyle = this.opts.theme.cursor;
      ctx.fillRect(overlay.cursor.col * cw, overlay.cursor.row * ch, 2, ch);
    }
  }

  private inSelection(snap: Snapshot, row: number, col: number): boolean {
    const sel = snap.selection;
    if (!sel) return false;
    if (row < sel.startLine || row > sel.endLine) return false;
    if (sel.isBlock) return col >= sel.startCol && col <= sel.endCol;
    if (row === sel.startLine && col < sel.startCol) return false;
    if (row === sel.endLine && col > sel.endCol) return false;
    return true;
  }

  private renderRow(snap: Snapshot, row: number, cw: number, ch: number, cursor: boolean): void {
    const ctx = this.ctx;
    const y = row * ch;
    const base = row * snap.cols * CELL_WORDS;
    // Rows repaint independently, so a tall glyph (emoji, accents) must not
    // leave ink in a neighbouring row that will not be repainted.
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y, snap.cols * cw, ch);
    ctx.clip();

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
      const selected = this.inSelection(snap, row, col);
      let bg = this.colors.resolve(
        snap.cells[base + col * CELL_WORDS + (inverse ? 1 : 2)],
        inverse,
      );
      if (selected) bg = this.opts.theme.selectionBackground;
      if (bg !== runColor) {
        flushBg(col);
        runStart = col;
        runColor = bg;
      }
    }
    flushBg(snap.cols);

    // Glyph pass.
    let currentFont = '';
    for (let col = 0; col < snap.cols; col++) {
      const idx = base + col * CELL_WORDS;
      const word = snap.cells[idx];
      const wide = (word >>> 21) & 0b11;
      if (wide === WIDE_SPACER) continue;
      const codepoint = word & 0x1fffff;
      if (codepoint === 0 || codepoint === 32) continue;
      const flags = snap.cells[idx + 3];
      if (flags & STYLE_HIDDEN) continue;

      const inverse = (flags & STYLE_INVERSE) !== 0;
      const selected = this.inSelection(snap, row, col);
      let fg = this.colors.resolve(snap.cells[idx + (inverse ? 2 : 1)], !inverse);
      if (selected) fg = this.opts.theme.selectionForeground;

      const font = this.font(flags);
      if (font !== currentFont) {
        ctx.font = font;
        currentFont = font;
      }
      ctx.fillStyle = fg;
      ctx.globalAlpha = flags & STYLE_DIM ? 0.6 : 1;
      // A cluster cell's word holds only the base codepoint; draw the
      // full text (ZWJ emoji, decomposed accents) in its place.
      const text =
        word & CELL_HAS_CLUSTER
          ? (this.term.clusterText(row, col) ?? String.fromCodePoint(codepoint))
          : String.fromCodePoint(codepoint);
      // maxWidth keeps a fallback-font glyph inside its cell(s).
      ctx.fillText(text, col * cw, y + this.baseline, cw * (wide === WIDE_WIDE ? 2 : 1));
      ctx.globalAlpha = 1;

      if (flags & STYLE_ANY_UNDERLINE) {
        ctx.fillRect(col * cw, y + ch - 2, cw * (wide ? 2 : 1), 1);
      }
      if (flags & STYLE_STRIKEOUT) {
        ctx.fillRect(col * cw, y + Math.round(ch / 2), cw * (wide ? 2 : 1), 1);
      }
    }
    if (this.hoverLink && this.hoverLink.line === row) {
      const { startCol, endCol } = this.hoverLink;
      ctx.fillStyle = this.opts.theme.foreground;
      ctx.fillRect(startCol * cw, y + ch - 2, (endCol - startCol + 1) * cw, 1);
    }
    if (cursor) this.renderCursor(snap, cw, ch);
    ctx.restore();
  }

  private renderCursor(snap: Snapshot, cw: number, ch: number): void {
    const ctx = this.ctx;
    const x = snap.cursorCol * cw;
    const y = snap.cursorLine * ch;
    const idx0 = (snap.cursorLine * snap.cols + snap.cursorCol) * CELL_WORDS;
    // A block or underline over a wide glyph covers both of its cells.
    const cursorW = ((snap.cells[idx0] >>> 21) & 0b11) === WIDE_WIDE ? cw * 2 : cw;
    ctx.fillStyle = this.opts.theme.cursor;
    switch (snap.cursorShape ?? this.opts.cursorStyle) {
      case 'bar':
        ctx.fillRect(x, y, 2, ch);
        break;
      case 'underline':
        ctx.fillRect(x, y + ch - 2, cursorW, 2);
        break;
      default: {
        ctx.fillRect(x, y, cursorW, ch);
        // Repaint the glyph under the block in background color.
        const idx = (snap.cursorLine * snap.cols + snap.cursorCol) * CELL_WORDS;
        const word = snap.cells[idx];
        const codepoint = word & 0x1fffff;
        if (codepoint > 32) {
          ctx.font = this.font(snap.cells[idx + 3]);
          ctx.fillStyle = this.opts.theme.background;
          const text =
            word & CELL_HAS_CLUSTER
              ? (this.term.clusterText(snap.cursorLine, snap.cursorCol) ??
                String.fromCodePoint(codepoint))
              : String.fromCodePoint(codepoint);
          ctx.fillText(text, x, y + this.baseline, cursorW);
        }
      }
    }
  }

  dispose(): void {
    this.sub.dispose();
    if (this.raf) cancelAnimationFrame(this.raf);
    if (this.blinkTimer) clearInterval(this.blinkTimer);
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    this.canvas.remove();
  }
}
