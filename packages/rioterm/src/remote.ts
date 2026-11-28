// RemoteScreen: a RenderSource mirrored from a VT that runs elsewhere (a
// native VT core behind IPC). It holds no parser: the remote side sends a
// full snapshot once, then damage frames with only the changed rows, and
// this class packs them into the same cell words the wasm core produces,
// so CanvasRenderer and DOMRenderer draw them unchanged.
//
// Rows are addressed by a stable absolute row id that survives scrollback
// eviction; the viewport is a window over row ids. Selection is local to
// this view (row id + column), never shared terminal state.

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
   * Cell width per unit of `text`. Units are code points when the lengths
   * match (0 = joins the previous cell: combining mark, ZWJ, VS16), else
   * grapheme clusters. Widths come from the VT; nothing is re-measured.
   */
  widths: number[];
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
  /** Stable absolute row id. Defaults to topId + y. */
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
  /** Row id of the live screen's top row. Defaults to 0 (ids = y). */
  topId?: number;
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
 * The only place that knows the frame encoding. JSON today; a binary
 * layout replaces this function and nothing else.
 */
export function decodeFrame(data: string | WireFrame): WireFrame {
  return typeof data === 'string' ? (JSON.parse(data) as WireFrame) : data;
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
  if (cps.length === run.widths.length) units = cps;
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

// ---------------------------------------------------------------- screen

export interface RemoteScreenOptions {
  /**
   * Fetch rows [startId, startId + count) of scrollback when the viewport
   * scrolls into rows this view does not hold. Feed the answer to
   * history(). Optional: without it, missing rows render blank.
   */
  requestRows?: (startId: number, count: number) => void;
}

export class RemoteScreen implements RenderSource {
  readonly options: { cols: number; rows: number; cellWidth: number; cellHeight: number };
  /** Frames that could not be decoded into cells (widths/text mismatch). */
  protocolErrors = 0;
  altScreen = false;
  title = '';
  modes: { mouse: boolean; bracketedPaste: boolean } = { mouse: false, bracketedPaste: false };

  private rowsById = new Map<number, Row>();
  private liveTop = 0;
  private offset = 0;
  private seq = -1;
  private cursor: WireCursor = { row: 0, col: 0, visible: true };
  private cellBuf: Uint32Array;
  private dirty: boolean[];
  private allDirty = true;
  private sel: { anchor: [number, number]; head: [number, number]; isBlock: boolean } | null = null;
  private updateListeners = new Set<() => void>();
  private resyncListeners = new Set<() => void>();
  private resizeListeners = new Set<(cols: number, rows: number) => void>();
  private requestRows?: (startId: number, count: number) => void;
  private requested = new Set<number>();

  constructor(cols = 80, rows = 24, options: RemoteScreenOptions = {}) {
    this.options = { cols, rows, cellWidth: 9, cellHeight: 18 };
    this.cellBuf = new Uint32Array(cols * rows * CELL_WORDS);
    this.dirty = new Array(rows).fill(true);
    this.requestRows = options.requestRows;
  }

  // ---- events

  onUpdate(fn: () => void): Disposable {
    this.updateListeners.add(fn);
    return { dispose: () => this.updateListeners.delete(fn) };
  }

  /** A frame was lost (seq gap) or undecodable: ask the VT for a snapshot. */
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
    if (frame.type === 'snapshot') {
      if (frame.cols !== this.options.cols || frame.rows !== this.options.rows) {
        this.allocate(frame.cols, frame.rows);
      }
      this.rowsById.clear();
      this.requested.clear();
      this.offset = 0;
      this.title = frame.title ?? this.title;
      this.allDirty = true;
    } else if (frame.seq !== this.seq + 1) {
      this.resync();
      return false;
    }
    this.seq = frame.seq;
    const top = frame.topId ?? this.liveTop;
    if (top !== this.liveTop) {
      this.liveTop = top;
      this.allDirty = true;
    }
    this.cursor = frame.cursor;
    if (frame.altScreen !== undefined) this.altScreen = frame.altScreen;
    if (frame.modes) this.modes = { ...this.modes, ...frame.modes };
    for (const line of frame.lines) {
      const id = line.id ?? this.liveTop + line.y;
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

  /** Scrollback rows answering requestRows (absolute ids on each line). */
  history(lines: WireLine[], links?: Record<string, string>): void {
    for (const line of lines) {
      const id = line.id ?? line.y;
      this.requested.delete(id);
      if (this.storeLine(id, line, links)) this.markId(id);
      else this.protocolErrors++;
    }
    this.emitUpdate();
  }

  private resync(): void {
    for (const fn of this.resyncListeners) fn();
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

  private viewTop(): number {
    return this.liveTop - this.offset;
  }

  /** Keep the live screen and the scrolled-to window; drop the rest. */
  private evict(): void {
    const rows = this.options.rows;
    const keepFrom = Math.min(this.liveTop, this.viewTop()) - rows;
    const keepTo = this.liveTop + rows;
    if (this.rowsById.size <= rows * 4) return;
    for (const id of this.rowsById.keys()) {
      if (id < keepFrom || id >= keepTo) this.rowsById.delete(id);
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
    return true;
  }

  // ---- RenderSource

  snapshot(): Snapshot {
    const { cols, rows } = this.options;
    const top = this.viewTop();
    const dirtyRows = this.allDirty ? new Array(rows).fill(true) : this.dirty.slice();
    const blank = this.blankRow(cols);
    const missing: number[] = [];
    for (let line = 0; line < rows; line++) {
      if (!dirtyRows[line]) continue;
      const row = this.rowsById.get(top + line);
      if (!row && top + line < this.liveTop) missing.push(top + line);
      this.cellBuf.set(row?.cells ?? blank, line * cols * CELL_WORDS);
    }
    if (missing.length && this.requestRows) this.request(missing);
    this.dirty.fill(false);
    this.allDirty = false;
    return {
      cols,
      rows,
      cells: this.cellBuf,
      cursorLine: this.cursor.row,
      cursorCol: this.cursor.col,
      cursorVisible: this.cursor.visible,
      cursorShape: this.cursor.shape,
      displayOffset: this.offset,
      altScreen: this.altScreen,
      selection: this.viewportSelection(),
      dirtyRows,
    };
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

  private request(ids: number[]): void {
    const fresh = ids.filter((id) => !this.requested.has(id));
    if (!fresh.length) return;
    for (const id of fresh) this.requested.add(id);
    const start = Math.min(...fresh);
    this.requestRows!(start, Math.max(...fresh) - start + 1);
  }

  clusterText(line: number, col: number): string | undefined {
    return this.rowsById.get(this.viewTop() + line)?.clusters?.get(col);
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
    return this.offset;
  }

  /** Positive scrolls towards history. Bounded by the live top row id. */
  scrollLines(delta: number): void {
    const next = Math.max(0, Math.min(this.liveTop, this.offset + Math.trunc(delta)));
    if (next === this.offset) return;
    this.offset = next;
    this.allDirty = true;
    this.emitUpdate();
  }

  // ---- per-view selection (row id + column)

  selectionBegin(viewportLine: number, col: number, _kind?: string, _sideRight?: boolean): void {
    const at: [number, number] = [this.viewTop() + viewportLine, col];
    this.sel = { anchor: at, head: at, isBlock: _kind === 'block' };
    this.allDirty = true;
    this.emitUpdate();
  }

  selectionUpdate(viewportLine: number, col: number, _sideRight?: boolean): void {
    if (!this.sel) return;
    this.sel.head = [this.viewTop() + viewportLine, col];
    this.allDirty = true;
    this.emitUpdate();
  }

  clearSelection(): void {
    if (!this.sel) return;
    this.sel = null;
    this.allDirty = true;
    this.emitUpdate();
  }

  private ordered(): { start: [number, number]; end: [number, number]; isBlock: boolean } | null {
    if (!this.sel) return null;
    const { anchor, head, isBlock } = this.sel;
    const before = anchor[0] < head[0] || (anchor[0] === head[0] && anchor[1] <= head[1]);
    return before ? { start: anchor, end: head, isBlock } : { start: head, end: anchor, isBlock };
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

  /** Selected text from the rows this view holds. */
  getSelection(): string | undefined {
    const o = this.ordered();
    if (!o) return undefined;
    const out: string[] = [];
    for (let id = o.start[0]; id <= o.end[0]; id++) {
      const from = id === o.start[0] || o.isBlock ? o.start[1] : 0;
      const to = id === o.end[0] || o.isBlock ? o.end[1] : this.options.cols - 1;
      const row = this.rowsById.get(id);
      out.push(row ? this.rowText(row, from, to) : '');
      if (row?.wrapped && id < o.end[0] && !o.isBlock) out[out.length - 1] += '\u0000';
    }
    return out.join('\n').replace(/\u0000\n/g, '');
  }

  private rowText(row: Row, from: number, to: number): string {
    let text = '';
    for (let col = from; col <= to && col < this.options.cols; col++) {
      const word = row.cells[col * CELL_WORDS];
      if (((word >>> 21) & 0b11) === WIDE_SPACER) continue;
      const cp = word & 0x1fffff;
      text += row.clusters?.get(col) ?? (cp === 0 ? ' ' : String.fromCodePoint(cp));
    }
    return text.replace(/ +$/, '');
  }

  /** Plain text of a viewport row (tests, accessibility). */
  textRow(line: number): string {
    const row = this.rowsById.get(this.viewTop() + line);
    return row ? this.rowText(row, 0, this.options.cols - 1) : '';
  }

  /** OSC 8 link under a viewport cell, with the run to underline. */
  linkAt(line: number, col: number): { uri: string; startCol: number; endCol: number } | undefined {
    const links = this.rowsById.get(this.viewTop() + line)?.links;
    const hit = links?.find((l) => col >= l.start && col <= l.end);
    return hit ? { uri: hit.uri, startCol: hit.start, endCol: hit.end } : undefined;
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
