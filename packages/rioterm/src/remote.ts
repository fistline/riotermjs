// RemoteScreen: a RenderSource mirrored from a VT that runs elsewhere (a
// native VT core behind IPC). It holds no parser: the remote side sends a
// full snapshot once, then damage frames with only the changed rows, and
// this class packs them into the same cell words the wasm core produces,
// so CanvasRenderer and DOMRenderer draw them unchanged.
//
// Frames are wire v2 (./wire.ts). Rows are addressed by a stable absolute
// row id that survives scrollback eviction, valid within one epoch; the
// viewport is a window over row ids, and the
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
  Tabs,
  WIDE_SPACER,
  WIDE_WIDE,
  type Disposable,
  type RenderSource,
  type RowDecoration,
  type Selection,
  type Snapshot,
} from './cells.js';
import {
  RUN_BOLD,
  RUN_DIM,
  RUN_HIDDEN,
  RUN_INVERSE,
  RUN_ITALIC,
  RUN_STRIKE,
  RUN_UNDERLINE,
  WireError,
  decodeFrame,
  runCells,
  type WireCursor,
  type WireData,
  type WireFrame,
  type WireLine,
  type WireLink,
  type WireMark,
  type WireModes,
} from './wire.js';

// ---------------------------------------------------------------- wire

export * from './wire.js';

export interface Mods {
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
}

export type MouseButton = 'left' | 'middle' | 'right' | 'none';

/** Positive wheel lines = towards history (up). */
export type MouseAction = { kind: 'press' } | { kind: 'release' } | { kind: 'move' } | { kind: 'wheel'; lines: number };

/**
 * View -> VT semantic input: exactly the backend's InputEvent JSON. The VT
 * encodes for the program's modes; the view never builds a sequence.
 */
export type WireInput =
  | { type: 'text'; data: string }
  | {
      type: 'key';
      /** DOM KeyboardEvent.key / .code. */
      key: string;
      code: string;
      mods: Mods;
      action: 'press' | 'repeat' | 'release';
      /** An input method owns the key (never sent by mountRemote). */
      composing?: boolean;
    }
  | {
      type: 'mouse';
      action: MouseAction;
      /** 'none' = motion with no button held. */
      button: MouseButton;
      /** 0-based viewport cell. */
      col: number;
      row: number;
      mods: Mods;
    }
  | { type: 'focus'; focused: boolean }
  | { type: 'paste'; data: string };

// ---------------------------------------------------------------- packing

export const FG_DEFAULT = (COLOR_NAMED << 24) | 256;
export const BG_DEFAULT = (COLOR_NAMED << 24) | 257;

const colorCache = new Map<string, number>();
/** A wire colour ('ansi:N', '#rrggbb', omitted/'default') as a packed cell colour word. */
export function packColor(color: string | undefined, fallback: number): number {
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

/** Wire RUN_* bits as packed StyleFlags. */
export function packFlags(flags = 0): number {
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

interface Row {
  cells: Uint32Array;
  clusters: Map<number, string> | null;
  links: Array<{ start: number; end: number; uri: string }> | null;
  wrapped: boolean;
  mark: WireMark | undefined;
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
  kind: 'osc8' | 'url' | 'host';
  line: number;
  startCol: number;
  endLine: number;
  endCol: number;
  /**
   * What the user sees as the link: an OSC 8 link's cell text (joined across
   * soft wraps where the same target continues), a detected URL's own text,
   * the cells of a host's link (`findLink`).
   * A host compares it with `uri` before opening — the program chooses an
   * OSC 8 target freely, so the text may show a different place.
   */
  text: string;
  /**
   * The address goes on in rows that do not wrap into each other (`joinFullRows`): put together from what the screen
   * shows, not known. A host shows `uri` before it opens it.
   */
  joined?: boolean;
}

/**
 * Rows the VT keeps but this view draws as one line. `start` and `end` are
 * whole logical lines. Only rows above the live screen are ever hidden, so
 * nothing a program can still rewrite is out of sight.
 */
export interface Fold {
  id: number;
  start: number;
  end: number;
  /** Drawn in place of the rows while collapsed. */
  label: string;
  collapsed: boolean;
}

/** A collapsed fold as laid out now. */
interface FoldSpan {
  fold: Fold;
  /** Last hidden row (the fold's end, or the row above the live screen). */
  end: number;
  /** Rows hidden by the folds above this one. */
  before: number;
  row: Row;
}

/** A line as it was before it wrapped. */
interface LogicalLine {
  text: string;
  /** The cell of every UTF-16 unit of `text`: row id and column. */
  pos: Array<[number, number]>;
  /** First and last row. */
  rows: [number, number];
  /** It goes on above or below: further than this view reads, or in a row it does not hold. */
  cut: [above: boolean, below: boolean];
}

interface UrlHit {
  start: [number, number];
  end: [number, number];
  uri: string;
  joined?: boolean;
}

/** Where this view looks; restore it with restoreScroll(). */
export interface ScrollState {
  /** Follows the live bottom (new output keeps it at the bottom). */
  follow: boolean;
  /** Row id at the top of the viewport. */
  topRowId: number;
  /** Epoch the row id belongs to; a state from another epoch restores to the bottom. */
  epoch: number;
}

/**
 * What a view looks at, for the VT to follow through a new width: sent with the resize, it comes back as a
 * {@link ViewPlace} in the new row ids.
 */
export interface ViewMarks {
  /** Epoch the row ids belong to. */
  epoch: number;
  /** First row shown; null: the view follows the live bottom. */
  topRowId: number | null;
  /** The selection; its end is inclusive. */
  sel?: { start: RowPos; end: RowPos; block: boolean };
}

/** VT -> view, ahead of the snapshot of `epoch`: where the marks are now. null: the bottom, no selection. */
export interface ViewPlace {
  type: 'place';
  epoch: number;
  topRowId: number | null;
  sel: { start: RowPos; end: RowPos; block: boolean } | null;
}

export type SelectionKind = 'simple' | 'block' | 'word' | 'line';

/** Rows a selected word or line may take, and how many are asked for at a time. */
const WORD_ROWS = 1000;
const LINE_ROWS = 4000;
const GROW_ROWS = 500;

/** Characters of a fold's label that take two columns (Hangul, CJK, full-width). */
const WIDE_LABEL = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

/**
 * xterm.js's word separators, the shell's `<>|`, and the full-width punctuation and quotes. Not `:`: an address and
 * `a.ts:12:3` are one word. Lines a program draws (tables, frames) separate words whatever a host sets.
 */
export const DEFAULT_WORD_SEPARATORS = " ()[]{}',\"`<>|、。，．：；！？（）［］｛｝「」『』【】〈〉《》〔〕“”‘’";
const DRAWN_LINE = /[\u2500-\u259f]/;
/** Belongs to the sentence when it ends a word. */
const WORD_END = /^[:;,.]$/;

// Scheme URLs. Trailing punctuation and unbalanced closers are trimmed after. CJK and full-width punctuation
// (not the letters 々〆〇), drawn lines (a table), and the arrows and `¬` a program ends a line with are never the address's.
const SCHEME = '(?:https?|ftp|file):\\/\\/';
/** The rest of an address: up to `](` (Markdown's `[address](address)`) or the next address of a list. */
const URL_REST_CHARS = `(?:(?!\\]\\(|[,;]${SCHEME})[^\\s<>"'\`\\u0000\\u00ac\\u2018-\\u201f\\u2026\\u2190-\\u21ff\\u2500-\\u259f\\u3001-\\u3004\\u3008-\\u3020\\u3030\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65])+`;
const URL_RE = new RegExp(SCHEME + URL_REST_CHARS, 'g');
const TRAILING = '.,;:!?|';
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/**
 * What an address goes on with at the start of the next row; and what is no part of it: another address, a shell's
 * prompt, the version that ends an HTTP request's first line.
 */
const URL_REST = new RegExp(`^${URL_REST_CHARS}`);
const URL_START = new RegExp(`^(?:${SCHEME}|HTTP/\\d|[$#%❯➜](?:\\s|$))`);
/** Markdown's emphasis right before an address, in a text shown as it was written. */
const EMPHASIS = /(?:\*+|~~|_+)$/;
/** Characters read to each side for a link. A longer line has none where it is cut: part of an address is another one. */
const LINK_CHARS = 16_384;
/**
 * A Korean particle written onto an address (`https://x.y/490)의`): the Hangul at its end, right after a Latin
 * letter, a digit or a closer. After `/`, `=` or `-` Hangul is the address's own (`…/wiki/한국`), and so is a word
 * that is no particle (`…/wiki/C언어`). An address with Hangul in it ends as it is written: `…/wiki/을지로1가` is a
 * place, not a place and a particle.
 */
const PARTICLE =
  /^([!-~]*[A-Za-z0-9)\]}])(?:을|를|은|는|이|가|에|의|로|와|과|도|만|나|랑|으로|에서|에게|까지|부터|처럼|보다|이나|이랑|하고|(?:이)?(?:라|란|라는|라고|며|고|다)|입니다|인데|에는|에도|에만|에서는|에서도|으로는|로는|까지는|부터는)$/;

/** By index: a pattern such as / +$/ tries every run of blanks inside a long text too. */
function withoutEnd(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return end === text.length ? text : text.slice(0, end);
}

/** An address without the sentence around it: punctuation, a particle, closers of what opened before it ("(see https://x.y/a)"). */
function bareAddress(raw: string): string {
  const text = withoutEnd(withoutEnd(raw, TRAILING).replace(PARTICLE, '$1'), TRAILING);
  const unclosed: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
  for (const c of text) {
    if (c in unclosed) unclosed[c]++;
    else if (c in CLOSERS) unclosed[CLOSERS[c]]--;
  }
  let end = text.length;
  for (; end > 0; end--) {
    const open = CLOSERS[text[end - 1]];
    if (open) {
      if (unclosed[open] >= 0) break;
      unclosed[open]++;
    } else if (end === text.length || !TRAILING.includes(text[end - 1])) break;
  }
  return text.slice(0, end);
}

/** An address without the end of the emphasis it stands in: `**https://x.y/a**`. A `_` is an address's own but at its end. */
function withoutEmphasis(raw: string, before: string, open: () => boolean): string {
  const mark = EMPHASIS.exec(before)?.[0];
  if (!mark) {
    // It may stand around more than the address: `(**See https://x.y/a**)를`. An address may end in `**` itself.
    const at = raw.lastIndexOf('**');
    const after = withoutEnd(raw.slice(at + 2), `${TRAILING})]}`);
    const ends = at > 0 && (after === '' || PARTICLE.test(`a${after}`));
    return ends && open() ? withoutEnd(raw.slice(0, at), '*') : raw;
  }
  if (mark[0] !== '_') return raw.split(mark, 1)[0];
  const text = withoutEnd(raw, TRAILING);
  return text.endsWith(mark) ? text.slice(0, -mark.length) : raw;
}

export interface RemoteScreenOptions {
  /**
   * Fetch rows [startRowId, startRowId + count) of scrollback when the
   * viewport (plus overscan) reaches rows this view does not hold. Feed
   * the answer (a `rows` frame) to apply(). Without it, missing rows
   * render blank.
   */
  requestRows?: (startRowId: number, count: number) => void;
  /** Rows to fetch beyond the viewport on each side. Default: one screen. */
  overscan?: number;
  /** Characters that end a word for double-click selection. */
  wordSeparators?: string;
  /** Detect plain-text URLs for hover/activation (OSC 8 links always work). Default true. */
  detectUrls?: boolean;
  /**
   * An address that fills its row to the last column goes on in the next one, though the program did not wrap it: for
   * a screen whose program wraps its rows itself (tmux). Asked at every look. LinkHit.joined says where it was done.
   */
  joinFullRows?: () => boolean;
  /**
   * A link only the host can tell (a file that exists), asked where the program and `detectUrls` have none: the
   * unwrapped line and a place in it. `end` is excluded. Asked again at every look while the modifier is held, so it
   * answers from what it knows; `refreshLinks()` when it knows more.
   */
  findLink?: (text: string, at: number) => { uri: string; start: number; end: number } | undefined;
}

// ---------------------------------------------------------------- screen

export class RemoteScreen implements RenderSource {
  readonly options: { cols: number; rows: number; cellWidth: number; cellHeight: number };
  /** Frames that could not be decoded (WireError) or packed into cells. */
  protocolErrors = 0;
  altScreen = false;
  title = '';
  modes: WireModes = { mouse: 'none', wheelToProgram: false, bracketedPaste: false, focusEvents: false };

  /** Epoch of the rows held; undefined until the first snapshot. */
  private epochNo: number | undefined;
  private rowsById = new Map<number, Row>();
  private liveTop = 0;
  private oldest: number | undefined;
  private follow = true;
  private anchorTop = 0;
  private seq = -1;
  private cursor: WireCursor = { row: 0, col: 0, visible: true, shape: 'block' };
  private cellBuf: Uint32Array;
  private dirty: boolean[];
  private allDirty = true;
  /**
   * anchor/head are the selection ends. For word/line selections `unit`
   * is the first word/line: extending keeps it whole and snaps the other
   * end to word/line bounds. A pointer's selection runs between edges of
   * cells: `from` is the first one, and with the other on the same edge
   * nothing is selected (`empty`).
   */
  private sel: {
    anchor: [number, number];
    head: [number, number];
    kind: SelectionKind;
    unit?: [[number, number], [number, number]];
    from?: [number, number];
    empty?: boolean;
    /** Rows as they were when the selection was made, of those that have been drawn anew since. */
    before?: Map<number, Row>;
    /** Everything (selectAll), whatever is drawn later. */
    all?: boolean;
    /** A word or a line that goes on in rows this view has not: where the pointer took it and is now, until they came. */
    growing?: { at: [number, number]; to?: [number, number] };
  } | null = null;
  private updateListeners = new Set<() => void>();
  private resyncListeners = new Set<() => void>();
  private resizeListeners = new Set<(cols: number, rows: number) => void>();
  private requestRows?: (startId: number, count: number) => void;
  private requested = new Set<number>();
  private overscan: number | undefined;
  private separators: string;
  private detectUrls: boolean;
  private findLink: RemoteScreenOptions['findLink'];
  private joinFullRows: RemoteScreenOptions['joinFullRows'];
  private paused = false;
  private stale = false;
  private matches: SearchMatch[] = [];
  private activeMatch = -1;
  private decoByRow = new Map<number, RowDecoration[]>();
  private folds: Fold[] = [];
  /** Folds that arrived ahead of the snapshot of their epoch. */
  private nextFolds: { epoch: number; folds: Fold[] } | null = null;
  /** Where this view is in the epoch of the next snapshot. */
  private nextPlace: ViewPlace | null = null;
  /** Folds a search hit opened in this view only, until the search ends. */
  private searchOpened = new Set<number>();
  /** Collapsed folds, in row order. */
  private spans: FoldSpan[] = [];
  /** Bumped on every row store; URL detection caches by it. */
  private gen = 0;
  /** Per row looked at. */
  private urlCache = new Map<number, { gen: number; join: boolean; line: LogicalLine; hits: UrlHit[] }>();

  constructor(cols = 80, rows = 24, options: RemoteScreenOptions = {}) {
    this.options = { cols, rows, cellWidth: 9, cellHeight: 18 };
    this.cellBuf = new Uint32Array(cols * rows * CELL_WORDS);
    this.dirty = new Array(rows).fill(true);
    this.requestRows = options.requestRows;
    this.overscan = options.overscan;
    this.separators = options.wordSeparators ?? DEFAULT_WORD_SEPARATORS;
    this.detectUrls = options.detectUrls ?? true;
    this.findLink = options.findLink;
    this.joinFullRows = options.joinFullRows;
  }

  /** Characters that end a word for double-click / right-click selection. */
  setWordSeparators(separators: string): void {
    this.separators = separators;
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
  /** The size the view asked for last. */
  private asked: [cols: number, rows: number] | undefined;

  onResize(fn: (cols: number, rows: number) => void): Disposable {
    this.resizeListeners.add(fn);
    return { dispose: () => this.resizeListeners.delete(fn) };
  }

  private emitUpdate(): void {
    for (const fn of this.updateListeners) fn();
  }

  // ---- frames

  /**
   * Apply one frame (binary v1, debug JSON or an object). Snapshot and
   * damage frames form the seq chain; `rows` answers go to history().
   * Returns false when the frame was dropped; an undecodable frame
   * (WireError) counts in protocolErrors and asks for a snapshot.
   */
  apply(input: WireData): boolean {
    const frame = this.decode(input);
    if (!frame) {
      this.resync();
      return false;
    }
    if (frame.type === 'rows') return this.history(frame);
    if (this.paused && frame.type === 'damage') {
      // Hidden view (it should have unsubscribed): drop it; resume() asks
      // for a snapshot anyway.
      this.stale = true;
      return false;
    }
    /** The VT followed this view's rows into the new epoch. */
    let placed = false;
    const sameNumbers = frame.epoch === this.epochNo;
    if (frame.type === 'snapshot') {
      if (frame.cols !== this.options.cols || frame.rows !== this.options.rows) {
        this.allocate(frame.cols, frame.rows);
      }
      if (frame.epoch !== this.epochNo) {
        // Rows were renumbered (reflow, alternate screen, clear): anything
        // held by row id points at other text now.
        const place = this.nextPlace?.epoch === frame.epoch ? this.nextPlace : null;
        this.nextPlace = null;
        this.takeSelection(place?.sel ?? null, this.epochNo === undefined);
        // Back at the bottom since it sent its marks (a key was pressed), it stays there.
        const left = this.follow && !this.altScreen && this.epochNo !== undefined;
        placed = !!place && place.topRowId !== null && !left;
        this.follow = !placed;
        this.anchorTop = place?.topRowId ?? 0;
        this.epochNo = frame.epoch;
        this.matches = [];
        this.activeMatch = -1;
        this.decoByRow.clear();
        this.searchOpened.clear();
        this.folds = this.nextFolds?.epoch === frame.epoch ? this.nextFolds.folds : [];
        this.nextFolds = null;
      }
      if (sameNumbers) for (const [id, row] of this.rowsById) this.keepSelected(id, row);
      this.rowsById.clear();
      this.requested.clear();
      this.title = frame.title ?? this.title;
      this.allDirty = true;
      this.stale = false;
    } else if (frame.epoch !== this.epochNo || frame.seq !== this.seq + 1) {
      // A gap, or an epoch this view does not have: only a snapshot helps.
      this.resync();
      return false;
    } else if (frame.title !== undefined) {
      this.title = frame.title;
    }
    this.seq = frame.seq;
    this.oldest = frame.topId - frame.scrollbackLen;
    // The program threw the history away (CSI 3 J) and draws anew: a reader of it is at the bottom now. Where only the
    // oldest rows went, the reader stays at the first of those that are left.
    if (sameNumbers && this.oldest >= this.liveTop && this.anchorTop < this.oldest) this.follow = true;
    const prevView = this.viewTop();
    const liveMoved = this.liveTop !== frame.topId;
    this.liveTop = frame.topId;
    this.cursor = frame.cursor;
    if (frame.altScreen !== this.altScreen) {
      // The alternate screen numbers its rows on its own (the VT bumps the
      // epoch, so this arrives as a snapshot); forget rows both ways.
      this.altScreen = frame.altScreen;
      this.rowsById.clear();
      this.requested.clear();
      if (!placed) this.follow = true;
      this.allDirty = true;
    }
    // A taller screen takes rows back from the scrollback: a reader of those is at the bottom now.
    if (frame.type === 'snapshot' && this.anchorTop >= this.liveTop) this.follow = true;
    this.modes = frame.modes;
    // Rows leaving the live screen join the fold they belong to.
    if (frame.type === 'snapshot' || (liveMoved && this.folds.length > 0)) this.layoutFolds();
    // Only a following view moves with the live screen; a reader stays put.
    if (this.viewTop() !== prevView) this.allDirty = true;
    const links = linkTable(frame.links);
    for (const line of frame.lines) {
      if (!this.storeLine(line.id, line, links)) {
        this.protocolErrors++;
        this.resync();
        return false;
      }
      this.markId(line.id);
    }
    this.evict();
    this.emitUpdate();
    return true;
  }

  /**
   * Scrollback rows answering requestRows: a `rows` frame (any form
   * apply() takes). Outside the seq chain; dropped when it comes from
   * another epoch than the rows this view holds.
   */
  history(input: WireData): boolean {
    const frame = this.decode(input);
    if (!frame || frame.type !== 'rows' || frame.epoch !== this.epochNo) return false;
    const links = linkTable(frame.links);
    for (const line of frame.lines) {
      this.requested.delete(line.id);
      if (this.storeLine(line.id, line, links)) this.markId(line.id);
      else this.protocolErrors++;
    }
    this.growSelection();
    this.emitUpdate();
    return true;
  }

  private decode(input: WireData): WireFrame | undefined {
    try {
      return decodeFrame(input);
    } catch (e) {
      if (!(e instanceof WireError)) throw e;
      this.protocolErrors++;
      return undefined;
    }
  }

  /** What this view looks at, to send along with a resize; undefined before the first snapshot. */
  marks(): ViewMarks | undefined {
    if (this.epochNo === undefined) return undefined;
    const range = this.selectionRange();
    return {
      epoch: this.epochNo,
      topRowId: this.following ? null : this.viewTop(),
      ...(range ? { sel: { start: range.start, end: range.end, block: !!range.block } } : {}),
    };
  }

  /**
   * Where the VT put this view's marks. It belongs to the snapshot of its epoch, which follows it; for the epoch this
   * view already has, its own place is the newer one.
   */
  place(place: ViewPlace): void {
    if (place.epoch !== this.epochNo) this.nextPlace = place;
  }

  /**
   * What comes next is another session: whatever number its epoch has, nothing this view holds by row id is of it. The
   * rows stay on show until its first snapshot.
   */
  forget(): void {
    this.epochNo = undefined;
    this.nextPlace = this.nextFolds = null;
    this.sel = null;
    this.folds = [];
    this.layoutFolds();
    this.allDirty = true;
    this.emitUpdate();
  }

  /** The selection in the rows of a new epoch. One given up since the marks were sent does not come back. */
  private takeSelection(sel: ViewPlace['sel'], fresh: boolean): void {
    const old = this.sel;
    this.sel = null;
    if (!sel || ((!old || old.empty) && !fresh)) return;
    const start: [number, number] = [sel.start.rowId, sel.start.col];
    const end: [number, number] = [sel.end.rowId, sel.end.col];
    const back = !!old && cmp(old.head, old.anchor) < 0;
    // A block goes up or down and left or right on its own: any corner may be the one that stays.
    const left = sel.block ? !!old && old.head[1] < old.anchor[1] : back;
    const [first, last] = [back ? end : start, back ? start : end];
    const [near, far] = [left ? end : start, left ? start : end];
    this.sel = { anchor: [first[0], near[1]], head: [last[0], far[1]], kind: sel.block ? 'block' : 'simple', all: old?.all };
  }

  /** Epoch of the rows this view holds (-1 before the first snapshot). */
  get epoch(): number {
    return this.epochNo ?? -1;
  }

  /** OSC 133 mark of a held row. */
  rowMark(rowId: number): WireMark | undefined {
    return this.rowsById.get(rowId)?.mark;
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
    this.layoutFolds(); // labels are laid out for the width
    this.allDirty = true;
  }

  private markId(id: number): void {
    const line = this.lineOf(id);
    if (line >= 0 && line < this.options.rows) this.dirty[line] = true;
  }

  private minTop(): number {
    return this.altScreen ? this.liveTop : (this.oldest ?? 0);
  }

  private viewTop(): number {
    if (this.follow || this.altScreen) return this.liveTop;
    const top = Math.min(this.liveTop, Math.max(this.minTop(), this.anchorTop));
    return this.spanAt(top)?.fold.start ?? top;
  }

  // ---- folds
  //
  // A row's place counts the visible rows up to it: its id less the rows
  // hidden above it. The viewport is a window over places; without folds a
  // place is the id itself.

  /**
   * The folds of `epoch`, replacing the ones held. For an epoch this view has
   * not reached they wait for its snapshot.
   */
  setFolds(epoch: number, folds: Fold[]): void {
    const sorted = [...folds].sort((a, b) => a.start - b.start);
    if (epoch !== this.epochNo) {
      this.nextFolds = { epoch, folds: sorted };
      return;
    }
    this.folds = sorted;
    this.layoutFolds();
    this.emitUpdate();
  }

  private layoutFolds(): void {
    const had = this.spans.length > 0;
    this.spans = [];
    let before = 0;
    for (const fold of this.altScreen ? [] : this.folds) {
      const end = Math.min(fold.end, this.liveTop - 1);
      if (!fold.collapsed || end <= fold.start || this.searchOpened.has(fold.id)) continue;
      this.spans.push({ fold, end, before, row: this.labelRow(fold.label) });
      before += end - fold.start;
    }
    if (had || this.spans.length > 0) this.allDirty = true;
  }

  private labelRow(label: string): Row {
    const widths = [...label].map((c) => (WIDE_LABEL.test(c) ? 2 : 1));
    const line: WireLine = { y: 0, id: 0, runs: [{ x: 0, text: label, widths, flags: RUN_DIM }] };
    return this.buildRow(line, null)!;
  }

  /** The last span starting at or above a row. */
  private spanBefore(key: number, of: (s: FoldSpan) => number): FoldSpan | undefined {
    let lo = 0;
    let hi = this.spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (of(this.spans[mid]) <= key) lo = mid + 1;
      else hi = mid;
    }
    return this.spans[lo - 1];
  }

  /** The collapsed fold a row belongs to. */
  private spanAt(id: number): FoldSpan | undefined {
    const span = this.spanBefore(id, (s) => s.fold.start);
    return span && id <= span.end ? span : undefined;
  }

  /** A hidden row is where its fold's line is. */
  private placeOf(id: number): number {
    const span = this.spanBefore(id, (s) => s.fold.start);
    if (!span) return id;
    if (id <= span.end) return span.fold.start - span.before;
    return id - span.before - (span.end - span.fold.start);
  }

  private idAtPlace(place: number): number {
    const span = this.spanBefore(place, (s) => s.fold.start - s.before);
    if (!span) return place;
    if (place === span.fold.start - span.before) return span.fold.start;
    return place + span.before + (span.end - span.fold.start);
  }

  /** Viewport line of a row (may be outside the viewport). */
  lineOf(id: number): number {
    return this.placeOf(id) - this.placeOf(this.viewTop());
  }

  /** What a viewport line draws: a row, or a collapsed fold's line. */
  private rowAt(line: number): Row | undefined {
    const id = this.rowIdAt(line);
    return this.spanAt(id)?.row ?? this.rowsById.get(id);
  }

  /** The collapsed fold drawn on a viewport line. */
  foldLineAt(line: number): Fold | undefined {
    return this.spanAt(this.rowIdAt(line))?.fold;
  }

  /** The fold a viewport line belongs to, collapsed or open. */
  foldAt(line: number): Fold | undefined {
    const id = this.rowIdAt(line);
    return this.altScreen ? undefined : this.folds.find((f) => id >= f.start && id <= f.end);
  }

  /** Line of the live screen shown on a viewport line; undefined for scrollback. */
  liveLineAt(line: number): number | undefined {
    const live = this.rowIdAt(line) - this.liveTop;
    return live >= 0 ? live : undefined;
  }

  private overscanRows(): number {
    return this.overscan ?? this.options.rows;
  }

  /** Keep the live screen and the scrolled-to window (+ overscan); drop the rest. */
  private evict(): void {
    const rows = this.options.rows;
    const margin = this.overscanRows() + rows;
    const view = this.placeOf(this.viewTop());
    if (this.rowsById.size <= rows * 4 + margin * 2) return;
    const unit = this.sel?.growing && this.sel.unit;
    for (const id of this.rowsById.keys()) {
      if (unit && id >= unit[0][0] && id <= unit[1][0]) continue;
      const nearLive = id >= this.liveTop - rows && id < this.liveTop + rows;
      const place = this.placeOf(id);
      const nearView = place >= view - margin && place < view + rows + margin && !this.spanAt(id);
      if (!nearLive && !nearView) this.rowsById.delete(id);
    }
  }

  private storeLine(id: number, line: WireLine, links: Map<number, string> | null): boolean {
    const row = this.buildRow(line, links);
    if (!row) return false;
    const before = this.sel && this.rowsById.get(id);
    if (before) this.keepSelected(id, before);
    this.rowsById.set(id, row);
    this.gen++;
    return true;
  }

  private buildRow(line: WireLine, links: Map<number, string> | null): Row | null {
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
      if (!units) return null;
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
      if (run.link && links) {
        const uri = links.get(run.link);
        if (uri) (rowLinks ??= []).push({ start: run.x, end: Math.min(col, cols) - 1, uri });
      }
    }
    return { cells, clusters, links: rowLinks, wrapped: !!line.wrapped, mark: line.mark };
  }

  // ---- RenderSource

  snapshot(): Snapshot {
    const { cols, rows } = this.options;
    const dirtyRows = this.allDirty ? new Array(rows).fill(true) : this.dirty.slice();
    const blank = this.blankRow(cols);
    for (let line = 0; line < rows; line++) {
      if (!dirtyRows[line]) continue;
      const row = this.rowAt(line);
      this.cellBuf.set(row?.cells ?? blank, line * cols * CELL_WORDS);
    }
    if (this.requestRows) this.requestMissing();
    this.dirty.fill(false);
    this.allDirty = false;
    const cursorLine = this.lineOf(this.liveTop + this.cursor.row);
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
      cursorBlinking: this.cursor.blinking ?? false,
      displayOffset: this.displayOffset(),
      altScreen: this.altScreen,
      selection: this.viewportSelection(),
      dirtyRows,
    };
  }

  /** Ask once for history rows in the viewport + overscan that this view lacks. */
  private requestMissing(): void {
    const top = this.placeOf(this.viewTop());
    const rows = this.options.rows;
    const over = this.overscanRows();
    const from = Math.max(this.placeOf(this.minTop()), top - over);
    const to = Math.min(this.placeOf(this.liveTop), top + rows + over); // live rows come in frames
    let start = -1;
    let next = -1;
    const flush = () => {
      if (start >= 0) this.requestRows!(start, next - start);
      start = -1;
    };
    for (let place = from; place < to; place++) {
      const id = this.idAtPlace(place);
      if (this.rowsById.has(id) || this.requested.has(id) || this.spanAt(id)) {
        flush();
        continue;
      }
      if (id !== next) flush(); // rows hidden in between
      this.requested.add(id);
      if (start < 0) start = id;
      next = id + 1;
    }
    flush();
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
    return this.rowAt(line)?.clusters?.get(col);
  }

  decorations(line: number): RowDecoration[] | undefined {
    const id = this.rowIdAt(line);
    return this.spanAt(id) ? undefined : this.decoByRow.get(id);
  }

  setCellSize(cellWidth: number, cellHeight: number): void {
    this.options.cellWidth = cellWidth;
    this.options.cellHeight = cellHeight;
  }

  /**
   * The view's grid changed (fit). Live rows are cleared until the VT answers.
   * Frames of the former size may still come and set the grid back, so the
   * size asked for last counts too: without it, going back to that former
   * size would ask for nothing, and the VT would keep the other one.
   */
  resize(cols: number, rows: number): void {
    const c = Math.max(2, Math.floor(cols));
    const r = Math.max(2, Math.floor(rows));
    const same = c === this.options.cols && r === this.options.rows;
    if (same && (!this.asked || (this.asked[0] === c && this.asked[1] === r))) return;
    this.asked = [c, r];
    if (!same) this.allocate(c, r);
    for (const fn of this.resizeListeners) fn(c, r);
    if (!same) this.emitUpdate();
  }

  // ---- viewport (scrollback is held by the VT; this view keeps a window)

  /** Lines scrolled into history; 0 is the live screen. */
  displayOffset(): number {
    return this.placeOf(this.liveTop) - this.placeOf(this.viewTop());
  }

  /** True while new output keeps this view at the bottom. */
  get following(): boolean {
    return this.follow || this.altScreen;
  }

  /** Bounds for a scrollbar: oldest held-by-VT row, live top, viewport top. */
  scrollRange(): { oldestRowId: number; liveTopRowId: number; topRowId: number; rows: number } {
    return { oldestRowId: this.minTop(), liveTopRowId: this.liveTop, topRowId: this.viewTop(), rows: this.options.rows };
  }

  /** The same in visible lines (a collapsed fold is one): lines above the live screen, and above the viewport. */
  scrollLinesRange(): { history: number; top: number; rows: number } {
    const oldest = this.placeOf(this.minTop());
    return {
      history: this.placeOf(this.liveTop) - oldest,
      top: this.placeOf(this.viewTop()) - oldest,
      rows: this.options.rows,
    };
  }

  /** Put this many visible lines of scrollback above the viewport. */
  scrollToLine(top: number): void {
    if (!this.altScreen) this.setTop(this.placeOf(this.minTop()) + top);
  }

  /** `top` is a place (see "folds"). */
  private setTop(top: number): void {
    const prev = this.viewTop();
    const live = this.placeOf(this.liveTop);
    const clamped = Math.min(live, Math.max(this.placeOf(this.minTop()), Math.round(top)));
    this.follow = clamped >= live;
    this.anchorTop = this.idAtPlace(clamped);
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
    this.setTop(this.placeOf(this.viewTop()) - Math.trunc(delta));
  }

  scrollToBottom(): void {
    if (this.follow) return;
    this.setTop(this.placeOf(this.liveTop));
  }

  /** Bring a row into view: 'nearest' moves only if needed. */
  scrollToRow(rowId: number, align: 'top' | 'center' | 'nearest' = 'nearest'): void {
    if (this.altScreen) return;
    const rows = this.options.rows;
    const top = this.placeOf(this.viewTop());
    const place = this.placeOf(rowId);
    if (align === 'top') this.setTop(place);
    else if (align === 'center') this.setTop(place - Math.floor(rows / 2));
    else if (place < top) this.setTop(place);
    else if (place >= top + rows) this.setTop(place - rows + 1);
  }

  scrollState(): ScrollState {
    return { follow: this.following, topRowId: this.viewTop(), epoch: this.epoch };
  }

  /**
   * Return to a saved position (session switch back). Out-of-range rows
   * clamp; a state from another epoch (rows renumbered) goes to the bottom.
   */
  restoreScroll(state: ScrollState): void {
    if (state.follow || state.epoch !== this.epoch) this.setTop(this.placeOf(this.liveTop));
    else this.setTop(this.placeOf(state.topRowId));
  }

  // ---- per-view selection (row id + column)

  private posAt(viewportLine: number, col: number): [number, number] {
    return [this.rowIdAt(viewportLine), Math.max(0, Math.min(this.options.cols - 1, col))];
  }

  /**
   * Start a selection at a viewport cell. 'word' (double click) and 'line'
   * (triple click) snap to word / logical-line bounds and keep snapping
   * while extended. With `sideRight` (the pointer is in the right half of
   * the cell) the selection starts at the nearer edge of the cell and is
   * empty until it is extended past the middle of one; without it the cell
   * itself is the start.
   */
  selectionBegin(viewportLine: number, col: number, kind: SelectionKind = 'simple', sideRight?: boolean): void {
    this.selectionBeginAt(...this.posAt(viewportLine, col), kind, sideRight);
  }

  /** selectionBegin at a row id: the row may have scrolled since the press. */
  selectionBeginAt(rowId: number, col: number, kind: SelectionKind = 'simple', sideRight?: boolean): void {
    const at: [number, number] = [rowId, col];
    if (kind === 'word' || kind === 'line') {
      const unit = kind === 'word' ? this.wordBounds(at) : this.lineBounds(at[0]);
      this.sel = { anchor: unit[0], head: unit[1], kind, unit, growing: { at } };
      this.askToGrow();
    } else {
      this.sel = { anchor: at, head: at, kind };
      if (sideRight !== undefined) Object.assign(this.sel, { from: this.edgeOf(at, sideRight), empty: true });
    }
    this.allDirty = true;
    this.emitUpdate();
  }

  selectionUpdate(viewportLine: number, col: number, sideRight?: boolean): void {
    if (!this.sel) return;
    this.extendTo(this.posAt(viewportLine, col), sideRight);
  }

  /** Shift-click: move the far end of the selection (from the cursor if none). */
  selectionExtend(viewportLine: number, col: number, sideRight?: boolean): void {
    if (!this.sel) {
      const cur = this.cursorPos();
      this.sel = { anchor: cur, head: cur, kind: 'simple' };
    }
    this.extendTo(this.posAt(viewportLine, col), sideRight);
  }

  /** The edge a pointer in a cell is nearer to: the column right of it. A wide character has its middle between its cells. */
  private edgeOf([id, col]: [number, number], sideRight: boolean): [number, number] {
    const wide = ((this.rowsById.get(id)?.cells[col * CELL_WORDS] ?? 0) >>> 21) & 0b11;
    const right = wide === WIDE_WIDE ? false : wide === WIDE_SPACER ? true : sideRight;
    return [id, right ? col + 1 : col];
  }

  /** Select the cells between the first edge and `to`. */
  private selectBetween(to: [number, number]): void {
    const s = this.sel!;
    const block = s.kind === 'block';
    const onward = block ? s.anchor[1] <= s.head[1] : cmp(s.anchor, s.head) <= 0;
    s.from ??= onward ? s.anchor : [s.anchor[0], s.anchor[1] + 1];
    const from = s.from;
    if (block) {
      const back = to[1] < from[1];
      s.anchor = [from[0], back ? from[1] - 1 : from[1]];
      s.head = [to[0], back ? to[1] : to[1] - 1];
      s.empty = from[1] === to[1];
      return;
    }
    const cols = this.options.cols;
    const after = ([id, edge]: [number, number]): [number, number] => (edge >= cols ? [id + 1, 0] : [id, edge]);
    const before = ([id, edge]: [number, number]): [number, number] => (edge <= 0 ? [id - 1, cols - 1] : [id, edge - 1]);
    const back = cmp(to, from) < 0;
    s.anchor = back ? before(from) : after(from);
    s.head = back ? after(to) : before(to);
    // Between the end of a row and the start of the next there is no cell.
    s.empty = back ? cmp(s.head, s.anchor) > 0 : cmp(s.anchor, s.head) > 0;
  }

  private extendTo(at: [number, number], sideRight?: boolean): void {
    const s = this.sel!;
    s.before = undefined;
    s.all = false;
    if (s.growing) s.growing.to = at;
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
    } else if (sideRight === undefined) {
      s.head = at;
      s.empty = false;
    } else {
      this.selectBetween(this.edgeOf(at, sideRight));
    }
    this.allDirty = true;
    this.emitUpdate();
  }

  /** The selected word or line goes on in rows that are still to come. */
  get selectionGrows(): boolean {
    return !!this.sel?.growing;
  }

  /** Ask for the rows a selected word or line goes on in, some at a time. */
  private askToGrow(): void {
    const s = this.sel!;
    const [first, last] = s.unit!;
    const most = s.kind === 'word' ? WORD_ROWS : LINE_ROWS;
    const ask = (from: number, to: number) => {
      for (let id = from; id < to; id++) this.requested.add(id);
      this.requestRows!(from, to - from);
    };
    // Whether the row above goes on in this one is known when it is here.
    const above = first[1] === 0 && first[0] > this.minTop() && !this.rowsById.has(first[0] - 1);
    const end = this.options.cols - 1 - this.wrapGap(last[0]);
    const below = last[1] >= end && !!this.rowsById.get(last[0])?.wrapped && !this.rowsById.has(last[0] + 1);
    if (!this.requestRows || this.altScreen || !(above || below) || last[0] - first[0] >= most) {
      s.growing = undefined;
      return;
    }
    if (above && !this.requested.has(first[0] - 1)) ask(Math.max(this.minTop(), first[0] - GROW_ROWS), first[0]);
    if (below && !this.requested.has(last[0] + 1)) ask(last[0] + 1, Math.min(this.liveTop, last[0] + 1 + GROW_ROWS));
  }

  /** Rows came: the word or the line that goes on in them takes them. */
  private growSelection(): void {
    const s = this.sel;
    if (!s?.growing) return;
    const { at, to } = s.growing;
    s.unit = s.kind === 'word' ? this.wordBounds(at) : this.lineBounds(at[0]);
    [s.anchor, s.head] = s.unit;
    this.askToGrow();
    if (to) this.extendTo(to);
    this.allDirty = true;
  }

  /** A row is drawn anew: under a selection the first one that goes is what a person selected. */
  private keepSelected(id: number, row: Row): void {
    const o = this.sel?.all ? null : this.ordered();
    if (o && id >= o.start[0] && id <= o.end[0] && !this.sel!.before?.has(id)) (this.sel!.before ??= new Map()).set(id, row);
  }

  /** What a person selected is not there any more: other text has been drawn in its place. */
  selectionChanged(): boolean {
    const before = this.sel?.before;
    const o = before && this.ordered();
    if (!o) return false;
    for (const [id, row] of before) {
      const from = id === o.start[0] || o.isBlock ? o.start[1] : 0;
      const to = id === o.end[0] || o.isBlock ? o.end[1] : this.options.cols - 1;
      const now = this.rowsById.get(id);
      if (now && this.rowText(now, from, to) !== this.rowText(row, from, to)) return true;
    }
    return false;
  }

  private cursorPos(): [number, number] {
    return [this.liveTop + this.cursor.row, this.cursor.col];
  }

  selectAll(): void {
    const held = [...this.rowsById.keys()];
    const first = this.oldest ?? (held.length ? Math.min(...held) : this.liveTop);
    const last = this.liveTop + this.options.rows - 1;
    this.sel = { anchor: [first, 0], head: [last, this.options.cols - 1], kind: 'simple', all: true };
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
    return this.sel !== null && !this.sel.empty;
  }

  /** The selection in row-id coordinates (for asking the VT for rows this view lacks). */
  selectionRange(): RowRange | null {
    const o = this.ordered();
    if (!o) return null;
    return { start: { rowId: o.start[0], col: o.start[1] }, end: { rowId: o.end[0], col: o.end[1] }, block: o.isBlock };
  }

  /** Is a viewport cell inside the selection? */
  selectionContains(line: number, col: number): boolean {
    const o = this.ordered();
    if (!o) return false;
    const at = this.posAt(line, col);
    if (o.isBlock && (col < o.start[1] || col > o.end[1])) return false;
    return o.isBlock ? at[0] >= o.start[0] && at[0] <= o.end[0] : cmp(at, o.start) >= 0 && cmp(at, o.end) <= 0;
  }

  /**
   * This view holds every selected row, so getSelection() is the whole text.
   * Otherwise ask the VT for selectionRange().
   */
  selectionHeld(): boolean {
    const o = this.ordered();
    if (!o) return true;
    if (o.end[0] - o.start[0] >= this.rowsById.size) return false;
    for (let id = o.start[0]; id <= o.end[0]; id++) if (!this.rowsById.has(id)) return false;
    return true;
  }

  /** The selection, first end first. An end on a collapsed fold takes the whole fold. */
  private ordered(): { start: [number, number]; end: [number, number]; isBlock: boolean } | null {
    const o = this.orderedEnds();
    if (!o || this.spans.length === 0) return o;
    const first = this.spanAt(o.start[0]);
    const last = this.spanAt(o.end[0]);
    return {
      start: first ? [first.fold.start, o.isBlock ? o.start[1] : 0] : o.start,
      end: last ? [last.end, o.isBlock ? o.end[1] : this.options.cols - 1] : o.end,
      isBlock: o.isBlock,
    };
  }

  private orderedEnds(): { start: [number, number]; end: [number, number]; isBlock: boolean } | null {
    if (!this.sel || this.sel.empty) return null;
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
    return {
      startLine: this.lineOf(o.start[0]),
      startCol: o.start[1],
      endLine: this.lineOf(o.end[0]),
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
    const cols = this.options.cols;
    const columns = o.isBlock || this.altScreen;
    let tabs = new Tabs();
    // Where its tabs stand depends on the rows of the line above it. Its first row may be out of the view by now.
    const head = this.rowsById.get(o.start[0]);
    if (head && !columns) {
      let first = o.start[0];
      while (this.rowsById.get(first - 1)?.wrapped) first--;
      for (let id = first; id < o.start[0]; id++) {
        const gap = this.wrapGap(id);
        this.rowText(this.rowsById.get(id)!, 0, cols - 1 - gap, false, false, tabs);
        tabs.wrap(cols, gap);
      }
      if (o.start[1] > 0) this.rowText(head, 0, o.start[1] - 1, false, false, tabs);
      tabs.passed = 0;
    }
    for (let id = o.start[0]; id <= o.end[0]; id++) {
      const from = id === o.start[0] || o.isBlock ? o.start[1] : 0;
      const to = id === o.end[0] || o.isBlock ? o.end[1] : cols - 1;
      const row = this.rowsById.get(id);
      const joins = !!row?.wrapped && id < o.end[0] && !o.isBlock;
      const gap = joins ? this.wrapGap(id) : 0;
      out += row ? this.rowText(row, from, to - gap, !joins, columns, tabs) : '';
      if (joins) out += tabs.wrap(cols, gap);
      else tabs = new Tabs();
      if (id < o.end[0] && !joins) out += '\n';
    }
    return out;
  }

  /**
   * 1 when the last column of a wrapped row is no text: a two-column character did not fit there and
   * went to the next row. A blank the program wrote is in the row's runs (a space); this one is not.
   */
  private wrapGap(id: number): 0 | 1 {
    const last = this.rowsById.get(id)?.cells[(this.options.cols - 1) * CELL_WORDS];
    const next = this.rowsById.get(id + 1)?.cells[0];
    return next !== undefined && (last! & 0x1fffff) === 0 && ((last! >>> 21) & 0b11) !== WIDE_SPACER &&
      ((next >>> 21) & 0b11) === WIDE_WIDE ? 1 : 0;
  }

  private cellText(row: Row, col: number): string {
    const word = row.cells[col * CELL_WORDS];
    if (((word >>> 21) & 0b11) === WIDE_SPACER) return '';
    const cp = word & 0x1fffff;
    return row.clusters?.get(col) ?? (cp === 0 ? ' ' : String.fromCodePoint(cp));
  }

  /**
   * A tab takes the blanks it passed with it. With `columns` it is a blank as they are: in a block, and on the alternate
   * screen, whose programs write a text's tabs as blanks and move over blanks with tabs.
   */
  private rowText(row: Row, from: number, to: number, trim = true, columns = this.altScreen, tabs = new Tabs()): string {
    let text = '';
    for (let col = from; col <= to && col < this.options.cols; col++) {
      const t = this.cellText(row, col);
      if (columns) text += t === '\t' ? ' ' : t;
      else if (!tabs.took(t, col)) text += t;
    }
    return trim ? withoutEnd(text, ' ') : text;
  }

  /** The second cell of a wide character. */
  private isSpacer(id: number, col: number): boolean {
    const row = this.rowsById.get(id);
    return !!row && col > 0 && col < this.options.cols && ((row.cells[col * CELL_WORDS] >>> 21) & 0b11) === WIDE_SPACER;
  }

  /** 0 blank, 1 separator, 2 word character. A spacer reads as its wide lead. */
  private charClass(id: number, col: number): number {
    const row = this.rowsById.get(id);
    if (!row) return 0;
    const t = this.cellText(row, this.isSpacer(id, col) ? col - 1 : col);
    if (t === ' ' || t === '\t' || t === '') return 0;
    return this.separators.includes(t) || DRAWN_LINE.test(t) ? 1 : 2;
  }

  /** Word (or blank run) at a position, following soft wraps both ways. */
  private wordBounds(at: [number, number]): [[number, number], [number, number]] {
    const cols = this.options.cols;
    if (this.isSpacer(at[0], at[1])) at = [at[0], at[1] - 1];
    const cls = this.charClass(at[0], at[1]);
    // A separator is alone.
    const reach = cls === 1 ? 0 : cols * (cls === 2 ? WORD_ROWS : 8);
    let [sid, sc] = at;
    for (let guard = 0; guard < reach; guard++) {
      let pid = sid;
      let pc = sc - 1;
      if (pc < 0) {
        if (!this.rowsById.get(sid - 1)?.wrapped) break;
        pid = sid - 1;
        pc = cols - 1 - this.wrapGap(pid);
      }
      if (this.charClass(pid, pc) !== cls) break;
      sid = pid;
      sc = pc;
    }
    let [eid, ec] = at;
    for (let guard = 0; guard < reach; guard++) {
      let nid = eid;
      let nc = ec + 1;
      const wrapped = !!this.rowsById.get(eid)?.wrapped;
      if (nc >= (wrapped ? cols - this.wrapGap(eid) : cols)) {
        if (!wrapped) break;
        nid = eid + 1;
        nc = 0;
      }
      if (this.charClass(nid, nc) !== cls) break;
      eid = nid;
      ec = nc;
    }
    if (cls === 2) [eid, ec] = this.withoutSentence(at, [eid, ec]);
    // A wide lead at the end covers its spacer too.
    if (this.isSpacer(eid, ec + 1)) ec++;
    return [[sid, sc], [eid, ec]];
  }

  /** The end of a word before the punctuation after it, unless the pointer is on that. `..` is a name of its own. */
  private withoutSentence(at: [number, number], end: [number, number]): [number, number] {
    let [id, col] = end;
    const text = () => this.cellText(this.rowsById.get(id)!, col);
    while (WORD_END.test(text())) {
      if (cmp([id, col], at) <= 0) return end;
      if (--col < 0) [id, col] = [id - 1, this.options.cols - 1];
    }
    return text() === '/' ? end : [id, col];
  }

  /** The logical line (soft-wrapped rows joined) containing a row. */
  private lineBounds(id: number): [[number, number], [number, number]] {
    let s = id;
    while (this.rowsById.get(s - 1)?.wrapped && id - s < LINE_ROWS) s--;
    let e = id;
    while (this.rowsById.get(e)?.wrapped && this.rowsById.has(e + 1) && e - id < LINE_ROWS) e++;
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
  setActiveMatch(index: number, scroll = true, covered = 0): void {
    this.activeMatch = index;
    this.rebuildDecorations();
    const m = this.matches[index];
    if (!m) return;
    const hiding = [this.spanAt(m.startRowId), this.spanAt(m.endRowId)].filter((s) => s !== undefined);
    if (hiding.length > 0) {
      for (const s of hiding) this.searchOpened.add(s.fold.id);
      this.layoutFolds();
      this.emitUpdate();
    }
    if (scroll) {
      const line = this.lineOf(m.startRowId);
      if (line < covered || line >= this.options.rows) this.scrollToRow(m.startRowId, 'center');
    }
  }

  clearSearch(): void {
    if (this.searchOpened.size > 0) {
      this.searchOpened.clear();
      this.layoutFolds();
    }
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
    const row = this.rowAt(line);
    return row ? this.rowText(row, 0, this.options.cols - 1) : '';
  }

  /** Row id at a viewport line. */
  rowIdAt(line: number): number {
    const top = this.viewTop();
    return this.spans.length === 0 ? top + line : this.idAtPlace(this.placeOf(top) + line);
  }

  /** OSC 8 link, else a detected URL, else the host's own, under a viewport cell. */
  linkAt(line: number, col: number): LinkHit | undefined {
    const id = this.rowIdAt(line);
    const row = this.rowsById.get(id);
    if (!row || this.spanAt(id)) return undefined;
    const osc = row.links?.find((l) => col >= l.start && col <= l.end);
    if (osc) {
      return {
        uri: osc.uri,
        kind: 'osc8',
        line,
        startCol: osc.start,
        endLine: line,
        endCol: osc.end,
        text: this.oscLinkText(id, osc),
      };
    }
    if (!this.detectUrls && !this.findLink) return undefined;
    const { line: { text, pos, cut }, hits } = this.lineLinks(id);
    const at: [number, number] = [id, col];
    const found = (kind: 'url' | 'host', uri: string, start: [number, number], end: [number, number], shown: string): LinkHit => ({
      uri,
      kind,
      line: this.lineOf(start[0]),
      startCol: start[1],
      endLine: this.lineOf(end[0]),
      endCol: end[1],
      text: shown,
    });
    const hit = this.detectUrls && hits.find((h) => cmp(at, h.start) >= 0 && cmp(at, h.end) <= 0);
    if (hit) return { ...found('url', hit.uri, hit.start, hit.end, hit.uri), ...(hit.joined ? { joined: true } : {}) };
    // The second cell of a wide character is its first one's.
    let index = pos.findIndex((p) => cmp(p, at) > 0);
    index = index === -1 ? pos.length - 1 : index - 1;
    const own = index < 0 ? undefined : this.findLink?.(text, index);
    if (!own || own.start > index || own.end <= index || own.start < 0 || own.end > pos.length) return undefined;
    if ((own.start === 0 && cut[0]) || (own.end === pos.length && cut[1])) return undefined;
    return found('host', own.uri, pos[own.start], pos[own.end - 1], text.slice(own.start, own.end));
  }

  /**
   * Visible text of an OSC 8 segment, extended over soft wraps while the
   * neighbouring row continues the same target from/to the row edge.
   */
  private oscLinkText(id: number, seg: { start: number; end: number; uri: string }): string {
    const cols = this.options.cols;
    const at = (rowId: number, pick: (l: { start: number; end: number; uri: string }) => boolean) =>
      this.rowsById.get(rowId)?.links?.find((l) => l.uri === seg.uri && pick(l));
    let text = this.rowText(this.rowsById.get(id)!, seg.start, seg.end, false);
    // Backwards: the previous row wraps into this one and its link reaches its last column.
    let first = seg;
    for (let prev = id - 1; first.start === 0 && text.length < LINK_CHARS; prev--) {
      const row = this.rowsById.get(prev);
      const l = row?.wrapped ? at(prev, (x) => x.end >= cols - 1) : undefined;
      if (!row || !l) break;
      text = this.rowText(row, l.start, l.end, false) + text;
      first = l;
    }
    // Forwards: this row wraps and the next row's link starts at column 0.
    let last = seg;
    for (let next = id; last.end >= cols - 1 && text.length < 2 * LINK_CHARS; next++) {
      if (!this.rowsById.get(next)?.wrapped) break;
      const row = this.rowsById.get(next + 1);
      const l = row ? at(next + 1, (x) => x.start === 0) : undefined;
      if (!row || !l) break;
      text += this.rowText(row, l.start, l.end, false);
      last = l;
    }
    return withoutEnd(text, ' ');
  }

  /** A row's logical line and the addresses that reach into it, cached until any row changes. */
  private lineLinks(id: number): { line: LogicalLine; hits: UrlHit[] } {
    const join = this.detectUrls && !!this.joinFullRows?.();
    const cached = this.urlCache.get(id);
    if (cached && cached.gen === this.gen && cached.join === join) return cached;
    // Each holds a whole logical line, which can be the length of a book.
    if (this.urlCache.size >= 8) this.urlCache.clear();
    const line = this.logicalLine(id);
    const entry = { gen: this.gen, join, line, hits: this.detectUrls ? this.urlsOf(line, join) : [] };
    this.urlCache.set(id, entry);
    return entry;
  }

  /** The soft-wrapped rows around a row, as one line. */
  private logicalLine(id: number): LogicalLine {
    const cols = this.options.cols;
    const reach = Math.ceil(LINK_CHARS / cols);
    let first = id;
    while (id - first < reach && this.rowsById.get(first - 1)?.wrapped) first--;
    const cutAbove = !!this.rowsById.get(first - 1)?.wrapped;
    let text = '';
    const pos: LogicalLine['pos'] = [];
    let last = first;
    let cutBelow = false;
    for (; ; last++) {
      const row = this.rowsById.get(last)!;
      const end = row.wrapped ? cols - this.wrapGap(last) : cols;
      for (let col = 0; col < end; col++) {
        const t = this.cellText(row, col);
        for (let k = 0; k < t.length; k++) pos.push([last, col]);
        text += t;
      }
      if (!row.wrapped) break;
      cutBelow = last - id >= reach || !this.rowsById.has(last + 1);
      if (cutBelow) break;
    }
    return { text, pos, rows: [first, last], cut: [cutAbove, cutBelow] };
  }

  private urlsOf(line: LogicalLine, join: boolean): UrlHit[] {
    const own = this.matchUrls(line, join);
    if (!join) return own;
    // Its first characters may belong to an address that starts further up: in the farthest row that has one reaching here.
    const above: LogicalLine[] = [];
    let top = line;
    for (let read = 0; read < LINK_CHARS; read += top.text.length) {
      if ((top !== line && /\s/.test(top.text)) || !URL_REST.test(top.text) || URL_START.test(top.text)) break;
      if (!this.rowsById.has(top.rows[0] - 1)) break;
      top = this.logicalLine(top.rows[0] - 1);
      if (/\s/.test(top.text.slice(-1))) break;
      above.unshift(top);
    }
    for (const from of above) {
      const over = this.matchUrls(from, true).at(-1);
      if (over && cmp(over.end, line.pos[0]) >= 0) return [over, ...own.filter((h) => cmp(h.start, over.end) > 0)];
    }
    return own;
  }

  /** The addresses that start in a line. With `join` one that fills it goes on in the rows below. */
  private matchUrls(line: LogicalLine, join: boolean): UrlHit[] {
    const hits: UrlHit[] = [];
    // Whether a `**` was left open before a place of the line; the places come in their order. One behind a `/` opens
    // nothing: it is a comment's or an address's.
    let [open, next] = [false, line.text.indexOf('**')];
    const bold = (from: number) => {
      for (; next >= 0 && next < from; next = line.text.indexOf('**', next + 2)) if (open || line.text[next - 1] !== '/') open = !open;
      return open;
    };
    for (const m of line.text.matchAll(URL_RE)) {
      let raw = m[0];
      const from = m.index!;
      if (/[A-Za-z0-9]/.test(line.text[from - 1] ?? '')) continue;
      if (line.cut[0] && !/\s/.test(line.text.slice(0, from))) continue;
      const pos = line.pos.slice(from, from + raw.length);
      let end = line;
      let full = from + raw.length === line.text.length;
      while (join && full && !end.cut[1] && raw.length <= LINK_CHARS) {
        const id = end.rows[1] + 1;
        if (id >= this.liveTop + this.options.rows) break;
        if (!this.rowsById.has(id)) {
          end = { ...end, cut: [false, true] };
          break;
        }
        const next = this.logicalLine(id);
        const rest = URL_START.test(next.text) ? undefined : URL_REST.exec(next.text)?.[0];
        if (!rest) break;
        raw += rest;
        pos.push(...next.pos.slice(0, rest.length));
        end = next;
        full = rest.length === next.text.length;
      }
      // Part of an address is another address: none is better.
      if ((full && end.cut[1]) || raw.length > LINK_CHARS) continue;
      const uri = bareAddress(withoutEmphasis(raw, line.text.slice(Math.max(0, from - 3), from), () => bold(from)));
      if (uri.length <= 9) continue;
      const last = pos[uri.length - 1];
      hits.push({ start: pos[0], end: last, uri, ...(last[0] > line.rows[1] ? { joined: true } : {}) });
    }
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

function linkTable(links: WireLink[]): Map<number, string> | null {
  if (links.length === 0) return null;
  return new Map(links.map((l) => [l.id, l.uri]));
}

function cmp(a: [number, number], b: [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}
