// renderStaticRows(): rows of a wire frame as plain DOM, without a
// terminal: no RemoteScreen, no canvas, nothing kept after it returns but
// the elements. For finished command blocks, transcripts and previews —
// text that is selectable and copyable by the browser itself.
//
// Every row is one element of the cell height and keeps the canvas grid:
// the same measured cell and the same glyph sizes (glyph-fit.ts). The text
// stays text: letter spacing puts letters on their cells, box characters
// get their shape (cell-glyphs.ts) as a background picture under
// transparent text. OSC 8 runs are <a data-uri> with no href: the host
// decides what a click does (A9 — nothing here navigates).

import { STYLE_BOLD, STYLE_DIM, STYLE_HIDDEN, STYLE_INVERSE, STYLE_ITALIC, STYLE_STRIKEOUT, STYLE_ANY_UNDERLINE, Tabs } from './cells.js';
import type { FontWeight } from './canvas.js';
import { drawCellGlyph, isCellGlyph } from './cell-glyphs.js';
import { fontOf, GlyphFitter, measureCell, type CellFont, type CellMetrics } from './glyph-fit.js';
import { BG_DEFAULT, FG_DEFAULT, packColor, packFlags } from './remote.js';
import { ColorResolver, defaultTheme, type Theme } from './theme.js';
import { decodeFrame, runCells, type WireData, type WireFrame, type WireLine, type WireRun } from './wire.js';

export interface StaticRowsOptions {
  theme?: Theme;
  fontFamily?: string;
  fontSize?: number;
  /** Multiple of the font size. Default 1.3. */
  lineHeight?: number;
  /** Extra CSS px between cells. Default 0. */
  letterSpacing?: number;
  /** Default 'normal'. */
  fontWeight?: FontWeight;
  /** Default 'bold'. */
  fontWeightBold?: FontWeight;
}

export interface StaticRows {
  element: HTMLElement;
  /** The lines' text: soft-wrapped rows joined, trailing blanks of a line dropped. */
  text(): string;
  dispose(): void;
}

const DEFAULT_FONT = 'ui-monospace, "Cascadia Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';

/** Nothing is drawn at `col`, where `next` is the run after it. */
function blankAt(next: WireRun | undefined, col: number): boolean {
  return !next || next.x > col || (!next.bg && !next.flags && next.text.startsWith(' '));
}

/** Signs in a row: programming fonts join some of them (-> != ===). */
const LIGATURE = /([!-/:-@[-`{-~]{2,})/;

/** A tab and the blanks it passed are one character: those cells, from `col` on, lose their text. */
function joinTabs(cells: Array<[string, number]>, col: number, tabs: Tabs): void {
  for (const cell of cells) {
    if (tabs.took(cell[0], col)) cell[0] = '';
    col += cell[1];
  }
}

/** The columns of a wrapped row whose text ends at `used`: without the last one when the next row's first character did not fit there. */
function gapAt(cols: number, used: number, next: WireLine): 0 | 1 {
  const first = next.runs.find((run) => run.x === 0);
  return used < cols && first && runCells(first)?.[0]?.[1] === 2 ? 1 : 0;
}

/** A line as cells: [text, width] per column start, blanks filling gaps between runs. */
function lineCells(line: WireLine, tabs: Tabs): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  let col = 0;
  for (const run of [...line.runs].sort((a, b) => a.x - b.x)) {
    for (; col < run.x; col++) out.push([' ', 1]);
    for (const cell of runCells(run) ?? []) {
      out.push(cell);
      col += cell[1];
    }
  }
  joinTabs(out, 0, tabs);
  return out;
}

interface Grid {
  cell: CellMetrics;
  /** null without a 2D context: the text is laid out by the browser alone. */
  fitter: GlyphFitter | null;
  /** Baseline the browser gives the text of a row, from the row's top. */
  textBaseline: number;
}

let probe: HTMLCanvasElement | undefined;
/** The last grids, by font and display scale: a block that is still growing is drawn many times. */
const grids = new Map<string, Grid>();

/** Needs `probe` in the document (see GlyphFitter). */
function gridOf(font: CellFont): Grid {
  const ctx = probe?.getContext('2d');
  const { fontSize, lineHeight, letterSpacing } = font;
  const dpr = globalThis.devicePixelRatio || 1;
  if (!ctx) {
    const cell = { fontSize, cellWidth: fontSize * 0.6 + letterSpacing, cellHeight: fontSize * lineHeight, baseline: fontSize, dpr };
    return { cell, fitter: null, textBaseline: fontSize };
  }
  // One letter of each script that has a font file of its own: a file that arrived since changes the key.
  ctx.font = fontOf(font);
  const faces = [...'WđếЖѢα한'].map((c) => ctx.measureText(c).width);
  const key = [fontOf(font), font.fontWeightBold, lineHeight, letterSpacing, dpr, faces].join('|');
  let grid = grids.get(key);
  if (!grid) {
    if (grids.size >= 8) grids.clear();
    const cell = measureCell(ctx, font, dpr);
    const { fontBoundingBoxAscent: up = fontSize, fontBoundingBoxDescent: down = 0 } = ctx.measureText('W');
    const fitter = new GlyphFitter(cell, (flags, size) => fontOf(font, flags, size), () => ctx);
    grids.set(key, (grid = { cell, fitter, textBaseline: (cell.cellHeight + Math.round(up) - Math.round(down)) / 2 }));
  }
  return grid;
}

/** One cell of box drawing as a picture that repeats along the row. */
const shapes = new Map<string, string>();
function shapeOf(cp: number, color: string, { cellWidth, cellHeight, dpr }: CellMetrics): string {
  const key = [cp, color, cellWidth, cellHeight, dpr].join('|');
  let url = shapes.get(key);
  if (url === undefined) {
    if (shapes.size >= 1024) shapes.clear();
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(cellWidth * dpr);
    canvas.height = Math.round(cellHeight * dpr);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = color;
    drawCellGlyph(ctx, cp, 0, 0, canvas.width, canvas.height, dpr);
    shapes.set(key, (url = `url(${canvas.toDataURL()})`));
  }
  return url;
}

/**
 * Browsers cut the width of a piece of text down to a fraction of a pixel (1/64). Spacing a hair wider than
 * computed keeps the rounding error of the sum from costing one step, piece after piece.
 */
const HAIR = 1e-4;

const px = (v: number) => `${+v.toFixed(4)}px`;

/** A drawing of more rows than this is laid out by pieces of `PIECE` rows, each when it comes near the visible part. */
const LONG = 100;
const PIECE = 25;
/** What a letter may draw above and below its row (Ỗ, ฎุ), in rows. */
const INK = 0.5;

/**
 * The rows of a long drawing. The browser skips layout and painting of a piece
 * that is out of sight; it keeps its size, and its text can be selected and
 * copied. Such a piece cuts off what is drawn outside it, so it is as wide as
 * the widest row and reaches `INK` into its neighbours — without taking the
 * mouse there. The first and the last piece have nothing to reach into and are
 * plain.
 */
function pieces(rows: HTMLElement[], { cellHeight, dpr }: CellMetrics, width: number): HTMLElement[] {
  // Whole device pixels, as a row is.
  const ink = Math.ceil(INK * cellHeight * dpr) / dpr;
  const out: HTMLElement[] = [];
  let reach = 0;
  for (let at = 0; at < rows.length; at += PIECE) {
    const part = rows.slice(at, at + PIECE);
    const el = document.createElement('div');
    const own = at > 0 && at + PIECE < rows.length ? ink : 0;
    if (own + reach) el.style.marginTop = px(-own - reach);
    if (own) {
      Object.assign(el.style, {
        // No `auto` here: a remembered size is cut to 1/64 px, and that adds up piece by piece.
        contentVisibility: 'auto', containIntrinsicSize: `${px(width)} ${px(part.length * cellHeight)}`,
        minWidth: px(width), padding: `${px(own)} 0px`, pointerEvents: 'none',
      } satisfies Partial<CSSStyleDeclaration>);
      for (const row of part) row.style.pointerEvents = 'auto';
    }
    el.append(...part);
    out.push(el);
    reach = own;
  }
  return out;
}

/** An element that takes exactly `cells` cells, whatever is in it. */
function box(cells: number, cell: CellMetrics, text = ''): HTMLElement {
  const el = document.createElement('span');
  Object.assign(el.style, {
    display: 'inline-block', width: px(cells * cell.cellWidth), height: px(cell.cellHeight), verticalAlign: 'top',
  } satisfies Partial<CSSStyleDeclaration>);
  el.textContent = text;
  return el;
}

/**
 * The picture of a shape as a custom property of the block (`root`): a
 * picture set on every element that shows it takes most of the time.
 */
function shapeVar(root: HTMLElement, names: Map<string, string>, cp: number, color: string, cell: CellMetrics): string {
  const key = `${cp} ${color}`;
  let name = names.get(key);
  if (!name) {
    names.set(key, (name = `--rio-shape-${names.size}`));
    root.style.setProperty(name, shapeOf(cp, color, cell));
  }
  return `var(${name})`;
}

/** What one drawing shares: the grid, the pictures it declared, and one element of each kind to copy (a copy costs a fraction of setting its styles). */
interface Sheet {
  grid: Grid;
  shapes: Map<string, string>;
  models: Map<string, HTMLElement>;
}

/** A copy of the element of this kind, made on first use. */
function copyOf(sheet: Sheet, kind: string, make: () => HTMLElement): HTMLElement {
  let model = sheet.models.get(kind);
  if (!model) sheet.models.set(kind, (model = make()));
  return model.cloneNode(true) as HTMLElement;
}

/** Text of the primary font. */
function letters(text: string, sheet: Sheet): Node {
  if (!LIGATURE.test(text)) return document.createTextNode(text);
  const out = document.createDocumentFragment();
  text.split(LIGATURE).forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 0) return void out.appendChild(document.createTextNode(part));
    const signs = copyOf(sheet, 'signs', () => {
      const model = document.createElement('span');
      model.style.textRendering = 'auto';
      return model;
    });
    signs.textContent = part;
    out.appendChild(signs);
  });
  return out;
}

/**
 * The cells of one run, on the grid. Neighbours that are laid out alike
 * share an element; text of the primary font needs none.
 */
function fillRun(
  parent: HTMLElement, cells: ReadonlyArray<readonly [string, number]>, flags: number, shape: ((cp: number) => string) | null, nextBlank: boolean, sheet: Sheet,
): void {
  const { cell, fitter, textBaseline } = sheet.grid;
  const { cellWidth, cellHeight, dpr } = cell;
  // The open element: its kind, text and cells, and what makes it.
  let kind = '';
  let text = '';
  let count = 0;
  let place: (text: string, cells: number, kind: string) => Node = () => document.createTextNode('');
  const flush = () => {
    if (count) parent.appendChild(place(text, count, kind));
    kind = text = '';
    count = 0;
  };
  const add = (k: string, char: string, width: number, how: typeof place) => {
    if (k !== kind) flush();
    kind = k;
    place = how;
    text += char;
    count += width;
  };
  const plain: typeof place = (t) => letters(t, sheet);

  cells.forEach(([char, width], i) => {
    const cp = char.codePointAt(0) ?? 32;
    const wide = width === 2;
    const single = char.length === (cp > 0xffff ? 2 : 1);
    if (char === '\t' || char === '') {
      // The browser would take the tab to a stop of its own.
      add('tab', char, width, (t, n) => {
        const el = box(n, cell, t);
        el.style.overflow = 'hidden';
        return el;
      });
      return;
    }
    if (!fitter) {
      if (wide) add(`box ${i}`, char, width, (t, n) => box(n, cell, t));
      else add('text', char, width, plain);
      return;
    }
    if (single && isCellGlyph(cp)) {
      const image = shape?.(cp);
      add(`shape ${image ?? ''}`, char, width, (t, n, k) => {
        const el = copyOf(sheet, `${n} ${k}`, () => {
          const model = box(n, cell);
          Object.assign(model.style, { color: 'transparent', overflow: 'hidden' });
          if (image) {
            model.style.backgroundImage = image;
            model.style.backgroundSize = `${px(cellWidth)} ${px(cellHeight)}`;
          }
          return model;
        });
        el.textContent = t;
        return el;
      });
      return;
    }
    if (!wide && single && fitter.isPrimary(cp, flags)) {
      add('text', char, width, plain);
      return;
    }
    const next = cells[i + 1];
    const roomy = !wide && (next ? next[0].trim() === '' : nextBlank);
    const fit = fitter.fit(char, cp, flags, wide, roomy);
    if (fit.run) {
      add(`wide ${fit.run}`, char, width, (t, _n, k) => {
        const el = copyOf(sheet, k, () => {
          const model = document.createElement('span');
          // No height of its own: it must not move the line.
          Object.assign(model.style, {
            fontSize: px(fit.size), lineHeight: '0', letterSpacing: px(fit.gap + HAIR), position: 'relative', left: px(fit.dx), top: px(fit.dy),
          } satisfies Partial<CSSStyleDeclaration>);
          return model;
        });
        el.textContent = t;
        return el;
      });
      return;
    }
    if (!wide && fit.maxWidth !== undefined && /^[\p{L}\p{M}\p{Nd}]/u.test(char)) {
      // A word of another font (Thai, Arabic): the browser shapes it, the box keeps what follows on its cell.
      add('word', char, width, (t, n) => {
        const el = box(n, cell, t);
        el.style.letterSpacing = '0';
        squeeze(el, (n * cellWidth) / fitter.widthOf(t, flags));
        return el;
      });
      return;
    }
    flush();
    parent.appendChild(copyOf(sheet, `box ${flags} ${width} ${roomy} ${char}`, () => {
      const el = box(width, cell);
      const inner = document.createElement('span');
      // An emoji is centred in the row by its ink, from the canvas' baseline.
      const dy = fit.dy ? Math.round((fit.dy + cell.baseline - textBaseline) * dpr) / dpr : 0;
      Object.assign(inner.style, {
        fontSize: px(fit.size), lineHeight: '0', letterSpacing: '0', position: 'relative', left: px(fit.dx), top: px(dy),
      } satisfies Partial<CSSStyleDeclaration>);
      if (fit.maxWidth !== undefined) squeeze(el, fit.maxWidth / fit.width);
      inner.textContent = char;
      el.appendChild(inner);
      return el;
    }));
  });
  flush();
}

/** Make the content of a box narrower; a scale of 1 or more leaves it alone. */
function squeeze(el: HTMLElement, scale: number): void {
  if (!(scale < 1)) return;
  el.style.transform = `scaleX(${+scale.toFixed(4)})`;
  el.style.transformOrigin = '0 0';
}

/**
 * Render the lines of a `rows` or `snapshot` frame (any form decodeFrame
 * takes) into `parent`. Throws WireError when the frame cannot be decoded.
 * The cell is measured for the fonts loaded and the display scale at this
 * moment: draw again when either changes.
 */
export function renderStaticRows(parent: HTMLElement, input: WireData, options: StaticRowsOptions = {}): StaticRows {
  const frame = decodeFrame(input);
  const theme = options.theme ?? defaultTheme;
  const colors = new ColorResolver(theme);
  const font: CellFont = {
    fontFamily: options.fontFamily ?? DEFAULT_FONT,
    fontSize: options.fontSize ?? 14,
    lineHeight: options.lineHeight ?? 1.3,
    letterSpacing: options.letterSpacing ?? 0,
    fontWeight: options.fontWeight ?? 'normal',
    fontWeightBold: options.fontWeightBold ?? 'bold',
  };
  if (!probe) {
    probe = document.createElement('canvas');
    probe.style.display = 'none';
  }
  parent.appendChild(probe);
  try {
    return render(parent, frame, theme, colors, font, gridOf(font));
  } finally {
    probe.remove();
  }
}

function render(parent: HTMLElement, frame: WireFrame, theme: Theme, colors: ColorResolver, font: CellFont, grid: Grid): StaticRows {
  const { cell, fitter } = grid;
  const { cellHeight } = cell;
  /** Thickness of an underline, as on the canvas. */
  const stroke = Math.max(1, Math.round(cell.dpr)) / cell.dpr;
  const links = new Map(frame.links.map((l) => [l.id, l.uri]));
  const lines = [...frame.lines].sort((a, b) => a.id - b.id);

  const element = document.createElement('div');
  element.dataset.rioStatic = frame.type;
  Object.assign(element.style, {
    fontFamily: font.fontFamily,
    fontSize: `${font.fontSize}px`,
    fontWeight: String(font.fontWeight),
    lineHeight: px(cellHeight),
    letterSpacing: px(fitter ? cell.cellWidth - fitter.advance + HAIR : font.letterSpacing),
    // Pairs that move together would leave their cells.
    fontKerning: 'none',
    // Letter spacing with ligatures takes WebKit six times as long to lay out: only for signs that may have one (letters).
    textRendering: 'optimizeSpeed',
    color: theme.foreground,
    backgroundColor: theme.background,
    whiteSpace: 'pre',
  } satisfies Partial<CSSStyleDeclaration>);
  element.style.setProperty('text-spacing-trim', 'space-all');

  const sheet: Sheet = { grid, shapes: new Map(), models: new Map() };
  let widest = 0;
  const rows: HTMLElement[] = [];
  const cols = frame.cols;
  const follows = (i: number): WireLine | undefined => (lines[i].wrapped && lines[i + 1]?.id === lines[i].id + 1 ? lines[i + 1] : undefined);

  let tabs = new Tabs();
  for (const [n, line] of lines.entries()) {
    const row = document.createElement('div');
    row.dataset.rowId = String(line.id);
    if (line.wrapped) row.dataset.wrapped = '';
    if (line.mark) row.dataset.mark = line.mark;
    row.style.height = px(cellHeight); // an empty row too
    let col = 0;
    const runs = [...line.runs].sort((a, b) => a.x - b.x);
    runs.forEach((run, i) => {
      if (run.x > col) {
        let ofTab = 0;
        for (let c = col; c < run.x; c++) if (tabs.took(' ', c)) ofTab++;
        if (ofTab) row.appendChild(box(ofTab, cell));
        row.appendChild(document.createTextNode(' '.repeat(run.x - col - ofTab)));
      }
      col = Math.max(col, run.x);
      // Most output is ASCII, which every primary font has.
      const ascii = !run.widths && !tabs.passed && /^[ -~]*$/.test(run.text);
      const cells = ascii ? [] : (runCells(run) ?? []);
      joinTabs(cells, col, tabs);
      const width = ascii ? run.text.length : cells.reduce((n, [, w]) => n + w, 0);
      const flags = packFlags(run.flags);
      const inverse = (flags & STYLE_INVERSE) !== 0;
      const hidden = (flags & STYLE_HIDDEN) !== 0;
      const fgWord = packColor(run.fg, FG_DEFAULT);
      const bgWord = packColor(run.bg, BG_DEFAULT);
      const fg = colors.text(fgWord, bgWord, inverse);
      const bg = colors.resolve(inverse ? fgWord : bgWord, inverse);
      const uri = run.link ? links.get(run.link) : undefined;
      const span = document.createElement(uri ? 'a' : 'span');
      if (uri) span.dataset.uri = uri;
      const st = span.style;
      // An <a> without href takes the run's colour, not the UA link colour.
      st.color = hidden ? 'transparent' : fg;
      st.textDecoration = 'none';
      if (flags & STYLE_BOLD) st.fontWeight = String(font.fontWeightBold);
      if (flags & STYLE_ITALIC) st.fontStyle = 'italic';
      if (flags & STYLE_DIM) st.opacity = '0.6';
      const strokes = hidden ? [] : [
        ...(flags & STYLE_ANY_UNDERLINE ? [cellHeight - 2 * stroke] : []),
        ...(flags & STYLE_STRIKEOUT ? [Math.round((cellHeight / 2) * cell.dpr) / cell.dpr] : []),
      ];
      if (bg !== theme.background || strokes.length) {
        // A background and a line cover whole cells, not the height of the font.
        Object.assign(st, { display: 'inline-block', width: px(width * cell.cellWidth), height: px(cellHeight), verticalAlign: 'top' });
        if (bg !== theme.background) st.backgroundColor = bg;
        if (strokes.length) {
          st.backgroundImage = strokes.map(() => `linear-gradient(${fg}, ${fg})`).join(', ');
          st.backgroundSize = `100% ${px(stroke)}`;
          st.backgroundPosition = strokes.map((y) => `0px ${px(y)}`).join(', ');
          st.backgroundRepeat = 'no-repeat';
        }
      }
      // A shape is part of the picture its neighbours' backgrounds make, not something to read.
      const shapeColor = colors.resolve(inverse ? bgWord : fgWord, !inverse);
      if (ascii) span.appendChild(letters(run.text, sheet));
      const shape = hidden ? null : (cp: number) => shapeVar(element, sheet.shapes, cp, shapeColor, cell);
      fillRun(span, cells, flags & (STYLE_BOLD | STYLE_ITALIC), shape, blankAt(runs[i + 1], col + width) && col + width < frame.cols, sheet);
      col += width;
      row.appendChild(span);
    });
    widest = Math.max(widest, col);
    rows.push(row);
    const next = follows(n);
    if (next) {
      const gap = gapAt(cols, col, next);
      for (; col < cols - gap; col++) tabs.took(' ', col);
      tabs.wrap(cols, gap);
    }
    else tabs = new Tabs();
  }
  // One cell more: a symbol may use the blank after it.
  const width = Math.max(widest, Math.min(widest + 1, frame.cols)) * cell.cellWidth;
  element.append(...(rows.length > LONG ? pieces(rows, cell, width) : rows));
  parent.appendChild(element);

  return {
    element,
    text() {
      let out = '';
      let tabs = new Tabs();
      lines.forEach((line, i) => {
        const cells = lineCells(line, tabs);
        const next = follows(i);
        let t = cells.map(([c]) => c).join('');
        if (next) {
          // A wrapped row runs to its last column; trailing blanks are text.
          const used = cells.reduce((n, [, w]) => n + w, 0);
          const gap = gapAt(cols, used, next);
          for (let col = used; col < cols - gap; col++) if (!tabs.took(' ', col)) t += ' ';
          t += tabs.wrap(cols, gap);
        } else {
          t = t.replace(/ +$/, '');
          tabs = new Tabs();
        }
        out += t;
        if (!next && i < lines.length - 1) out += '\n';
      });
      return out;
    },
    dispose() {
      element.remove();
    },
  };
}
