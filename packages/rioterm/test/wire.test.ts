// Wire v2 codec against the reference encoder's golden pair (moum-ops
// core/terminal-vt/tests/fixtures/wire): the .bin decodes to exactly the
// .json, every failure mode of WIRE.md is a WireError, and encodeFrame is
// the byte-exact inverse.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { WIRE_VERSION, WireError, decodeFrame, encodeFrame, runCells, type WireFrame } from '../src/wire.js';
import { cursorAt, wireFrame } from './wire-frames.js';

const fixture = (name: string) => new URL(`./fixtures/wire/${name}`, import.meta.url);
const bin = new Uint8Array(readFileSync(fixture('rich-snapshot.bin')));
const json = JSON.parse(readFileSync(fixture('rich-snapshot.json'), 'utf8')) as WireFrame;

describe('decodeFrame (binary v2)', () => {
  it('decodes the golden snapshot to exactly the golden JSON (omitted fields stay omitted)', () => {
    expect(decodeFrame(bin)).toStrictEqual(json);
    // ArrayBuffer and a view into a larger buffer read the same bytes.
    expect(decodeFrame(bin.slice().buffer)).toStrictEqual(json);
    const padded = new Uint8Array(bin.length + 8);
    padded.set(bin, 4);
    expect(decodeFrame(padded.subarray(4, 4 + bin.length))).toStrictEqual(json);
  });

  it('every strict prefix fails with WireError', () => {
    for (let n = 0; n < bin.length; n++) {
      expect(() => decodeFrame(bin.subarray(0, n)), `prefix ${n}`).toThrow(WireError);
    }
  });

  it('rejects an unknown version or kind, and trailing bytes', () => {
    // v1 (no blink bit) is refused, not read as v2: WIRE.md has no "ignore reserved bits" rule.
    const v1 = bin.slice();
    v1[0] = 1;
    expect(() => decodeFrame(v1)).toThrow(/version 1/);
    const v3 = bin.slice();
    v3[0] = 3;
    expect(() => decodeFrame(v3)).toThrow(/version 3/);
    const k9 = bin.slice();
    k9[1] = 9;
    expect(() => decodeFrame(k9)).toThrow(WireError);
    const trailing = new Uint8Array([...bin, 0]);
    expect(() => decodeFrame(trailing)).toThrow(/trailing/);
  });

  it('rejects invalid UTF-8 and a width > 2', () => {
    const one = (text: Uint8Array, widths?: number[]) => {
      // Snapshot header (24x6, no title, no links), one line, one run.
      const head = [WIRE_VERSION, 1, 0, 0, 0, 24, 6, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1];
      const run = [0, widths ? 0x80 : 0, 0, 0, 0, text.length, ...text, ...(widths ?? [])];
      return new Uint8Array([...head, ...run]);
    };
    expect(decodeFrame(one(new TextEncoder().encode('ab'), [1, 2])).lines[0].runs[0]).toStrictEqual({ x: 0, text: 'ab', widths: [1, 2] });
    expect(() => decodeFrame(one(new Uint8Array([0xc3, 0x28])))).toThrow(/UTF-8/);
    expect(() => decodeFrame(one(new TextEncoder().encode('ab'), [1, 3]))).toThrow(/width > 2/);
    // Shorter widths than code points: the frame ends inside the list.
    expect(() => decodeFrame(one(new TextEncoder().encode('abc'), [1, 1]))).toThrow(WireError);
  });

  it('a rows answer carries ids, not viewport rows', () => {
    const rows = wireFrame('rows', {
      seq: 7,
      epoch: 3,
      topId: 1000,
      lines: [
        { y: 0, id: 12, runs: [{ x: 0, text: 'old' }] },
        { y: 0, id: 13, wrapped: true, mark: 'promptcontinuation', runs: [] },
      ],
    });
    const back = decodeFrame(encodeFrame(rows));
    expect(back.lines.map((l) => [l.y, l.id, l.mark])).toEqual([[0, 12, undefined], [0, 13, 'promptcontinuation']]);
    expect(back).toStrictEqual(rows);
  });
});

describe('decodeFrame (debug JSON / objects)', () => {
  it('passes the JSON form through, filling the omitted empty links table', () => {
    expect(decodeFrame(JSON.stringify(json))).toStrictEqual(json);
    const noLinks = { ...json, links: undefined } as unknown as WireFrame;
    delete (noLinks as Partial<WireFrame>).links;
    expect(decodeFrame(noLinks).links).toEqual([]);
  });

  it('rejects v0 shapes and mismatched widths', () => {
    expect(() => decodeFrame('{')).toThrow(WireError);
    // v0: no epoch/topId, boolean mouse mode, rowId lines.
    const v0 = { type: 'damage', seq: 2, cursor: { row: 0, col: 0, visible: true }, modes: { mouse: true }, lines: [{ y: 0, rowId: 7, runs: [] }] };
    expect(() => decodeFrame(v0 as unknown as WireFrame)).toThrow(WireError);
    const bad = wireFrame('snapshot', { lines: [{ y: 0, runs: [{ x: 0, text: 'abc', widths: [1] }] }] });
    expect(() => decodeFrame(bad)).toThrow(/widths/);
    const long = wireFrame('snapshot', { lines: [{ y: 0, runs: [{ x: 0, text: 'a', widths: [1, 1] }] }] });
    expect(() => decodeFrame(long)).toThrow(/widths/);
  });
});

describe('encodeFrame', () => {
  it('is the byte-exact inverse of the reference encoder', () => {
    expect(encodeFrame(decodeFrame(bin))).toEqual(bin);
    expect(encodeFrame(json)).toEqual(bin);
  });

  it('round-trips a damage frame (no title, alt screen, modes, cursor shape, big ids)', () => {
    const damage = wireFrame('damage', {
      seq: 2 ** 40 + 5,
      epoch: 9,
      topId: 300_000,
      cols: 120,
      rows: 40,
      scrollbackLen: 299_960,
      cursor: { ...cursorAt(39, 119), visible: false, shape: 'underline' },
      altScreen: true,
      modes: { mouse: 'motion', wheelToProgram: true, bracketedPaste: true, focusEvents: true },
      links: [{ id: 3, uri: 'file:///tmp/한' }],
      lines: [
        { y: 39, runs: [{ x: 2, text: 'x', fg: '#ff0080', bg: 'ansi:255', flags: 127, link: 3 }] },
        { y: 0, mark: 'prompt', runs: [] },
      ],
    });
    const bytes = encodeFrame(damage);
    expect(decodeFrame(bytes)).toStrictEqual(damage);
    expect(decodeFrame(bytes).lines[0].id).toBe(300_039);
    expect(encodeFrame(decodeFrame(bytes))).toEqual(bytes);
  });
});

describe('runCells', () => {
  it('splits by per-code-point widths: 0 joins the previous cell', () => {
    const run = json.lines[1].runs[0];
    expect(runCells(run)).toEqual([
      ['한', 2],
      ['글', 2],
      [' ', 1],
      ['\u{1F469}\u200D\u{1F4BB}', 2],
      [' ', 1],
      ['e\u0301', 1],
      ['|', 1],
    ]);
    expect(runCells({ x: 0, text: 'ab' })).toEqual([['a', 1], ['b', 1]]);
    expect(runCells({ x: 0, text: 'ab', widths: [1] })).toBeUndefined();
  });
});

describe('cursor bits (v2)', () => {
  it('bit 4 is the blink state; the other bits keep their v1 meaning', () => {
    for (const blinking of [false, true]) {
      const f = wireFrame('snapshot', { cursor: { row: 1, col: 2, visible: true, shape: 'bar', blinking }, altScreen: true });
      const bytes = encodeFrame(f);
      const back = decodeFrame(bytes);
      expect(back.cursor).toEqual({ row: 1, col: 2, visible: true, shape: 'bar', blinking });
      expect(back.altScreen).toBe(true);
    }
    // An encoder input without `blinking` writes bit 4 clear.
    const plain = wireFrame('snapshot', { cursor: { row: 0, col: 0, visible: true, shape: 'block' } });
    expect(decodeFrame(encodeFrame(plain)).cursor.blinking).toBe(false);
  });
});
