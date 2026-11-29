// Terminal screen wire format v2: the frames a VT running elsewhere sends
// to its views. The binary layout is normative (moum-ops
// core/terminal-vt/WIRE.md, reference implementation `src/wire.rs`);
// JSON with the same field names is the debug/test form. Nothing of v0
// (rowId, topRowId, oldestRowId, lens, the run "link" flag bit, links as
// a record, a boolean mouse mode) is accepted.

/** Run attribute bits (`WireRun.flags`). */
export const RUN_BOLD = 1;
export const RUN_ITALIC = 2;
export const RUN_UNDERLINE = 4;
export const RUN_INVERSE = 8;
export const RUN_DIM = 16;
export const RUN_STRIKE = 32;
export const RUN_HIDDEN = 64;

/**
 * Version byte of the binary layout this module reads and writes. v2 (moum-ops W13):
 * the cursor bits byte carries bit 4 = the cursor blinks (the VT's resolved state —
 * the program's DECSCUSR over the user default). A v1 frame is refused (version error):
 * WIRE.md has no "ignore reserved bits" rule, so any layout change bumps the version.
 */
export const WIRE_VERSION = 2;

export interface WireRun {
  /** First column. */
  x: number;
  /**
   * Each cell's base code point followed by the code points attached to it
   * (combining marks, ZWJ, VS16). The trailing half of a wide cell is never
   * listed.
   */
  text: string;
  /**
   * One entry per CODE POINT of `text`: 1 or 2 for a cell's first code
   * point, 0 for one that joins the previous cell. Omitted when every code
   * point is its own width-1 cell. Widths come from the VT; a view never
   * measures text to place it.
   */
  widths?: number[];
  /** 'ansi:N' (0-255) or '#rrggbb'; omitted = default. */
  fg?: string;
  bg?: string;
  /** RUN_* bits; omitted = 0. */
  flags?: number;
  /** Key into the frame's `links`; omitted = no link. */
  link?: number;
}

export type WireMark = 'prompt' | 'promptcontinuation';

export interface WireLine {
  /** Viewport row (0 in rows answers). */
  y: number;
  /** Absolute row id; `topId + y` in snapshot and damage frames. */
  id: number;
  /** Soft-wraps onto the next row. */
  wrapped?: boolean;
  /** OSC 133 row mark; travels with the row. */
  mark?: WireMark;
  /** Cells not covered by a run are blank with default colours. */
  runs: WireRun[];
}

export type WireCursorShape = 'block' | 'bar' | 'underline';

export interface WireCursor {
  row: number;
  col: number;
  visible: boolean;
  shape: WireCursorShape;
  /** The cursor blinks (v2 bit 4). Decoded frames always carry it; omitted = false when encoding. */
  blinking?: boolean;
}

export type WireMouseMode = 'none' | 'x10' | 'click' | 'drag' | 'motion';

export interface WireModes {
  /** Which pointer events the program asked for. */
  mouse: WireMouseMode;
  /** The wheel goes to the program instead of scrolling the view. */
  wheelToProgram: boolean;
  bracketedPaste: boolean;
  focusEvents: boolean;
}

export interface WireLink {
  id: number;
  uri: string;
}

export type WireFrameType = 'snapshot' | 'damage' | 'rows';

export interface WireFrame {
  type: WireFrameType;
  /** Session-wide, monotonic; rows answers are outside the chain. */
  seq: number;
  /** Row numbering generation. */
  epoch: number;
  /** Row id of viewport row 0. */
  topId: number;
  cols: number;
  rows: number;
  /** Rows above the viewport; the oldest kept id is `topId - scrollbackLen`. */
  scrollbackLen: number;
  cursor: WireCursor;
  altScreen: boolean;
  modes: WireModes;
  /** Always in snapshots; in damage only when it changed. */
  title?: string;
  /** OSC 8 targets referenced by this frame's runs (ids are per frame). */
  links: WireLink[];
  lines: WireLine[];
}

/** What decodeFrame accepts: binary v1, debug JSON text, or a frame object. */
export type WireData = ArrayBuffer | Uint8Array | string | WireFrame;

export class WireError extends Error {
  constructor(message: string) {
    super(`terminal frame decode error: ${message}`);
    this.name = 'WireError';
  }
}

const KINDS: readonly WireFrameType[] = ['snapshot', 'damage', 'rows'];
const SHAPES: readonly WireCursorShape[] = ['block', 'bar', 'underline'];
const MOUSE: readonly WireMouseMode[] = ['none', 'x10', 'click', 'drag', 'motion'];
const U16_MAX = 0xffff;
const U32 = 2 ** 32;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

// ---------------------------------------------------------------- decode

class Reader {
  at = 0;
  constructor(private bytes: Uint8Array) {}

  get done(): boolean {
    return this.at === this.bytes.length;
  }

  byte(): number {
    if (this.at >= this.bytes.length) throw new WireError('truncated');
    return this.bytes[this.at++];
  }

  take(n: number): Uint8Array {
    if (n > this.bytes.length - this.at) throw new WireError('truncated');
    const s = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return s;
  }

  /** LEB128 unsigned; values past 2^53 cannot be held by a JS number. */
  varint(): number {
    let v = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const b = this.byte();
      v += (b & 0x7f) * 2 ** shift;
      if (v > Number.MAX_SAFE_INTEGER) throw new WireError('varint out of range');
      if ((b & 0x80) === 0) return v;
    }
    throw new WireError('truncated');
  }

  u16(): number {
    return Math.min(this.varint(), U16_MAX);
  }

  u32(): number {
    return this.varint() % U32;
  }

  string(): string {
    const bytes = this.take(this.varint());
    try {
      return utf8.decode(bytes);
    } catch {
      throw new WireError('invalid UTF-8');
    }
  }

  color(): string | undefined {
    const tag = this.byte();
    switch (tag) {
      case 0:
        return undefined;
      case 1:
        return `ansi:${this.byte()}`;
      case 2: {
        const r = this.byte();
        const g = this.byte();
        const b = this.byte();
        return `#${hex(r)}${hex(g)}${hex(b)}`;
      }
      default:
        throw new WireError(`color tag ${tag}`);
    }
  }
}

const hex = (n: number) => n.toString(16).padStart(2, '0');

function decodeBinary(bytes: Uint8Array): WireFrame {
  const r = new Reader(bytes);
  const version = r.byte();
  if (version !== WIRE_VERSION) throw new WireError(`version ${version}`);
  const tag = r.byte();
  const type = KINDS[tag - 1];
  if (!type) throw new WireError(`kind ${tag}`);
  const seq = r.varint();
  const epoch = r.u32();
  const topId = r.varint();
  const cols = r.u16();
  const rows = r.u16();
  const scrollbackLen = r.varint();
  const row = r.u16();
  const col = r.u16();
  const bits = r.byte();
  const cursor: WireCursor = {
    row,
    col,
    visible: (bits & 1) !== 0,
    shape: SHAPES[(bits >> 1) & 3] ?? 'block',
    blinking: (bits & 16) !== 0,
  };
  const altScreen = (bits & 8) !== 0;
  const mb = r.varint();
  const modes: WireModes = {
    mouse: MOUSE[mb & 7] ?? 'none',
    wheelToProgram: (mb & 8) !== 0,
    bracketedPaste: (mb & 16) !== 0,
    focusEvents: (mb & 32) !== 0,
  };
  const title = r.byte() !== 0 ? r.string() : undefined;
  const links: WireLink[] = [];
  for (let n = r.varint(); n > 0; n--) {
    const id = r.u32();
    links.push({ id, uri: r.string() });
  }
  const lines: WireLine[] = [];
  for (let n = r.varint(); n > 0; n--) {
    const addr = r.varint();
    const y = type === 'rows' ? 0 : Math.min(addr, U16_MAX);
    const id = type === 'rows' ? addr : topId + addr;
    const lf = r.byte();
    const runs: WireRun[] = [];
    for (let m = r.varint(); m > 0; m--) {
      const x = r.u16();
      const attr = r.byte();
      const fg = r.color();
      const bg = r.color();
      const link = r.u32();
      const text = r.string();
      const run: WireRun = { x, text };
      if (attr & 0x80) {
        const widths = Array.from(r.take(codePoints(text)));
        if (widths.some((w) => w > 2)) throw new WireError('width > 2');
        run.widths = widths;
      }
      if (fg !== undefined) run.fg = fg;
      if (bg !== undefined) run.bg = bg;
      if (attr & 0x7f) run.flags = attr & 0x7f;
      if (link) run.link = link;
      runs.push(run);
    }
    const line: WireLine = { y, id, runs };
    if (lf & 1) line.wrapped = true;
    const mark = (lf >> 1) & 3;
    if (mark === 1) line.mark = 'prompt';
    else if (mark === 2) line.mark = 'promptcontinuation';
    // Same key order as the reference JSON (cosmetic; equality ignores it).
    lines.push(reorder(line, ['y', 'id', 'wrapped', 'mark', 'runs']));
  }
  if (!r.done) throw new WireError('trailing bytes');
  const frame: WireFrame = { type, seq, epoch, topId, cols, rows, scrollbackLen, cursor, altScreen, modes, links, lines };
  if (title !== undefined) frame.title = title;
  return reorder(frame, [
    'type', 'seq', 'epoch', 'topId', 'cols', 'rows', 'scrollbackLen', 'cursor', 'altScreen', 'modes', 'title', 'links', 'lines',
  ]);
}

function reorder<T extends object>(obj: T, keys: string[]): T {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in obj) out[k] = (obj as Record<string, unknown>)[k];
  return out as T;
}

function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

// ------------------------------------------------- JSON / object (debug form)

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function checkRun(run: WireRun): void {
  if (!run || !isNum(run.x) || typeof run.text !== 'string') throw new WireError('bad run');
  if (run.widths !== undefined) {
    if (!Array.isArray(run.widths) || run.widths.length !== codePoints(run.text)) {
      throw new WireError('widths do not match the text code points');
    }
    if (run.widths.some((w) => !isNum(w) || w > 2)) throw new WireError('width > 2');
  }
  if (run.link !== undefined && !isNum(run.link)) throw new WireError('bad link id');
}

/** Light validation of the debug JSON form; fills `links` (omitted when empty). */
function checkObject(frame: WireFrame): WireFrame {
  if (!frame || typeof frame !== 'object') throw new WireError('not a frame');
  if (!KINDS.includes(frame.type)) throw new WireError(`kind ${String(frame.type)}`);
  for (const k of ['seq', 'epoch', 'topId', 'cols', 'rows', 'scrollbackLen'] as const) {
    if (!isNum(frame[k])) throw new WireError(`bad ${k}`);
  }
  const c = frame.cursor;
  if (!c || !isNum(c.row) || !isNum(c.col) || !SHAPES.includes(c.shape)) throw new WireError('bad cursor');
  if (c.blinking !== undefined && typeof c.blinking !== 'boolean') throw new WireError('bad cursor');
  if (!frame.modes || !MOUSE.includes(frame.modes.mouse)) throw new WireError('bad modes');
  if (!Array.isArray(frame.lines)) throw new WireError('bad lines');
  for (const line of frame.lines) {
    if (!line || !isNum(line.y) || !isNum(line.id) || !Array.isArray(line.runs)) throw new WireError('bad line');
    for (const run of line.runs) checkRun(run);
  }
  if (frame.links === undefined) return { ...frame, links: [] };
  if (!Array.isArray(frame.links)) throw new WireError('bad links');
  return frame;
}

/**
 * The only place that knows the frame encoding. Binary input is v1
 * (WIRE.md); a string is the debug JSON; an object passes through after a
 * light check. Throws WireError on anything else.
 */
export function decodeFrame(data: WireData): WireFrame {
  if (ArrayBuffer.isView(data)) return decodeBinary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  // Tag check, not instanceof: buffers from another realm (worker, iframe).
  if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return decodeBinary(new Uint8Array(data as ArrayBuffer));
  if (typeof data === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new WireError('invalid JSON');
    }
    return checkObject(parsed as WireFrame);
  }
  return checkObject(data as WireFrame);
}

// ---------------------------------------------------------------- encode

class Writer {
  private buf = new Uint8Array(256);
  private at = 0;

  private room(n: number): void {
    if (this.at + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.at + n));
    next.set(this.buf.subarray(0, this.at));
    this.buf = next;
  }

  byte(b: number): void {
    this.room(1);
    this.buf[this.at++] = b & 0xff;
  }

  bytes(b: ArrayLike<number>): void {
    this.room(b.length);
    this.buf.set(b, this.at);
    this.at += b.length;
  }

  varint(v: number): void {
    if (!isNum(v) || v > Number.MAX_SAFE_INTEGER) throw new WireError(`cannot encode ${v}`);
    while (v >= 0x80) {
      this.byte((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    this.byte(v);
  }

  string(s: string): void {
    const b = utf8Encoder.encode(s);
    this.varint(b.length);
    this.bytes(b);
  }

  color(c: string | undefined): void {
    if (c === undefined || c === 'default') return this.byte(0);
    if (c.startsWith('ansi:')) {
      this.byte(1);
      return this.byte(Number(c.slice(5)) & 0xff);
    }
    if (/^#[0-9a-fA-F]{6}$/.test(c)) {
      const v = parseInt(c.slice(1), 16);
      return this.bytes([2, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
    }
    throw new WireError(`bad color ${c}`);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.at);
  }
}

/** Encode a frame in the v1 binary layout (tests, host dev mocks). */
export function encodeFrame(frame: WireFrame): Uint8Array {
  const f = checkObject(frame);
  const w = new Writer();
  w.byte(WIRE_VERSION);
  w.byte(KINDS.indexOf(f.type) + 1);
  w.varint(f.seq);
  w.varint(f.epoch);
  w.varint(f.topId);
  w.varint(f.cols);
  w.varint(f.rows);
  w.varint(f.scrollbackLen);
  w.varint(f.cursor.row);
  w.varint(f.cursor.col);
  w.byte(
    (f.cursor.visible ? 1 : 0) | (SHAPES.indexOf(f.cursor.shape) << 1) | (f.altScreen ? 8 : 0) | (f.cursor.blinking ? 16 : 0),
  );
  w.varint(
    MOUSE.indexOf(f.modes.mouse) |
      (f.modes.wheelToProgram ? 8 : 0) |
      (f.modes.bracketedPaste ? 16 : 0) |
      (f.modes.focusEvents ? 32 : 0),
  );
  if (f.title !== undefined) {
    w.byte(1);
    w.string(f.title);
  } else w.byte(0);
  w.varint(f.links.length);
  for (const link of f.links) {
    w.varint(link.id);
    w.string(link.uri);
  }
  w.varint(f.lines.length);
  for (const line of f.lines) {
    w.varint(f.type === 'rows' ? line.id : line.y);
    const mark = line.mark === 'prompt' ? 1 : line.mark === 'promptcontinuation' ? 2 : 0;
    w.byte((line.wrapped ? 1 : 0) | (mark << 1));
    w.varint(line.runs.length);
    for (const run of line.runs) {
      const hasWidths = run.widths !== undefined && run.widths.length > 0;
      w.varint(run.x);
      w.byte(((run.flags ?? 0) & 0x7f) | (hasWidths ? 0x80 : 0));
      w.color(run.fg);
      w.color(run.bg);
      w.varint(run.link ?? 0);
      w.string(run.text);
      if (hasWidths) w.bytes(run.widths!);
    }
  }
  return w.finish();
}

// ---------------------------------------------------------------- cells

/**
 * A run's cells as [text, width]: a code point of width 0 joins the
 * previous cell (a leading one makes a cell of width 1, as the reference
 * decoder does). Undefined when `widths` does not match the text.
 */
export function runCells(run: WireRun): Array<[string, number]> | undefined {
  const cps = [...run.text];
  const widths = run.widths;
  if (widths !== undefined && widths.length !== cps.length) return undefined;
  const cells: Array<[string, number]> = [];
  for (let i = 0; i < cps.length; i++) {
    const w = widths ? widths[i] : 1;
    if (w > 2 || w < 0) return undefined;
    if (w === 0 && cells.length > 0) cells[cells.length - 1][0] += cps[i];
    else cells.push([cps[i], Math.max(1, w)]);
  }
  return cells;
}
