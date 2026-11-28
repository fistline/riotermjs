// RemoteScreen: a RenderSource mirrored from a VT that runs elsewhere (a
// native VT core behind IPC). It holds no parser: the remote side sends a
// full snapshot once, then damage frames with only the changed rows, and
// this class packs them into the same cell words the wasm core produces,
// so CanvasRenderer and DOMRenderer draw them unchanged.
//
// Rows are addressed by a stable absolute row id (`rowId`) that survives
// scrollback eviction; the viewport is a window over row ids, and the
// scrollback itself stays with the VT — this view keeps only the rows
// around what it shows and asks for the rest. Everything per view lives
// here and is never sent: viewport position, selection, search highlight,
// link hover.

import {
  CELL_HAS_CLUSTER,
  CELL_WORDS,
  COLOR_INDEXED,
  COLOR_NAMED,
  COLOR_RGB,
  STYLE_BOLD,
  STYLE_DIM,
  STYLE_HIDDEN,
  STYLE_INVERSE,
  STYLE_ITALIC,
  STYLE_STRIKEOUT,
  STYLE_UNDERLINE,
  WIDE_SPACER,
  WIDE_WIDE,
  type Disposable,
  type RenderSource,
  type RowDecoration,
  type Selection,
  type Snapshot,
} from './cells.js';

// ---------------------------------------------------------------- wire

/** Run attribute bits on the wire. */
export const RUN_BOLD = 1;
export const RUN_ITALIC = 2;
export const RUN_UNDERLINE = 4;
export const RUN_INVERSE = 8;
export const RUN_DIM = 16;
export const RUN_STRIKE = 32;
export const RUN_HIDDEN = 64;
export const RUN_LINK = 128;

export interface WireRun {
  x: number;
  text: string;
  /**
   * Cell width per cluster of `text` (0 = joins the previous cell:
   * combining mark, ZWJ, VS16). Widths come from the VT; nothing is
   * re-measured here.
   */
  widths: number[];
  /**
   * Code points per cluster, parallel to `widths`. Omitted when every
   * cluster is one code point. Without it, units are code points when
   * the counts match `widths`, else grapheme clusters.
   */
  lens?: number[];
  /** '#rrggbb', 'ansi:N' (0-255) or 'default'. */
  fg?: string;
  bg?: string;
  flags?: number;
  /** Key into the frame's link table (OSC 8). */
  link?: number | string;
}

export interface WireLine {
  /** Viewport row (0 = top of the live screen). */
  y: number;
  /** Stable absolute row id. Defaults to topRowId + y. */
  rowId?: number;
  /** @deprecated P0 name of rowId; read by decodeFrame only. */
  id?: number;
  wrapped?: boolean;
  runs: WireRun[];
}

export interface WireCursor {
  row: number;
  col: number;
  visible: boolean;
  shape?: 'block' | 'bar' | 'underline';
}

interface WireFrameBase {
  seq: number;
  cursor: WireCursor;
  altScreen?: boolean;
  /** Row id of the live screen's top row. Derived from a line's rowId - y when absent. */
  topRowId?: number;
  /** @deprecated P0 name of topRowId; read by decodeFrame only. */
  topId?: number;
  /** Oldest row id the VT still holds (scrollback start). */
  oldestRowId?: number;
  /** OSC 8 targets referenced by runs. */
  links?: Record<string, string>;
  /** Program-side input modes the view needs for its own decisions. */
  modes?: { mouse?: boolean; bracketedPaste?: boolean };
  lines: WireLine[];
}

export interface WireSnapshot extends WireFrameBase {
  type: 'snapshot';
  cols: number;
  rows: number;
  title?: string;
  /** Rows in scrollback above the live screen (oldestRowId = topRowId - scrollbackLen). */
  scrollbackLen?: number;
}

export interface WireDamage extends WireFrameBase {
  type: 'damage';
}

export type WireFrame = WireSnapshot | WireDamage;

export interface Mods {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

/** View -> VT semantic input (the VT encodes for the program's modes). */
export type WireInput =
  | { type: 'text'; data: string }
  | { type: 'key'; key: string; code: string; mods: Mods }
  | {
      type: 'mouse';
      action: 'press' | 'release' | 'move' | 'wheel';
      /** 0 left, 1 middle, 2 right; wheel: 4 up, 5 down; move without button: -1. */
      button: number;
      col: number;
      row: number;
      mods: Mods;
    }
  | { type: 'focus'; focused: boolean }
  | { type: 'paste'; data: string }
  | { type: 'resize'; cols: number; rows: number };

/**
 * The only place that knows the frame encoding. JSON (or an already
 * parsed object) today; the product's binary layout replaces the parse
 * and nothing else. Output field names are the normalized ones (rowId,
 * topRowId); P0 names (id, topId) are accepted.
 */
export function decodeFrame(data: string | WireFrame): WireFrame {
  const frame = typeof data === 'string' ? (JSON.parse(data) as WireFrame) : data;
  if (frame.topRowId === undefined && frame.topId !== undefined) frame.topRowId = frame.topId;
  for (const line of frame.lines) {
    if (line.rowId === undefined && line.id !== undefined) line.rowId = line.id;
    if (frame.topRowId === undefined && line.rowId !== undefined) frame.topRowId = line.rowId - line.y;
  }
  return frame;
}

// ---------------------------------------------------------------- packing

const FG_DEFAULT = (COLOR_NAMED << 24) | 256;
const BG_DEFAULT = (COLOR_NAMED << 24) | 257;

const colorCache = new Map<string, number>();
function packColor(color: string | undefined, fallback: number): number {
  if (color === undefined || color === 'default') return fallback;
  let packed = colorCache.get(color);
  if (packed === undefined) {
    if (color.startsWith('#') && color.length === 7) {
      packed = ((COLOR_RGB << 24) | parseInt(color.slice(1), 16)) >>> 0;
    } else if (color.startsWith('ansi:')) {
      packed = (COLOR_INDEXED << 24) | (parseInt(color.slice(5), 10) & 0xff);
    } else {
      packed = fallback;
    }
    colorCache.set(color, packed);
  }
  return packed;
}

function packFlags(flags = 0): number {
  return (
    (flags & RUN_BOLD ? STYLE_BOLD : 0) |
    (flags & RUN_ITALIC ? STYLE_ITALIC : 0) |
    (flags & RUN_UNDERLINE ? STYLE_UNDERLINE : 0) |
    (flags & RUN_INVERSE ? STYLE_INVERSE : 0) |
    (flags & RUN_DIM ? STYLE_DIM : 0) |
    (flags & RUN_STRIKE ? STYLE_STRIKEOUT : 0) |
    (flags & RUN_HIDDEN ? STYLE_HIDDEN : 0)
  );
}

const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;

/** Split run text into [text, width] cells following the run's widths. */
export function runCells(run: WireRun): Array<[string, number]> | undefined {
  const cps = [...run.text];
  let units: string[] | undefined;
  if (run.lens) {
    if (run.lens.length !== run.widths.length) return undefined;
    units = [];
    let at = 0;
    for (const n of run.lens) {
      if (n < 1 || at + n > cps.length) return undefined;
      units.push(cps.slice(at, at + n).join(''));
      at += n;
    }
    if (at !== cps.length) return undefined;
  } else if (cps.length === run.widths.length) units = cps;
  else if (segmenter) {
    const graphemes = Array.from(segmenter.segment(run.text), (s) => s.segment);
    if (graphemes.length === run.widths.length) units = graphemes;
  }
  if (!units) return undefined;
  const cells: Array<[string, number]> = [];
  for (let i = 0; i < units.length; i++) {
    const w = run.widths[i];
    if (w === 0 && cells.length > 0) cells[cells.length - 1][0] += units[i];
    else cells.push([units[i], Math.max(1, w)]);
  }
  return cells;
}

interface Row {
  cells: Uint32Array;
  clusters: Map<number, string> | null;
  links: Array<{ start: number; end: number; uri: string }> | null;
  wrapped: boolean;
}

/** A position in the shared screen: absolute row id + column. */
export interface RowPos {
  rowId: number;
  col: number;
}

/** A range in row-id coordinates; `end` is inclusive. */
export interface RowRange {
  start: RowPos;
  end: RowPos;
  /** Rectangular (alt-drag) selection. */
  block?: boolean;
}

/** A search hit found by the VT (inclusive end column). */
export interface SearchMatch {
  startRowId: number;
  startCol: number;
  endRowId: number;
  endCol: number;
}

/** A link under a viewport cell. Columns inclusive; endLine >= line. */
export interface LinkHit {
  uri: string;
  kind: 'osc8' | 'url';
  line: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

/** Where this view looks; restore it with restoreScroll(). */
export interface ScrollState {
  /** Follows the live bottom (new output keeps it at the bottom). */
  follow: boolean;
  /** Row id at the top of the viewport. */
  topRowId: number;
}

export type SelectionKind = 'simple' | 'block' | 'word' | 'line';

/** xterm.js's default word separators. */
export const DEFAULT_WORD_SEPARATORS = " ()[]{}',\"`";

// Scheme URLs. Trailing punctuation and unbalanced closers are trimmed after.
const URL_RE = /\b(?:https?|ftp|file):\/\/[^\s<>"'`\u0000]+/g;
const TRAILING = /[.,;:!?]+$/;

export interface RemoteScreenOptions {
  /**
   * Fetch rows [startRowId, startRowId + count) of scrollback when the
   * viewport (plus overscan) reaches rows this view does not hold. Feed
   * the answer to history(). Without it, missing rows render blank.
   */
  requestRows?: (startRowId: number, count: number) => void;
  /** Rows to fetch beyond the viewport on each side. Default: one screen. */
  overscan?: number;
  /** Characters that end a word for double-click selection. */
  wordSeparators?: string;
  /** Detect plain-text URLs for hover/activation (OSC 8 links always work). Default true. */
  detectUrls?: boolean;
}

// ---------------------------------------------------------------- screen

export class RemoteScreen implements RenderSource {
  readonly options: { cols: number; rows: number; cellWidth: number; cellHeight: number };
  /** Frames that could not be decoded into cells (widths/text mismatch). */
  protocolErrors = 0;
  altScreen = false;
  title = '';
  modes: { mouse: boolean; bracketedPaste: boolean } = { mouse: false, bracketedPaste: false };

  private rowsById = new Map<number, Row>();
  private liveTop = 0;
  private oldest: number | undefined;
  private follow = true;
  private anchorTop = 0;
  private seq = -1;
  private cursor: WireCursor = { row: 0, col: 0, visible: true };
  private cellBuf: Uint32Array;
  private dirty: boolean[];
  private allDirty = true;
  /**
   * anchor/head are the selection ends. For word/line selections `unit`
   * is the first word/line: extending keeps it whole and snaps the other
   * end to word/line bounds.
   */
  private sel: {
    anchor: [number, number];
    head: [number, number];
    kind: SelectionKind;
    unit?: [[number, number], [number, number]];
  } | null = null;
  private updateListeners = new Set<() => void>();
  private resyncListeners = new Set<() => void>();
  private resizeListeners = new Set<(cols: number, rows: number) => void>();
  private requestRows?: (startId: number, count: number) => void;
  private requested = new Set<number>();
  private overscan: number | undefined;
  private separators: string;
  private detectUrls: boolean;
  private paused = false;
  private stale = false;
  private matches: SearchMatch[] = [];
  private activeMatch = -1;
  private decoByRow = new Map<number, RowDecoration[]>();
  /** Bumped on every row store; URL detection caches by it. */
  private gen = 0;
  private urlCache = new Map<number, { gen: number; hits: Array<{ start: [number, number]; end: [number, number]; uri: string }> }>();

  constructor(cols = 80, rows = 24, options: RemoteScreenOptions = {}) {
    this.options = { cols, rows, cellWidth: 9, cellHeight: 18 };
    this.cellBuf = new Uint32Array(cols * rows * CELL_WORDS);
    this.dirty = new Array(rows).fill(true);
    this.requestRows = options.requestRows;
    this.overscan = options.overscan;
    this.separators = options.wordSeparators ?? DEFAULT_WORD_SEPARATORS;
    this.detectUrls = options.detectUrls ?? true;
  }

  // ---- events

  onUpdate(fn: () => void): Disposable {
    this.updateListeners.add(fn);
    return { dispose: () => this.updateListeners.delete(fn) };
  }

  /** A frame was lost (seq gap), undecodable, or the view resumed: ask the VT for a snapshot. */
  onResync(fn: () => void): Disposable {
    this.resyncListeners.add(fn);
    return { dispose: () => this.resyncListeners.delete(fn) };
  }

  /** The view changed its grid (fit); tell the VT. */
  onResize(fn: (cols: number, rows: number) => void): Disposable {
    this.resizeListeners.add(fn);
    return { dispose: () => this.resizeListeners.delete(fn) };
  }

  private emitUpdate(): void {
    for (const fn of this.updateListeners) fn();
  }

  // ---- frames

  /** Apply one snapshot or damage frame. Returns false when it was dropped. */
  apply(input: string | WireFrame): boolean {
    const frame = decodeFrame(input);
    if (this.paused && frame.type === 'damage') {
      // Hidden view (it should have unsubscribed): drop it; resume() asks
      // for a snapshot anyway.
      this.stale = true;
      return false;
    }
    if (frame.type === 'snapshot') {
      const reflowed = frame.cols !== this.options.cols;
      if (frame.cols !== this.options.cols || frame.rows !== this.options.rows) {
        this.allocate(frame.cols, frame.rows);
      }
      // A reflow renumbers rows: the selection and a scrolled position no
      // longer point at the same text.
      if (reflowed) {
        this.sel = null;
        this.follow = true;
      }
      this.rowsById.clear();
      this.requested.clear();
      this.title = frame.title ?? this.title;
      this.allDirty = true;
      this.stale = false;
      if (frame.scrollbackLen !== undefined && frame.topRowId !== undefined) {
        this.oldest = frame.topRowId - frame.scrollbackLen;
      }
    } else if (frame.seq !== this.seq + 1) {
      this.resync();
      return false;
    }
    this.seq = frame.seq;
    if (frame.oldestRowId !== undefined) this.oldest = frame.oldestRowId;
    const top = frame.topRowId ?? this.liveTop;
    const prevView = this.viewTop();
    if (top !== this.liveTop) this.liveTop = top;
    this.cursor = frame.cursor;
    if (frame.altScreen !== undefined && frame.altScreen !== this.altScreen) {
      // The alternate screen numbers its rows on its own: rows held from
      // the other screen may share ids, so forget them both ways.
      this.altScreen = frame.altScreen;
      this.rowsById.clear();
      this.requested.clear();
      this.follow = true;
      this.allDirty = true;
    }
    if (frame.modes) this.modes = { ...this.modes, ...frame.modes };
    // Only a following view moves with the live screen; a reader stays put.
    if (this.viewTop() !== prevView) this.allDirty = true;
    for (const line of frame.lines) {
      const id = line.rowId ?? this.liveTop + line.y;
      if (!this.storeLine(id, line, frame.links)) {
        this.protocolErrors++;
        this.resync();
        return false;
      }
      this.markId(id);
    }
    this.evict();
    this.emitUpdate();
    return true;
  }

  /** Scrollback rows answering requestRows (absolute rowId on each line). */
  history(lines: WireLine[], links?: Record<string, string>): void {
    for (const raw of lines) {
      const id = raw.rowId ?? raw.id ?? raw.y;
      this.requested.delete(id);
      if (this.storeLine(id, raw, links)) this.markId(id);
      else this.protocolErrors++;
    }
    this.emitUpdate();
  }

  private resync(): void {
    for (const fn of this.resyncListeners) fn();
  }

  /** Hidden view: stop decoding damage. resume() asks for a snapshot. */
  pause(): void {
    this.paused = true;
  }

  /** Visible again: the view resynchronises from a snapshot (no byte replay). */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.stale = false;
    this.resync();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  private allocate(cols: number, rows: number): void {
    this.options.cols = cols;
    this.options.rows = rows;
    this.cellBuf = new Uint32Array(cols * rows * CELL_WORDS);
    this.dirty = new Array(rows).fill(true);
    this.rowsById.clear();
    this.allDirty = true;
  }

  private markId(id: number): void {
    const line = id - this.viewTop();
    if (line >= 0 && line < this.options.rows) this.dirty[line] = true;
  }

  private minTop(): number {
    return this.altScreen ? this.liveTop : (this.oldest ?? 0);
  }

  private viewTop(): number {
    if (this.follow || this.altScreen) return this.liveTop;
    return Math.min(this.liveTop, Math.max(this.minTop(), this.anchorTop));
  }

  private overscanRows(): number {
    return this.overscan ?? this.options.rows;
  }

  /** Keep the live screen and the scrolled-to window (+ overscan); drop the rest. */
  private evict(): void {
    const rows = this.options.rows;
    const margin = this.overscanRows() + rows;
    const view = this.viewTop();
    if (this.rowsById.size <= rows * 4 + margin * 2) return;
    for (const id of this.rowsById.keys()) {
      const nearLive = id >= this.liveTop - rows && id < this.liveTop + rows;
      const nearView = id >= view - margin && id < view + rows + margin;
      if (!nearLive && !nearView) this.rowsById.delete(id);
    }
  }

  private storeLine(id: number, line: WireLine, links?: Record<string, string>): boolean {
    const cols = this.options.cols;
    const cells = new Uint32Array(cols * CELL_WORDS);
    for (let col = 0; col < cols; col++) {
      cells[col * CELL_WORDS + 1] = FG_DEFAULT;
      cells[col * CELL_WORDS + 2] = BG_DEFAULT;
    }
    let clusters: Map<number, string> | null = null;
    let rowLinks: Row['links'] = null;
    for (const run of line.runs) {
      const units = runCells(run);
      if (!units) return false;
      const fg = packColor(run.fg, FG_DEFAULT);
      const bg = packColor(run.bg, BG_DEFAULT);
      const flags = packFlags(run.flags);
      let col = run.x;
      for (const [text, width] of units) {
        if (col >= cols) break;
        const base = text.codePointAt(0)!;
        const cluster = text.length > String.fromCodePoint(base).length;
        const idx = col * CELL_WORDS;
        cells[idx] =
          (base & 0x1fffff) |
          (width === 2 ? WIDE_WIDE << 21 : 0) |
          (cluster ? CELL_HAS_CLUSTER : 0);
        cells[idx + 1] = fg;
        cells[idx + 2] = bg;
        cells[idx + 3] = flags;
        if (cluster) (clusters ??= new Map()).set(col, text);
        if (width === 2 && col + 1 < cols) {
          const s = idx + CELL_WORDS;
          cells[s] = WIDE_SPACER << 21;
          cells[s + 1] = fg;
          cells[s + 2] = bg;
          cells[s + 3] = flags;
        }
        col += width;
      }
      if (run.link !== undefined && links) {
        const uri = links[String(run.link)];
        if (uri) (rowLinks ??= []).push({ start: run.x, end: Math.min(col, cols) - 1, uri });
      }
    }
    this.rowsById.set(id, { cells, clusters, links: rowLinks, wrapped: !!line.wrapped });
    this.gen++;
    return true;
  }

  // ---- RenderSource

  snapshot(): Snapshot {
    const { cols, rows } = this.options;
    const top = this.viewTop();
    const dirtyRows = this.allDirty ? new Array(rows).fill(true) : this.dirty.slice();
    const blank = this.blankRow(cols);
    for (let line = 0; line < rows; line++) {
      if (!dirtyRows[line]) continue;
      const row = this.rowsById.get(top + line);
      this.cellBuf.set(row?.cells ?? blank, line * cols * CELL_WORDS);
    }
    if (this.requestRows) this.requestMissing(top);
    this.dirty.fill(false);
    this.allDirty = false;
    const cursorLine = this.liveTop + this.cursor.row - top;
    const inView = cursorLine >= 0 && cursorLine < rows;
    return {
      cols,
      rows,
      cells: this.cellBuf,
      cursorLine: inView ? cursorLine : this.cursor.row,
      cursorCol: this.cursor.col,
      cursorVisible: this.cursor.visible && inView,
      cursorInView: inView,
      cursorShape: this.cursor.shape,
      displayOffset: this.liveTop - top,
      altScreen: this.altScreen,
      selection: this.viewportSelection(),
      dirtyRows,
    };
  }

  /** Ask once for history rows in the viewport + overscan that this view lacks. */
  private requestMissing(top: number): void {
    const rows = this.options.rows;
    const over = this.overscanRows();
    const from = Math.max(this.minTop(), top - over);
    const to = Math.min(this.liveTop, top + rows + over); // live rows come in frames
    let start = -1;
    const flush = (end: number) => {
      if (start >= 0) this.requestRows!(start, end - start);
      start = -1;
    };
    for (let id = from; id < to; id++) {
      const need = !this.rowsById.has(id) && !this.requested.has(id);
      if (need) {
        this.requested.add(id);
        if (start < 0) start = id;
      } else flush(id);
    }
    flush(to);
  }

  private blankCache: Uint32Array | undefined;
  private blankRow(cols: number): Uint32Array {
    if (this.blankCache?.length !== cols * CELL_WORDS) {
      this.blankCache = new Uint32Array(cols * CELL_WORDS);
      for (let c = 0; c < cols; c++) {
        this.blankCache[c * CELL_WORDS + 1] = FG_DEFAULT;
        this.blankCache[c * CELL_WORDS + 2] = BG_DEFAULT;
      }
    }
    return this.blankCache;
  }

  clusterText(line: number, col: number): string | undefined {
    return this.rowsById.get(this.viewTop() + line)?.clusters?.get(col);
  }

  decorations(line: number): RowDecoration[] | undefined {
    return this.decoByRow.get(this.viewTop() + line);
  }

  setCellSize(cellWidth: number, cellHeight: number): void {
    this.options.cellWidth = cellWidth;
    this.options.cellHeight = cellHeight;
  }

  /** The view's grid changed (fit). Live rows are cleared until the VT answers. */
  resize(cols: number, rows: number): void {
    const c = Math.max(2, Math.floor(cols));
    const r = Math.max(2, Math.floor(rows));
    if (c === this.options.cols && r === this.options.rows) return;
    this.allocate(c, r);
    for (const fn of this.resizeListeners) fn(c, r);
    this.emitUpdate();
  }

  // ---- viewport (scrollback is held by the VT; this view keeps a window)

  /** Lines scrolled into history; 0 is the live screen. */
  displayOffset(): number {
    return this.liveTop - this.viewTop();
  }

  /** True while new output keeps this view at the bottom. */
  get following(): boolean {
    return this.follow || this.altScreen;
  }

  /** Bounds for a scrollbar: oldest held-by-VT row, live top, viewport top. */
  scrollRange(): { oldestRowId: number; liveTopRowId: number; topRowId: number; rows: number } {
    return { oldestRowId: this.minTop(), liveTopRowId: this.liveTop, topRowId: this.viewTop(), rows: this.options.rows };
  }

  private setTop(top: number): void {
    const prev = this.viewTop();
    const clamped = Math.min(this.liveTop, Math.max(this.minTop(), Math.round(top)));
    this.follow = clamped >= this.liveTop;
    this.anchorTop = clamped;
    if (this.viewTop() === prev) return;
    this.allDirty = true;
    this.emitUpdate();
  }

  /**
   * Positive scrolls towards history. A view scrolled into history keeps
   * its rows while output continues (it is not pulled to the bottom);
   * reaching the bottom again resumes following.
   */
  scrollLines(delta: number): void {
    if (this.altScreen) return;
    this.setTop(this.viewTop() - Math.trunc(delta));
  }

  scrollToBottom(): void {
    if (this.follow) return;
    this.setTop(this.liveTop);
  }

  /** Bring a row into view: 'nearest' moves only if needed. */
  scrollToRow(rowId: number, align: 'top' | 'center' | 'nearest' = 'nearest'): void {
    if (this.altScreen) return;
    const rows = this.options.rows;
    const top = this.viewTop();
    if (align === 'top') this.setTop(rowId);
    else if (align === 'center') this.setTop(rowId - Math.floor(rows / 2));
    else if (rowId < top) this.setTop(rowId);
    else if (rowId >= top + rows) this.setTop(rowId - rows + 1);
  }

  scrollState(): ScrollState {
    return { follow: this.following, topRowId: this.viewTop() };
  }

  /** Return to a saved position (session switch back). Out-of-range rows clamp. */
  restoreScroll(state: ScrollState): void {
    if (state.follow) this.setTop(this.liveTop);
    else this.setTop(state.topRowId);
  }

  // ---- per-view selection (row id + column)

  private posAt(viewportLine: number, col: number): [number, number] {
    return [this.viewTop() + viewportLine, Math.max(0, Math.min(this.options.cols - 1, col))];
  }

  /**
   * Start a selection at a viewport cell. 'word' (double click) and 'line'
   * (triple click) snap to word / logical-line bounds and keep snapping
   * while extended.
   */
  selectionBegin(viewportLine: number, col: number, kind: SelectionKind = 'simple', _sideRight?: boolean): void {
    const at = this.posAt(viewportLine, col);
    if (kind === 'word' || kind === 'line') {
      const unit = kind === 'word' ? this.wordBounds(at) : this.lineBounds(at[0]);
      this.sel = { anchor: unit[0], head: unit[1], kind, unit };
    } else {
      this.sel = { anchor: at, head: at, kind };
    }
    this.allDirty = true;
    this.emitUpdate();
  }

  selectionUpdate(viewportLine: number, col: number, _sideRight?: boolean): void {
    if (!this.sel) return;
    this.extendTo(this.posAt(viewportLine, col));
  }

  /** Shift-click: move the far end of the selection (from the cursor if none). */
  selectionExtend(viewportLine: number, col: number): void {
    if (!this.sel) {
      const cur = this.cursorPos();
      this.sel = { anchor: cur, head: cur, kind: 'simple' };
    }
    this.extendTo(this.posAt(viewportLine, col));
  }

  private extendTo(at: [number, number]): void {
    const s = this.sel!;
    if (s.unit) {
      const [us, ue] = s.unit;
      const [bs, be] = s.kind === 'word' ? this.wordBounds(at) : this.lineBounds(at[0]);
      if (cmp(at, us) < 0) {
        s.anchor = ue;
        s.head = bs;
      } else {
        s.anchor = us;
        s.head = cmp(be, ue) > 0 ? be : ue;
      }
    } else {
      s.head = at;
    }
    this.allDirty = true;
    this.emitUpdate();
  }

  private cursorPos(): [number, number] {
    return [this.liveTop + this.cursor.row, this.cursor.col];
  }

  selectAll(): void {
    const held = [...this.rowsById.keys()];
    const first = this.oldest ?? (held.length ? Math.min(...held) : this.liveTop);
    const last = this.liveTop + this.options.rows - 1;
    this.sel = { anchor: [first, 0], head: [last, this.options.cols - 1], kind: 'simple' };
    this.allDirty = true;
    this.emitUpdate();
  }

  clearSelection(): void {
    if (!this.sel) return;
    this.sel = null;
    this.allDirty = true;
    this.emitUpdate();
  }

  hasSelection(): boolean {
    return this.sel !== null;
  }

  /** The selection in row-id coordinates (for asking the VT for rows this view lacks). */
  selectionRange(): RowRange | null {
    const o = this.ordered();
    if (!o) return null;
    return { start: { rowId: o.start[0], col: o.start[1] }, end: { rowId: o.end[0], col: o.end[1] }, block: o.isBlock };
  }

  private ordered(): { start: [number, number]; end: [number, number]; isBlock: boolean } | null {
    if (!this.sel) return null;
    const { anchor, head, kind } = this.sel;
    const isBlock = kind === 'block';
    if (isBlock) {
      return {
        start: [Math.min(anchor[0], head[0]), Math.min(anchor[1], head[1])],
        end: [Math.max(anchor[0], head[0]), Math.max(anchor[1], head[1])],
        isBlock,
      };
    }
    return cmp(anchor, head) <= 0 ? { start: anchor, end: head, isBlock } : { start: head, end: anchor, isBlock };
  }

  private viewportSelection(): Selection | null {
    const o = this.ordered();
    if (!o) return null;
    const top = this.viewTop();
    return {
      startLine: o.start[0] - top,
      startCol: o.start[1],
      endLine: o.end[0] - top,
      endCol: o.end[1],
      isBlock: o.isBlock,
    };
  }

  /**
   * Selected text from the rows this view holds. Soft-wrapped rows join
   * without a newline; trailing blanks of each line are dropped.
   */
  getSelection(): string | undefined {
    const o = this.ordered();
    if (!o) return undefined;
    let out = '';
    for (let id = o.start[0]; id <= o.end[0]; id++) {
      const from = id === o.start[0] || o.isBlock ? o.start[1] : 0;
      const to = id === o.end[0] || o.isBlock ? o.end[1] : this.options.cols - 1;
      const row = this.rowsById.get(id);
      const joins = !!row?.wrapped && id < o.end[0] && !o.isBlock;
      const text = row ? this.rowText(row, from, to, !joins) : '';
      out += text;
      if (id < o.end[0] && !joins) out += '\n';
    }
    return out;
  }

  private cellText(row: Row, col: number): string {
    const word = row.cells[col * CELL_WORDS];
    if (((word >>> 21) & 0b11) === WIDE_SPACER) return '';
    const cp = word & 0x1fffff;
    return row.clusters?.get(col) ?? (cp === 0 ? ' ' : String.fromCodePoint(cp));
  }

  private rowText(row: Row, from: number, to: number, trim = true): string {
    let text = '';
    for (let col = from; col <= to && col < this.options.cols; col++) text += this.cellText(row, col);
    return trim ? text.replace(/ +$/, '') : text;
  }

  /** 0 blank, 1 separator, 2 word character. A spacer reads as its wide lead. */
  private charClass(id: number, col: number): number {
    const row = this.rowsById.get(id);
    if (!row) return 0;
    let c = col;
    if (((row.cells[c * CELL_WORDS] >>> 21) & 0b11) === WIDE_SPACER && c > 0) c--;
    const t = this.cellText(row, c);
    if (t === ' ' || t === '') return 0;
    return this.separators.includes(t) ? 1 : 2;
  }

  /** Word (or blank run) at a position, following soft wraps both ways. */
  private wordBounds(at: [number, number]): [[number, number], [number, number]] {
    const cols = this.options.cols;
    const cls = this.charClass(at[0], at[1]);
    if (cls === 1) return [at, at];
    let [sid, sc] = at;
    for (let guard = 0; guard < cols * 8; guard++) {
      let pid = sid;
      let pc = sc - 1;
      if (pc < 0) {
        if (!this.rowsById.get(sid - 1)?.wrapped) break;
        pid = sid - 1;
        pc = cols - 1;
      }
      if (this.charClass(pid, pc) !== cls) break;
      sid = pid;
      sc = pc;
    }
    let [eid, ec] = at;
    for (let guard = 0; guard < cols * 8; guard++) {
      let nid = eid;
      let nc = ec + 1;
      if (nc >= cols) {
        if (!this.rowsById.get(eid)?.wrapped) break;
        nid = eid + 1;
        nc = 0;
      }
      if (this.charClass(nid, nc) !== cls) break;
      eid = nid;
      ec = nc;
    }
    // A wide lead at the end covers its spacer too.
    const er = this.rowsById.get(eid);
    if (er && ec + 1 < cols && ((er.cells[(ec + 1) * CELL_WORDS] >>> 21) & 0b11) === WIDE_SPACER) ec++;
    return [[sid, sc], [eid, ec]];
  }

  /** The logical line (soft-wrapped rows joined) containing a row. */
  private lineBounds(id: number): [[number, number], [number, number]] {
    let s = id;
    while (this.rowsById.get(s - 1)?.wrapped && id - s < 1000) s--;
    let e = id;
    while (this.rowsById.get(e)?.wrapped && this.rowsById.has(e + 1) && e - id < 1000) e++;
    return [[s, 0], [e, this.options.cols - 1]];
  }

  // ---- search highlight (the VT searches; this view only paints the hits)

  /** Paint these hits; `active` is the current one (-1 = none). */
  setSearchMatches(matches: SearchMatch[], active = -1): void {
    this.matches = matches;
    this.activeMatch = active;
    this.rebuildDecorations();
  }

  /** Make hit `index` current; optionally scroll it to the middle. */
  setActiveMatch(index: number, scroll = true): void {
    this.activeMatch = index;
    this.rebuildDecorations();
    const m = this.matches[index];
    if (m && scroll) {
      const top = this.viewTop();
      if (m.startRowId < top || m.startRowId >= top + this.options.rows) this.scrollToRow(m.startRowId, 'center');
    }
  }

  clearSearch(): void {
    this.setSearchMatches([]);
  }

  private rebuildDecorations(): void {
    this.decoByRow.clear();
    const last = this.options.cols - 1;
    this.matches.forEach((m, i) => {
      for (let id = m.startRowId; id <= m.endRowId; id++) {
        const start = id === m.startRowId ? m.startCol : 0;
        const end = id === m.endRowId ? m.endCol : last;
        let list = this.decoByRow.get(id);
        if (!list) this.decoByRow.set(id, (list = []));
        list.push({ start, end, active: i === this.activeMatch });
      }
    });
    this.allDirty = true;
    this.emitUpdate();
  }

  // ---- text and links

  /** Plain text of a viewport row (tests, accessibility). */
  textRow(line: number): string {
    const row = this.rowsById.get(this.viewTop() + line);
    return row ? this.rowText(row, 0, this.options.cols - 1) : '';
  }

  /** Row id at a viewport line. */
  rowIdAt(line: number): number {
    return this.viewTop() + line;
  }

  /** OSC 8 link, else a detected URL, under a viewport cell. */
  linkAt(line: number, col: number): LinkHit | undefined {
    const top = this.viewTop();
    const id = top + line;
    const row = this.rowsById.get(id);
    if (!row) return undefined;
    const osc = row.links?.find((l) => col >= l.start && col <= l.end);
    if (osc) return { uri: osc.uri, kind: 'osc8', line, startCol: osc.start, endLine: line, endCol: osc.end };
    if (!this.detectUrls) return undefined;
    const [[startId]] = this.lineBounds(id);
    const hits = this.urlsOfLine(startId);
    const at: [number, number] = [id, col];
    const hit = hits.find((h) => cmp(at, h.start) >= 0 && cmp(at, h.end) <= 0);
    if (!hit) return undefined;
    return {
      uri: hit.uri,
      kind: 'url',
      line: hit.start[0] - top,
      startCol: hit.start[1],
      endLine: hit.end[0] - top,
      endCol: hit.end[1],
    };
  }

  /** URLs of the logical line starting at `startId`, cached until any row changes. */
  private urlsOfLine(startId: number) {
    const cached = this.urlCache.get(startId);
    if (cached && cached.gen === this.gen) return cached.hits;
    if (this.urlCache.size > 256) this.urlCache.clear();
    const cols = this.options.cols;
    let text = '';
    const pos: Array<[number, number]> = [];
    for (let id = startId; ; id++) {
      const row = this.rowsById.get(id);
      if (!row) break;
      for (let col = 0; col < cols; col++) {
        const t = this.cellText(row, col);
        for (let k = 0; k < t.length; k++) pos.push([id, col]);
        text += t;
      }
      if (!row.wrapped || id - startId > 16) break;
    }
    const hits: Array<{ start: [number, number]; end: [number, number]; uri: string }> = [];
    for (const m of text.matchAll(URL_RE)) {
      let uri = m[0].replace(TRAILING, '');
      // Drop closers that do not close anything inside the URL: "(see https://x.y/a)".
      for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
        while (uri.endsWith(close) && uri.split(open).length < uri.split(close).length) {
          uri = uri.slice(0, -1).replace(TRAILING, '');
        }
      }
      const s = m.index!;
      const e = s + uri.length - 1;
      if (e <= s + 8) continue;
      hits.push({ start: pos[s], end: pos[e], uri });
    }
    this.urlCache.set(startId, { gen: this.gen, hits });
    return hits;
  }

  cursorPosition(): { line: number; col: number; visible: boolean } {
    return { line: this.cursor.row, col: this.cursor.col, visible: this.cursor.visible };
  }

  dispose(): void {
    this.updateListeners.clear();
    this.resyncListeners.clear();
    this.resizeListeners.clear();
    this.rowsById.clear();
  }
}

function cmp(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}
