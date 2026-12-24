// @vitest-environment happy-dom
//
// CanvasRenderer frame contract: only dirty rows repaint, wide glyphs
// stay inside their two cells, and the cursor covers a wide cell whole.

import { beforeAll, describe, expect, it } from 'vitest';

import { CanvasRenderer, defaultTheme, type PaintInfo } from '../src/index.js';
import { installRecordingContext } from './canvas-context.js';
import { ensureWasm, makeTerminal } from './helpers.js';

beforeAll(ensureWasm);

describe('CanvasRenderer', () => {
  it('repaints only the rows that changed after the first frame', () => {
    const ctx = installRecordingContext();
    const term = makeTerminal({ cols: 20, rows: 6 });
    const paints: PaintInfo[] = [];
    const renderer = new CanvasRenderer(term, { glyphCache: 'off', onPaint: (p) => paints.push(p) });
    term.write('one\r\ntwo\r\nthree');
    renderer.render();
    expect(paints.at(-1)!.rows).toBe(6);
    ctx.take();

    // Same row as the cursor: one row repaints, nothing else.
    term.write('!');
    renderer.render();
    expect(paints.at(-1)!.rows).toBe(1);
    const texts = ctx.take().filter((c) => c.op === 'fillText').map((c) => c.args[0]);
    expect(texts).toContain('!');
    expect(texts).not.toContain('o');

    // Idle frame: nothing to repaint.
    renderer.render();
    expect(paints.at(-1)!.rows).toBe(0);
    renderer.dispose();
    term.dispose();
  });

  it('moving the cursor repaints the old and the new cursor rows', () => {
    installRecordingContext();
    const term = makeTerminal({ cols: 20, rows: 6 });
    const paints: PaintInfo[] = [];
    const renderer = new CanvasRenderer(term, { glyphCache: 'off', onPaint: (p) => paints.push(p) });
    renderer.render();
    term.write('\x1b[4;1H');
    renderer.render();
    expect(paints.at(-1)!.rows).toBe(2);
    renderer.dispose();
    term.dispose();
  });

  it('fits a wide glyph to its two cells and covers it with the block cursor, drawn the same way', () => {
    const ctx = installRecordingContext();
    ctx.textWidth = (t, px) => (t === '한' ? 0.9 * px : 0.6 * px);
    const term = makeTerminal({ cols: 20, rows: 2 });
    const renderer = new CanvasRenderer(term, { glyphCache: 'off' });
    term.write('한a\x1b[1;1H');
    renderer.render();
    const calls = ctx.take();
    // 1.2 x 14px is the limit of the enlargement; the rest of the two cells is split left and right.
    const [glyph, under] = calls.filter((c) => c.op === 'fillText' && c.args[0] === '한');
    expect(glyph.font).toMatch(/^16.8px /);
    expect(glyph.args[1]).toBeCloseTo((renderer.cellWidth * 2 - 0.9 * 16.8) / 2, 5);
    expect([under.font, under.args]).toEqual([glyph.font, glyph.args]);
    expect(under.fillStyle).not.toBe(glyph.fillStyle);
    const cursor = calls.find((c) => c.op === 'fillRect' && c.fillStyle === defaultTheme.cursor);
    expect(cursor?.args).toEqual([0, 0, renderer.cellWidth * 2, renderer.cellHeight]);
    renderer.dispose();
    term.dispose();
  });

  it('hidden text stays hidden under the block cursor', () => {
    const ctx = installRecordingContext();
    const term = makeTerminal({ cols: 20, rows: 2 });
    const renderer = new CanvasRenderer(term, {});
    term.write('\x1b[8msecret\x1b[1;1H');
    renderer.render();
    expect(ctx.take().filter((c) => c.op === 'fillText')).toEqual([]);
    renderer.dispose();
    term.dispose();
  });

  it('blinks the cursor locally by repainting only its row', async () => {
    installRecordingContext();
    const term = makeTerminal({ cols: 20, rows: 4 });
    const paints: PaintInfo[] = [];
    const renderer = new CanvasRenderer(term, { cursorBlink: true, onPaint: (p) => paints.push(p) });
    // librio reports full damage until the first write; settle it first.
    term.write('x');
    renderer.render();
    const before = paints.length;
    await new Promise((r) => setTimeout(r, 600));
    renderer.render();
    // The blink tick (painted by its own frame or by this one) touches only
    // the cursor row.
    const after = paints.slice(before).map((p) => p.rows);
    expect(after).toContain(1);
    expect(Math.max(...after)).toBe(1);
    renderer.dispose();
    term.dispose();
  });
});
