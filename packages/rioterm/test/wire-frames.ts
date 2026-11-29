// Frame builders for tests: fill the v1 fields a test does not care about.

import type { WireFrame, WireLine } from '../src/wire.js';

export type LooseLine = Omit<WireLine, 'id'> & { id?: number };
export type LooseFrame = Partial<Omit<WireFrame, 'lines'>> & { lines?: LooseLine[] };

export const cursorAt = (row = 0, col = 0) => ({ row, col, visible: true, shape: 'block' as const, blinking: false });
export const NO_MODES = { mouse: 'none', wheelToProgram: false, bracketedPaste: false, focusEvents: false } as const;

/** A v1 frame; line ids default to topId + y (rows answers: give ids). */
export function wireFrame(type: WireFrame['type'], f: LooseFrame = {}): WireFrame {
  const topId = f.topId ?? 0;
  const lines = (f.lines ?? []).map((l) => ({ ...l, id: l.id ?? topId + l.y }) as WireLine);
  return {
    seq: 1,
    epoch: 0,
    cols: 10,
    rows: 4,
    scrollbackLen: 0,
    cursor: cursorAt(),
    altScreen: false,
    links: [],
    ...f,
    modes: { ...NO_MODES, ...f.modes },
    type,
    topId,
    lines,
  };
}
