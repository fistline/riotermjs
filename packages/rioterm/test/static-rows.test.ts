// @vitest-environment happy-dom
//
// renderStaticRows: a frame's rows as plain DOM without a terminal
// instance (command blocks, transcripts).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { RUN_BOLD, RUN_DIM, RUN_HIDDEN, RUN_INVERSE, RUN_ITALIC, RUN_STRIKE, RUN_UNDERLINE, WIRE_VERSION, WireError, defaultTheme, renderStaticRows } from '../src/remote-entry.js';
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

  it('gives wide cells a 2ch box and keeps clusters in one cell', () => {
    const view = renderStaticRows(host(), bin);
    const row = view.element.children[1];
    const wide = [...row.querySelectorAll('span span')] as HTMLElement[];
    expect(wide.map((w) => w.textContent)).toEqual(['한', '글', '\u{1F469}‍\u{1F4BB}']);
    expect(wide.every((w) => w.style.width === '2ch' && w.style.display === 'inline-block')).toBe(true);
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
    expect(ul.style.textDecoration).toBe('underline');
    expect(ul.style.color.toLowerCase()).toBe(defaultTheme.background.toLowerCase());
    expect(ul.style.backgroundColor.toLowerCase()).toBe(defaultTheme.foreground.toLowerCase());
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
    expect([it2.style.fontStyle, it2.style.textDecoration]).toEqual(['italic', 'line-through']);
    expect(rows[1].textContent).toBe('  b');
    const hidden = runSpans(rows[2])[0];
    expect(hidden.style.color).toBe('transparent');
    expect(hidden.style.textDecoration).toBe('underline');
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
