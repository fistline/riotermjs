// @vitest-environment happy-dom
//
// renderStaticRows: a frame's rows as plain DOM without a terminal
// instance (command blocks, transcripts).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RUN_BOLD, RUN_DIM, RUN_HIDDEN, RUN_INVERSE, RUN_ITALIC, RUN_STRIKE, RUN_UNDERLINE, WIRE_VERSION, WireError, defaultTheme, renderStaticRows } from '../src/remote-entry.js';
import { CanvasRenderer } from '../src/canvas.js';
import { RemoteScreen } from '../src/remote.js';
import { installRecordingContext, type RecordingContext } from './canvas-context.js';
import { wireFrame } from './wire-frames.js';

const bin = new Uint8Array(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/wire/rich-snapshot.bin')));

let parent: HTMLElement;
afterEach(() => parent?.remove());
function host() {
  parent = document.createElement('div');
  document.body.appendChild(parent);
  return parent;
}

const runSpans = (row: Element) => [...row.children] as HTMLElement[];

describe('renderStaticRows', () => {
  it('renders the golden snapshot: one block per line, spans per run with resolved colours', () => {
    const view = renderStaticRows(host(), bin, { fontSize: 12 });
    const rows = [...view.element.children] as HTMLElement[];
    expect(rows.map((r) => r.tagName)).toEqual(Array(6).fill('DIV'));
    expect(rows.map((r) => r.dataset.rowId)).toEqual(['0', '1', '2', '3', '4', '5']);
    expect(rows[0].dataset.mark).toBe('prompt');
    expect('wrapped' in rows[3].dataset).toBe(true);
    expect(view.element.style.fontSize).toBe('12px');

    const [prompt, red, , bg] = runSpans(rows[0]);
    expect(prompt.textContent).toBe('$ ');
    expect(red.style.color.toLowerCase()).toBe(defaultTheme.red.toLowerCase());
    expect(red.style.fontWeight).toBe('bold');
    expect(bg.style.backgroundColor).toBe('#010203');
    expect(rows[0].textContent).toBe('$ red bg');
  });

  it('without a 2D context: wide cells keep two cells and clusters one box', () => {
    const view = renderStaticRows(host(), bin);
    const row = view.element.children[1];
    const wide = [...row.querySelectorAll('span span')] as HTMLElement[];
    expect(wide.map((w) => w.textContent)).toEqual(['한', '글', '\u{1F469}‍\u{1F4BB}']);
    expect(wide.every((w) => w.style.width === '16.8px' && w.style.display === 'inline-block')).toBe(true);
    expect(row.textContent).toBe('한글 \u{1F469}‍\u{1F4BB} é|');
  });

  it('OSC 8 runs are anchors with data-uri and no href', () => {
    const view = renderStaticRows(host(), bin);
    const a = view.element.querySelector('a')!;
    expect(a.dataset.uri).toBe('https://moum.dev/x');
    expect(a.hasAttribute('href')).toBe(false);
    expect(a.textContent).toBe('link');
    // underline (4) + inverse (8): the default colours swap.
    const ul = runSpans(view.element.children[2])[2];
    expect(ul.textContent).toBe('ul');
    expect(ul.style.backgroundImage.match(/linear-gradient/g)).toHaveLength(1);
    expect(ul.style.color.toLowerCase()).toBe(defaultTheme.background.toLowerCase());
    expect(ul.style.backgroundColor.toLowerCase()).toBe(defaultTheme.foreground.toLowerCase());
  });

  it('a tab takes the cells up to its stop, and is one character in the text', () => {
    const frame = wireFrame('rows', {
      cols: 20,
      lines: [
        { y: 0, id: 1, runs: [{ x: 0, text: 'a\t      b' }] },
        // In colour: the blanks it passed have none, and are in another run or in none.
        { y: 0, id: 2, runs: [{ x: 0, text: 'a\t', fg: '#010203' }, { x: 8, text: 'b' }] },
        { y: 0, id: 3, runs: [{ x: 0, text: 'a\t', fg: '#010203' }, { x: 2, text: '      b' }] },
      ],
    });
    const view = renderStaticRows(host(), frame);
    expect(view.text()).toBe('a\tb\na\tb\na\tb');
    for (const row of view.element.children) {
      const boxes = [...row.querySelectorAll('span')].filter((s) => s.style.display === 'inline-block');
      const cells = boxes.reduce((n, b) => n + Math.round(parseFloat(b.style.width) / 8.4), 0);
      expect([row.textContent, cells]).toEqual(['a\tb', 7]);
    }
  });

  it('text(): a wide character that did not fit leaves no blank, nor does a tab', () => {
    const lines = ['abcdefghi', '한글', 'abcdefgh\t', '한글', 'x'.repeat(10), 'abcdef\t', '    z'].map((text, i) => {
      const widths = [...text].map((c) => (c >= '가' ? 2 : 1));
      return { y: 0, id: i, wrapped: [0, 2, 4, 5].includes(i), runs: [{ x: 0, text, widths }] };
    });
    // The last tab was written at column 16 of a longer row.
    expect(renderStaticRows(host(), wireFrame('rows', { cols: 10, lines })).text()).toBe(`abcdefghi한글\nabcdefgh\t한글\n${'x'.repeat(10)}abcdef\tz`);
    // Blanks of a tab in no run: what is drawn is what is copied.
    const [red, next] = [{ x: 8, text: 'red' }, { x: 0, text: '한xyz\t       q', widths: [2, ...'xyz\t       q'].map((w) => (w === 2 ? 2 : 1)) }];
    const el = host();
    const text = renderStaticRows(el, wireFrame('rows', { cols: 12, lines: [{ y: 0, id: 0, wrapped: true, runs: [{ x: 0, text: 'a\t' }, red] }, { y: 1, id: 1, runs: [next] }] })).text();
    expect([text, el.querySelector('[data-row-id="1"]')!.textContent]).toEqual(['a\tred한xyz\tq', '한xyz\tq']);
  });

  it('text(): soft-wrapped rows join, trailing blanks drop', () => {
    const view = renderStaticRows(host(), bin);
    expect(view.text()).toBe(
      ['$ red bg', '한글 \u{1F469}‍\u{1F4BB} é|', 'link ul', '012345678901234567890123' + '4567', ''].join('\n'),
    );
  });

  it('orders a rows answer by id, honours dim/italic/strike/hidden, and keeps nothing after dispose', () => {
    const frame = wireFrame('rows', {
      cols: 8,
      lines: [
        { y: 0, id: 41, runs: [{ x: 2, text: 'b', flags: RUN_ITALIC | RUN_STRIKE }] },
        { y: 0, id: 40, wrapped: true, runs: [{ x: 0, text: 'ab ', flags: RUN_DIM }] },
        { y: 0, id: 43, runs: [{ x: 0, text: 'pw', flags: RUN_HIDDEN | RUN_BOLD | RUN_INVERSE | RUN_UNDERLINE }] },
      ],
    });
    const p = host();
    const view = renderStaticRows(p, frame);
    const rows = [...view.element.children] as HTMLElement[];
    expect(rows.map((r) => r.dataset.rowId)).toEqual(['40', '41', '43']);
    const dim = runSpans(rows[0])[0];
    expect(dim.style.opacity).toBe('0.6');
    const it2 = runSpans(rows[1])[0];
    expect([it2.style.fontStyle, it2.style.backgroundImage.includes('linear-gradient')]).toEqual(['italic', true]);
    expect(rows[1].textContent).toBe('  b');
    const hidden = runSpans(rows[2])[0];
    expect(hidden.style.color).toBe('transparent');
    expect(hidden.style.backgroundImage).toBe(''); // nor its underline
    // 40 wraps onto 41 (padded to 8 columns); 42 is missing, so 43 starts a line.
    expect(view.text()).toBe('ab      ' + '  b' + '\n' + 'pw');
    view.dispose();
    expect(p.children).toHaveLength(0);
  });

  it('refuses frames that do not decode', () => {
    expect(() => renderStaticRows(host(), new Uint8Array([WIRE_VERSION, 3, 0]))).toThrow(WireError);
    expect(parent.children).toHaveLength(0);
  });
});

describe('renderStaticRows on the grid of the canvas', () => {
  const getContext = HTMLCanvasElement.prototype.getContext;
  const toDataURL = HTMLCanvasElement.prototype.toDataURL;
  let ctx: RecordingContext;
  let pictures = 0;
  beforeEach(() => {
    vi.stubGlobal('devicePixelRatio', 2);
    ctx = installRecordingContext();
    const wide = (c: string) => /[\u1100-\uffff]/.test(c) && !/[\u2500-\u259f]/.test(c);
    // Primary letters 0.6em, Hangul 0.9em, Thai 0.7em, emoji 1.2em.
    ctx.textWidth = (t, px) => [...t].reduce((n, c) => n + px * (c > '\uffff' ? 1.2 : /[ก-๙]/.test(c) ? 0.7 : wide(c) ? 0.9 : 0.6), 0);
    pictures = 0;
    HTMLCanvasElement.prototype.toDataURL = () => `data:image/png;base64,${++pictures}`;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    HTMLCanvasElement.prototype.getContext = getContext;
    HTMLCanvasElement.prototype.toDataURL = toDataURL;
  });
  const font = { fontFamily: 'Primary', fontSize: 14, lineHeight: 1.2 };
  type Run = { x: number; text: string; widths?: number[]; fg?: string; bg?: string; flags?: number };
  const draw = (runs: Run[], options = {}, family = 'Primary') =>
    renderStaticRows(host(), wireFrame('rows', { cols: 40, lines: [{ y: 0, id: 1, runs }] }), { ...font, fontFamily: family, ...options }).element;
  const rowOf = (el: HTMLElement) => el.firstElementChild as HTMLElement;

  it('has the cell the canvas has', () => {
    const el = draw([{ x: 0, text: 'ab' }]);
    const canvas = new CanvasRenderer(new RemoteScreen(4, 2), font);
    expect([canvas.cellWidth, canvas.cellHeight]).toEqual([8.5, 17]);
    expect(rowOf(el).style.height).toBe('17px');
    expect(el.style.lineHeight).toBe('17px');
    expect(parseFloat(el.style.letterSpacing)).toBeCloseTo(8.5 - 8.4, 3);
    expect(rowOf(el).innerHTML).not.toContain('inline-block'); // letters stay one piece of text
    canvas.dispose();
  });

  it('spreads Hangul over its cells as one larger run', () => {
    const run = rowOf(draw([{ x: 0, text: 'a한글', widths: [1, 2, 2] }])).firstElementChild!;
    const [hangul] = run.children as unknown as HTMLElement[];
    expect(run.children).toHaveLength(1);
    expect(hangul.textContent).toBe('한글');
    const size = parseFloat(hangul.style.fontSize);
    expect(size).toBeGreaterThan(16);
    // Its advance and the spacing make two cells, and the gap is split over both sides.
    expect(size * 0.9 + parseFloat(hangul.style.letterSpacing)).toBeCloseTo(17, 2);
    expect(parseFloat(hangul.style.left)).toBeCloseTo((17 - size * 0.9) / 2, 2);
    expect(hangul.style.lineHeight).toBe('0');
  });

  it('draws box characters as pictures under their own text, one element and one picture per stretch', () => {
    const el = draw([{ x: 0, text: '┌───┐ ───', fg: 'ansi:1' }]);
    const shapes = [...rowOf(el).firstElementChild!.children] as HTMLElement[];
    expect(shapes.map((s) => [s.textContent, s.style.width])).toEqual([['┌', '8.5px'], ['───', '25.5px'], ['┐', '8.5px'], ['───', '25.5px']]);
    expect(shapes.every((s) => s.style.color === 'transparent' && s.style.height === '17px')).toBe(true);
    expect(shapes[1].style.backgroundImage).toBe(shapes[3].style.backgroundImage);
    expect(shapes[1].style.backgroundImage).toMatch(/^var\(--rio-shape-/);
    expect(pictures).toBe(3);
    expect(el.textContent).toBe('┌───┐ ───');
    expect(new Set(shapes.map((s) => s.style.backgroundImage)).size).toBe(3);
    // Another colour is another picture, a hidden one none.
    const [red, green, hidden] = runSpans(rowOf(draw([
      { x: 0, text: '─', fg: 'ansi:1' }, { x: 1, text: '─', fg: 'ansi:2' }, { x: 2, text: '─', flags: RUN_HIDDEN },
    ]))).map((run) => (run.firstElementChild as HTMLElement).style.backgroundImage);
    expect(pictures).toBe(4);
    expect(red).not.toBe(green);
    expect(hidden).toBe('');
  });

  it('keeps a word of another font in one box, narrowed when it is too wide', () => {
    const run = rowOf(draw([{ x: 0, text: 'กขค ok' }])).firstElementChild!;
    const [word] = run.children as unknown as HTMLElement[];
    expect([word.textContent, word.style.width]).toEqual(['กขค', '25.5px']);
    expect(word.style.transform).toBe(`scaleX(${+(25.5 / (3 * 9.8)).toFixed(4)})`);
  });

  it('gives an emoji a box of two cells', () => {
    const run = rowOf(draw([{ x: 0, text: '🚀🚀', widths: [2, 2] }])).firstElementChild!;
    expect([...run.children].map((c) => [c.textContent, (c as HTMLElement).style.width])).toEqual([['🚀', '17px'], ['🚀', '17px']]);
  });

  it('covers whole cells with backgrounds and underlines, wide letters too', () => {
    const [bg, under] = runSpans(rowOf(draw([
      { x: 0, text: 'a한', widths: [1, 2], bg: 'ansi:4' },
      { x: 3, text: '한b', widths: [2, 1], flags: RUN_UNDERLINE | RUN_STRIKE },
    ])));
    for (const el of [bg, under]) expect([el.style.display, el.style.width, el.style.height]).toEqual(['inline-block', '25.5px', '17px']);
    expect(under.style.backgroundImage.match(/linear-gradient/g)).toHaveLength(2);
    expect(under.style.backgroundPosition).toBe('0px 15px, 0px 8.5px');
  });

  it('lets signs join only where some stand in a row', () => {
    const run = rowOf(draw([{ x: 0, text: 'a-b -> c' }])).firstElementChild!;
    expect([...run.children].map((c) => [c.textContent, (c as HTMLElement).style.textRendering])).toEqual([['->', 'auto']]);
    expect(run.textContent).toBe('a-b -> c');
  });

  it('uses the weights and the spacing it is given', () => {
    const el = draw([{ x: 0, text: 'a', flags: RUN_BOLD }], { fontWeight: 300, fontWeightBold: 600, letterSpacing: 2 });
    expect([el.style.fontWeight, runSpans(rowOf(el))[0].style.fontWeight]).toEqual(['300', '600']);
    expect(parseFloat(el.style.letterSpacing)).toBeCloseTo(10.5 - 8.4, 3);
  });

  it('measures again when a font arrived or the display changed', () => {
    const one = draw([{ x: 0, text: 'ab' }], {}, 'Late');
    const before = one.style.letterSpacing;
    ctx.textWidth = (t, px) => [...t].length * px * 0.5;
    const later = draw([{ x: 0, text: 'ab' }], {}, 'Late');
    expect(parseFloat(before)).toBeCloseTo(0.1, 3);
    expect(parseFloat(later.style.letterSpacing)).toBeCloseTo(0, 3); // 7px letters on 7px cells
    const height = () => rowOf(draw([{ x: 0, text: 'ab' }], { lineHeight: 1.25 }, 'Late')).style.height;
    expect(height()).toBe('17.5px');
    vi.stubGlobal('devicePixelRatio', 1);
    expect(height()).toBe('18px');
  });

  it('lets the browser skip the inner pieces of a long drawing, and those keep their size', () => {
    const long = (n: number, cols = 20) => renderStaticRows(host(), wireFrame('rows', {
      cols, lines: Array.from({ length: n }, (_, y) => ({ y, runs: [{ x: 0, text: y === 60 ? 'a'.repeat(12) : 'ab' }] })),
    }), { fontSize: 14, lineHeight: 1.2, fontFamily: 'Mono' });
    const rowsOf = (el: Element) => [...el.querySelectorAll('[data-row-id]')].map((r) => (r as HTMLElement).dataset.rowId);

    const short = long(100).element;
    expect([...short.children].every((row) => 'rowId' in (row as HTMLElement).dataset)).toBe(true);

    const view = long(110);
    const pieces = [...view.element.children] as HTMLElement[];
    expect(pieces.map((p) => [p.children.length, p.style.contentVisibility || 'plain'])).toEqual([
      [25, 'plain'], [25, 'auto'], [25, 'auto'], [25, 'auto'], [10, 'plain'],
    ]);
    expect(rowsOf(view.element)).toEqual(Array.from({ length: 110 }, (_, i) => String(i)));
    expect(view.text().split('\n')).toHaveLength(110);
    // Room for what letters draw outside their row, taken back by the margins.
    const room = (p: HTMLElement) => parseFloat(p.style.paddingTop) || 0;
    expect(room(pieces[1])).toBeGreaterThan(4);
    pieces.forEach((p, i) => expect((parseFloat(p.style.marginTop) || 0) + room(p) + (i ? room(pieces[i - 1]) : 0)).toBe(0));
    // As wide as the widest row of all, and a cell for a symbol that uses the blank after it.
    const cell = parseFloat(pieces[1].style.minWidth) / 13;
    expect(cell).toBeGreaterThan(5);
    expect(pieces[1].style.containIntrinsicSize).toBe(`${pieces[1].style.minWidth} ${25 * parseFloat((pieces[1].children[0] as HTMLElement).style.height)}px`);
    expect(parseFloat((long(110, 12).element.children[1] as HTMLElement).style.minWidth)).toBeCloseTo(12 * cell, 3);
    // The mouse finds the rows, not the room of the next piece over them.
    expect([pieces[1].style.pointerEvents, (pieces[1].children[0] as HTMLElement).style.pointerEvents]).toEqual(['none', 'auto']);
  });

  it('leaves nothing but the rows in the parent', () => {
    draw([{ x: 0, text: 'ab' }]);
    expect(parent.children).toHaveLength(1);
  });
});
