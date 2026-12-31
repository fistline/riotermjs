// Packed cell format and the renderer-facing surface. Nothing here loads
// the wasm core: CanvasRenderer and DOMRenderer depend only on this file,
// so any source that produces a Snapshot (the wasm Terminal, or a remote
// screen fed by a native VT over IPC) can drive them.

export const CELL_WORDS = 4;

// Color kinds in packed cell words (kind << 24 | payload).
export const COLOR_NAMED = 0;
export const COLOR_INDEXED = 1;
export const COLOR_RGB = 2;

// StyleFlags bits (rio-vt crosswords/style.rs).
export const STYLE_INVERSE = 1 << 0;
export const STYLE_BOLD = 1 << 1;
export const STYLE_ITALIC = 1 << 2;
export const STYLE_DIM = 1 << 3;
export const STYLE_HIDDEN = 1 << 4;
export const STYLE_STRIKEOUT = 1 << 5;
export const STYLE_UNDERLINE = 1 << 6;
export const STYLE_DOUBLE_UNDERLINE = 1 << 7;
export const STYLE_UNDERCURL = 1 << 8;
export const STYLE_DOTTED_UNDERLINE = 1 << 9;
export const STYLE_DASHED_UNDERLINE = 1 << 10;
export const STYLE_ANY_UNDERLINE =
  STYLE_UNDERLINE |
  STYLE_DOUBLE_UNDERLINE |
  STYLE_UNDERCURL |
  STYLE_DOTTED_UNDERLINE |
  STYLE_DASHED_UNDERLINE;

// Wide-char state in bits 21-22 of the codepoint word.
export const WIDE_NARROW = 0;
export const WIDE_WIDE = 1;
export const WIDE_SPACER = 2;

// Set in the codepoint word when the cell carries a grapheme cluster
// (mode 2027): the word's codepoint is only the cluster base, and the
// full text comes from Terminal.clusterText(). Renderers that ignore
// the bit keep drawing bases.
export const CELL_HAS_CLUSTER = 1 << 23;

/** Cells a tab in this column leaves blank behind it: stops are 8 apart. */
const tabRest = (col: number): number => 7 - (col & 7);

/**
 * Tells the blanks that a tab passed from those that were written, cell by cell along a line. The tab was written at its
 * column of the row, or, when the row was longer then, at its column of the whole line: it has the longer rest of the two.
 */
export class Tabs {
  /** Blanks of the last tab that are still to come. */
  passed = 0;
  /** The same by its column of the whole line. */
  private ofLine = 0;
  /** Columns the line has on the rows above. */
  private before = 0;

  /** Whether the text of the cell at `col` is a blank the tab passed. */
  took(text: string, col: number): boolean {
    if (text === ' ') {
      const mine = this.passed > 0;
      if (mine) this.passed--;
      if (this.ofLine > 0) this.ofLine--;
      return mine;
    }
    this.ofLine = text === '\t' ? tabRest(this.before + col) : 0;
    this.passed = text === '\t' ? Math.max(tabRest(col), this.ofLine) : 0;
    return false;
  }

  /**
   * The line goes on in the next row. `gap`: that one starts with a wide character, so the last of the `cols` columns of
   * this row may be one in which it did not fit, and no part of the line; it is a part when the tab passed it. Returns
   * what the column adds to the text.
   */
  wrap(cols: number, gap: 0 | 1): '' | ' ' {
    const passedIt = !!gap && this.ofLine > 0;
    this.before += passedIt ? cols : cols - gap;
    return passedIt && !this.took(' ', cols - 1) ? ' ' : '';
  }
}

export interface Selection {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  isBlock: boolean;
}

export interface Snapshot {
  cols: number;
  rows: number;
  /** rows * cols * CELL_WORDS packed u32 words, row-major. */
  cells: Uint32Array;
  cursorLine: number;
  cursorCol: number;
  /** False when the program hid the cursor (CSI ?25l); don't paint it. */
  cursorVisible: boolean;
  displayOffset: number;
  altScreen: boolean;
  selection: Selection | null;
  /** Rows changed since the previous snapshot. */
  dirtyRows: boolean[];
  /** Cursor shape the program asked for (DECSCUSR); renderers fall back to their option. */
  cursorShape?: 'block' | 'bar' | 'underline';
  /** The cursor blinks, as the VT resolved it (wire v2); renderers fall back to their option. */
  cursorBlinking?: boolean;
  /**
   * The cursor row is inside the viewport (cursorLine is a viewport row).
   * Sources whose viewport can scroll while the cursor stays visible set
   * it; otherwise renderers show the cursor only at displayOffset 0.
   */
  cursorInView?: boolean;
}

/** A highlighted column span of one viewport row (search hits). Inclusive. */
export interface RowDecoration {
  start: number;
  end: number;
  /** The current hit (drawn with the active colours). */
  active?: boolean;
}

export type Disposable = { dispose(): void };

/**
 * What a renderer needs from its terminal. The wasm Terminal implements
 * it; so can a screen mirrored from a VT running elsewhere.
 */
export interface RenderSource {
  readonly options: { cols: number; rows: number };
  /** Pull the current grid; dirtyRows covers changes since the last call. */
  snapshot(): Snapshot;
  /** Full text of a cell flagged CELL_HAS_CLUSTER (viewport coordinates). */
  clusterText(line: number, col: number): string | undefined;
  /** Highlighted spans of a viewport row (search). Optional. */
  decorations?(line: number): RowDecoration[] | undefined;
  onUpdate(fn: () => void): Disposable;
  setCellSize(cellWidth: number, cellHeight: number): void;
  resize(cols: number, rows: number): void;
}
