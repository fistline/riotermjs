// renderStaticRows(): rows of a wire frame as plain DOM, without a
// terminal: no RemoteScreen, no canvas, nothing kept after it returns but
// the elements. For finished command blocks, transcripts and previews —
// text that is selectable and copyable by the browser itself.
//
// One block element per line (ordered by row id), one span per run with
// the run's resolved colours; wide cells get a 2ch box so CJK and emoji
// keep the grid. OSC 8 runs are <a data-uri> with no href: the host
// decides what a click does (A9 — nothing here navigates).

import { STYLE_BOLD, STYLE_DIM, STYLE_HIDDEN, STYLE_INVERSE, STYLE_ITALIC, STYLE_STRIKEOUT, STYLE_UNDERLINE } from './cells.js';
import { BG_DEFAULT, FG_DEFAULT, packColor, packFlags } from './remote.js';
import { ColorResolver, defaultTheme, type Theme } from './theme.js';
import { decodeFrame, runCells, type WireData, type WireLine } from './wire.js';

export interface StaticRowsOptions {
  theme?: Theme;
  fontFamily?: string;
  fontSize?: number;
  /** Multiple of the font size. Default 1.3. */
  lineHeight?: number;
}

export interface StaticRows {
  element: HTMLElement;
  /** The lines' text: soft-wrapped rows joined, trailing blanks of a line dropped. */
  text(): string;
  dispose(): void;
}

const DEFAULT_FONT = 'ui-monospace, "Cascadia Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace';

/** A line as cells: [text, width] per column start, blanks filling gaps between runs. */
function lineCells(line: WireLine): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  let col = 0;
  for (const run of [...line.runs].sort((a, b) => a.x - b.x)) {
    for (; col < run.x; col++) out.push([' ', 1]);
    for (const cell of runCells(run) ?? []) {
      out.push(cell);
      col += cell[1];
    }
  }
  return out;
}

/**
 * Render the lines of a `rows` or `snapshot` frame (any form decodeFrame
 * takes) into `parent`. Throws WireError when the frame cannot be decoded.
 */
export function renderStaticRows(parent: HTMLElement, input: WireData, options: StaticRowsOptions = {}): StaticRows {
  const frame = decodeFrame(input);
  const theme = options.theme ?? defaultTheme;
  const colors = new ColorResolver(theme);
  const lineHeight = options.lineHeight ?? 1.3;
  const links = new Map(frame.links.map((l) => [l.id, l.uri]));
  const lines = [...frame.lines].sort((a, b) => a.id - b.id);

  const element = document.createElement('div');
  element.dataset.rioStatic = frame.type;
  Object.assign(element.style, {
    fontFamily: options.fontFamily ?? DEFAULT_FONT,
    fontSize: `${options.fontSize ?? 14}px`,
    lineHeight: String(lineHeight),
    color: theme.foreground,
    backgroundColor: theme.background,
    whiteSpace: 'pre',
  } satisfies Partial<CSSStyleDeclaration>);

  for (const line of lines) {
    const row = document.createElement('div');
    row.dataset.rowId = String(line.id);
    if (line.wrapped) row.dataset.wrapped = '';
    if (line.mark) row.dataset.mark = line.mark;
    // An empty row still takes its line.
    row.style.minHeight = `${lineHeight}em`;
    let col = 0;
    for (const run of [...line.runs].sort((a, b) => a.x - b.x)) {
      if (run.x > col) row.appendChild(document.createTextNode(' '.repeat(run.x - col)));
      col = Math.max(col, run.x);
      const uri = run.link ? links.get(run.link) : undefined;
      const span = document.createElement(uri ? 'a' : 'span');
      if (uri) span.dataset.uri = uri;
      const flags = packFlags(run.flags);
      const inverse = (flags & STYLE_INVERSE) !== 0;
      const fgWord = packColor(run.fg, FG_DEFAULT);
      const bgWord = packColor(run.bg, BG_DEFAULT);
      const fg = colors.resolve(inverse ? bgWord : fgWord, !inverse);
      const bg = colors.resolve(inverse ? fgWord : bgWord, inverse);
      const st = span.style;
      // An <a> without href takes the run's colour, not the UA link colour.
      st.color = flags & STYLE_HIDDEN ? 'transparent' : fg;
      if (bg !== theme.background) st.backgroundColor = bg;
      if (flags & STYLE_BOLD) st.fontWeight = 'bold';
      if (flags & STYLE_ITALIC) st.fontStyle = 'italic';
      if (flags & STYLE_DIM) st.opacity = '0.6';
      const deco = [flags & STYLE_UNDERLINE ? 'underline' : '', flags & STYLE_STRIKEOUT ? 'line-through' : ''].filter(Boolean);
      st.textDecoration = deco.length ? deco.join(' ') : 'none';
      let text = '';
      const flush = () => {
        if (text) span.appendChild(document.createTextNode(text));
        text = '';
      };
      for (const [cell, width] of runCells(run) ?? []) {
        if (width === 2) {
          flush();
          const wide = document.createElement('span');
          Object.assign(wide.style, { display: 'inline-block', width: '2ch' } satisfies Partial<CSSStyleDeclaration>);
          wide.textContent = cell;
          span.appendChild(wide);
        } else text += cell;
        col += width;
      }
      flush();
      row.appendChild(span);
    }
    element.appendChild(row);
  }
  parent.appendChild(element);

  const cols = frame.cols;
  return {
    element,
    text() {
      let out = '';
      lines.forEach((line, i) => {
        const cells = lineCells(line);
        const next = lines[i + 1];
        const joins = !!line.wrapped && next !== undefined && next.id === line.id + 1;
        let t = cells.map(([c]) => c).join('');
        if (joins) {
          // A wrapped row runs to its last column; trailing blanks are text.
          const used = cells.reduce((n, [, w]) => n + w, 0);
          t += ' '.repeat(Math.max(0, cols - used));
        } else t = t.replace(/ +$/, '');
        out += t;
        if (next !== undefined && !joins) out += '\n';
      });
      return out;
    },
    dispose() {
      element.remove();
    },
  };
}
