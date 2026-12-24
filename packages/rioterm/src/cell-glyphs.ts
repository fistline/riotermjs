// Box drawing, blocks, braille and Powerline symbols, drawn as geometry.
//
// A font draws these inside its own metrics, so lines of neighbouring cells
// miss each other by a fraction of a pixel (visible seams in tables, frames
// and progress bars). Terminals draw them on the cell instead. This is a
// port of Rio's sugarloaf/src/sprite (rio.rev), MIT, Copyright (c)
// 2022-present Raphael Amorim — the same shapes Rio's native renderer uses.
//
// Everything is computed in whole device pixels of one cell, so strokes of
// adjacent cells land on the same pixel rows and columns.

/** Up, right, down, left stroke of U+2500..257F: 0 none, 1 light, 2 heavy, 3 double; ---- is drawn another way. */
const LINES = (
  '0101 0202 1010 2020 ---- ---- ---- ---- ---- ---- ---- ---- 0110 0210 0120 0220 ' +
  '0011 0012 0021 0022 1100 1200 2100 2200 1001 1002 2001 2002 1110 1210 2110 1120 ' +
  '2120 2210 1220 2220 1011 1012 2011 1021 2021 2012 1022 2022 0111 0112 0211 0212 ' +
  '0121 0122 0221 0222 1101 1102 1201 1202 2101 2102 2201 2202 1111 1112 1211 1212 ' +
  '2111 1121 2121 2112 2211 1122 1221 2212 1222 2122 2221 2222 ---- ---- ---- ---- ' +
  '0303 3030 0310 0130 0330 0013 0031 0033 1300 3100 3300 1003 3001 3003 1310 3130 ' +
  '3330 1013 3031 3033 0313 0131 0333 1303 3101 3303 1313 3131 3333 ---- ---- ---- ' +
  '---- ---- ---- ---- 0001 1000 0100 0010 0002 2000 0200 0020 0201 1020 0102 2010'
).split(' ');

export function isCellGlyph(cp: number): boolean {
  if (cp < 0x2500) return false;
  return (
    cp <= 0x259f ||
    (cp >= 0x2800 && cp <= 0x28ff) ||
    (cp >= 0xe0b0 && cp <= 0xe0bf) ||
    cp === 0xe0d2 ||
    cp === 0xe0d4
  );
}

type Ctx = CanvasRenderingContext2D;
type Rect = (x0: number, y0: number, x1: number, y1: number) => void;
type Point = [number, number];

/**
 * Draw `cp` in the current fillStyle into the cell at (x, y) of size
 * w x h, all in device pixels. `dpr` is the scale of the context.
 */
export function drawCellGlyph(ctx: Ctx, cp: number, x: number, y: number, w: number, h: number, dpr: number): void {
  const rect: Rect = (x0, y0, x1, y1) => {
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(w, x1);
    y1 = Math.min(h, y1);
    if (x1 > x0 && y1 > y0) ctx.fillRect((x + x0) / dpr, (y + y0) / dpr, (x1 - x0) / dpr, (y1 - y0) / dpr);
  };
  /** Strokes that meet overlap: filled as one shape, or a dim one would be darker there. */
  const joined = (draw: (add: Rect) => void) => {
    ctx.beginPath();
    draw((x0, y0, x1, y1) => {
      if (x1 > x0 && y1 > y0) ctx.rect((x + x0) / dpr, (y + y0) / dpr, (x1 - x0) / dpr, (y1 - y0) / dpr);
    });
    ctx.fill();
  };
  if (cp >= 0x2800 && cp <= 0x28ff) return braille(cp, w, h, rect);
  if (cp >= 0x2596 && cp <= 0x259f) return joined((add) => quadrants(cp, w, h, add));
  if (cp >= 0x2580 && cp <= 0x2595) return block(ctx, cp, w, h, rect);
  const light = Math.max(1, Math.round(h / 16));
  const heavy = light * 2;
  const lines = LINES[cp - 0x2500];
  if (lines && lines !== '----') return joined((add) => boxLines(lines, w, h, light, heavy, add));
  if (cp >= 0x2504 && cp <= 0x250b) {
    const i = cp - 0x2504;
    return dashes(i < 4 ? 3 : 4, i & 1 ? heavy : light, Math.max(light, 4), (i & 2) !== 0, w, h, light, rect);
  }
  if (cp >= 0x254c && cp <= 0x254f) {
    const i = cp - 0x254c;
    return dashes(2, i & 1 ? heavy : light, i === 0 ? light : heavy, i >= 2, w, h, light, rect);
  }

  // Curves and diagonals: anti-aliased paths, cut at the cell (their strokes
  // would leave ink in the neighbours, which repaint on their own).
  const at = ([px, py]: Point): Point => [(x + px) / dpr, (y + py) / dpr];
  ctx.save();
  ctx.beginPath();
  ctx.rect(x / dpr, y / dpr, w / dpr, h / dpr);
  ctx.clip();
  ctx.strokeStyle = ctx.fillStyle;
  ctx.lineWidth = light / dpr;
  const add = (points: Point[]) => points.forEach((p, i) => (i ? ctx.lineTo(...at(p)) : ctx.moveTo(...at(p))));
  const path = (points: Point[], fill: boolean) => {
    ctx.beginPath();
    add(points);
    if (!fill) return ctx.stroke();
    ctx.closePath();
    ctx.fill();
  };
  // Diagonals run half a pixel past the corners so tiled ones join.
  const sx = 0.5 * Math.min(1, w / h);
  const sy = 0.5 * Math.min(1, h / w);
  const rising: Point[] = [[w + sx, -sy], [-sx, h + sy]];
  const falling: Point[] = [[-sx, -sy], [w + sx, h + sy]];
  /** Mirror a point for the left-pointing variants. */
  const flip = cp === 0xe0b2 || cp === 0xe0b3 || cp === 0xe0b6 || cp === 0xe0b7 || cp === 0xe0d4;
  const m = (px: number, py: number): Point => [flip ? w - px : px, py];

  switch (cp) {
    case 0x256d: // rounded corners
    case 0x256e:
    case 0x256f:
    case 0x2570: {
      const cx = (Math.max(0, w - light) >> 1) + light / 2;
      const cy = (Math.max(0, h - light) >> 1) + light / 2;
      const r = Math.min(w, h) / 2;
      const right = cp === 0x256d || cp === 0x2570 ? 1 : -1;
      const down = cp <= 0x256e ? 1 : -1;
      ctx.beginPath();
      ctx.moveTo(...at([cx, down > 0 ? h : 0]));
      ctx.lineTo(...at([cx, cy + down * r]));
      ctx.bezierCurveTo(
        ...at([cx, cy + down * 0.25 * r]),
        ...at([cx + right * 0.25 * r, cy]),
        ...at([cx + right * r, cy]),
      );
      ctx.lineTo(...at([right > 0 ? w : 0, cy]));
      ctx.stroke();
      break;
    }
    case 0x2571:
    case 0xe0bb:
    case 0xe0bd:
      path(rising, false);
      break;
    case 0x2572:
    case 0xe0b9:
    case 0xe0bf:
      path(falling, false);
      break;
    case 0x2573:
      ctx.beginPath();
      add(rising);
      add(falling);
      ctx.stroke();
      break;
    case 0xe0b0: // Powerline separators
    case 0xe0b2:
      path([m(0, 0), m(w, h / 2), m(0, h)], true);
      break;
    case 0xe0b1:
    case 0xe0b3:
      path([m(0, 0), m(w, h / 2), m(0, h)], false);
      break;
    case 0xe0b4: // rounded caps
    case 0xe0b5:
    case 0xe0b6:
    case 0xe0b7: {
      const r = Math.min(w, h / 2);
      const c = (r * (Math.SQRT2 - 1) * 4) / 3;
      ctx.beginPath();
      ctx.moveTo(...at(m(0, 0)));
      ctx.bezierCurveTo(...at(m(c, 0)), ...at(m(r, r - c)), ...at(m(r, r)));
      ctx.lineTo(...at(m(r, h - r)));
      ctx.bezierCurveTo(...at(m(r, h - r + c)), ...at(m(c, h)), ...at(m(0, h)));
      if (cp === 0xe0b4 || cp === 0xe0b6) {
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.stroke();
      }
      break;
    }
    case 0xe0b8: // slanted halves
      path([[0, 0], [w, h], [0, h]], true);
      break;
    case 0xe0ba:
      path([[w, 0], [w, h], [0, h]], true);
      break;
    case 0xe0bc:
      path([[0, 0], [w, 0], [0, h]], true);
      break;
    case 0xe0be:
      path([[0, 0], [w, 0], [w, h]], true);
      break;
    case 0xe0d2: // trapezoid dividers
    case 0xe0d4:
      path([m(0, 0), m(w, 0), m(w / 2, (h - light) / 2), m(0, (h - light) / 2)], true);
      path([m(0, h), m(w, h), m(w / 2, (h + light) / 2), m(0, (h + light) / 2)], true);
      break;
  }
  ctx.restore();
}

/** Each stroke runs from the cell edge to where the crossing lines end, so corners, tees and crosses close. */
function boxLines(lines: string, w: number, h: number, light: number, heavy: number, rect: Rect): void {
  const [up, right, down, left] = [...lines].map(Number);
  const N = 0;
  const L = 1;
  const H = 2;
  const D = 3;
  const mid = (size: number, stroke: number) => Math.max(0, size - stroke) >> 1;
  // Horizontal strokes: light, heavy, and the two of a double line.
  const hl0 = mid(h, light);
  const hl1 = hl0 + light;
  const hh0 = mid(h, heavy);
  const hh1 = hh0 + heavy;
  const hd0 = Math.max(0, hl0 - light);
  const hd1 = hl1 + light;
  // Vertical strokes.
  const vl0 = mid(w, light);
  const vl1 = vl0 + light;
  const vh0 = mid(w, heavy);
  const vh1 = vh0 + heavy;
  const vd0 = Math.max(0, vl0 - light);
  const vd1 = vl1 + light;

  /** Where a stroke meets the lines `a` and `b` that cross it; `opposite` is the stroke on the other side. */
  const end = (a: number, b: number, own: number, opposite: number, far: number[], near: number) => {
    if (a === H || b === H) return far[1];
    if (a !== b || own === opposite) return a === D || b === D ? far[2] : far[0];
    return a === N && b === N ? far[0] : near;
  };
  const upEnd = end(left, right, up, down, [hl1, hh1, hd1], hl0);
  const downStart = end(left, right, down, up, [hl0, hh0, hd0], hl1);
  const leftEnd = end(up, down, left, right, [vl1, vh1, vd1], vl0);
  const rightStart = end(up, down, right, left, [vl0, vh0, vd0], vl1);

  if (up === L) rect(vl0, 0, vl1, upEnd);
  else if (up === H) rect(vh0, 0, vh1, upEnd);
  else if (up === D) {
    rect(vd0, 0, vl0, left === D ? hl0 : upEnd);
    rect(vl1, 0, vd1, right === D ? hl0 : upEnd);
  }
  if (right === L) rect(rightStart, hl0, w, hl1);
  else if (right === H) rect(rightStart, hh0, w, hh1);
  else if (right === D) {
    rect(up === D ? vl1 : rightStart, hd0, w, hl0);
    rect(down === D ? vl1 : rightStart, hl1, w, hd1);
  }
  if (down === L) rect(vl0, downStart, vl1, h);
  else if (down === H) rect(vh0, downStart, vh1, h);
  else if (down === D) {
    rect(vd0, left === D ? hl1 : downStart, vl0, h);
    rect(vl1, right === D ? hl1 : downStart, vd1, h);
  }
  if (left === L) rect(0, hl0, leftEnd, hl1);
  else if (left === H) rect(0, hh0, leftEnd, hh1);
  else if (left === D) {
    rect(0, hd0, up === D ? vl0 : leftEnd, hl0);
    rect(0, hl1, down === D ? vl0 : leftEnd, hd1);
  }
}

/** Dashes with half a gap at each end across, one gap at the bottom down: tiled cells stay evenly spaced. */
function dashes(
  count: number, stroke: number, wantedGap: number, vertical: boolean,
  w: number, h: number, light: number, rect: Rect,
): void {
  const length = vertical ? h : w;
  const across = vertical ? w : h;
  const bar = (from: number, to: number, thick: number) => {
    const at = Math.max(0, across - thick) >> 1;
    if (vertical) rect(at, from, at + thick, to);
    else rect(from, at, to, at + thick);
  };
  if (length < 2 * count) return bar(0, length, light); // too small to dash
  const gap = Math.min(wantedGap, Math.floor(length / (2 * count)));
  const ink = length - count * gap;
  const dash = Math.floor(ink / count);
  let rest = ink % count;
  let from = vertical ? 0 : gap >> 1;
  for (let i = 0; i < count; i++) {
    const to = from + dash + (rest-- > 0 ? 1 : 0);
    bar(from, to, stroke);
    from = to + gap;
  }
}

/** Quadrants of U+2596..259F: 1 top left, 2 top right, 4 bottom left, 8 bottom right. */
const QUADRANTS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

function block(ctx: Ctx, cp: number, w: number, h: number, rect: Rect): void {
  const eighths = (size: number, n: number) => Math.round((size * n) / 8);
  const i = cp - 0x2580;
  if (i === 0) rect(0, 0, w, eighths(h, 4));
  else if (i <= 8) rect(0, h - eighths(h, i), w, h);
  else if (i <= 15) rect(0, 0, eighths(w, 16 - i), h);
  else if (i === 16) rect(w - eighths(w, 4), 0, w, h);
  else if (i <= 19) {
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = (alpha * (i - 16) * 0x40) / 0xff;
    rect(0, 0, w, h);
    ctx.globalAlpha = alpha;
  } else if (i === 20) rect(0, 0, w, eighths(h, 1));
  else rect(w - eighths(w, 1), 0, w, h);
}

function quadrants(cp: number, w: number, h: number, rect: Rect): void {
  const q = QUADRANTS[cp - 0x2596];
  const x = Math.round(w / 2);
  const y = Math.round(h / 2);
  // Halves of an odd size share the middle pixel, as ▌▐ and ▀▄ do.
  if (q & 1) rect(0, 0, x, y);
  if (q & 2) rect(w - x, 0, w, y);
  if (q & 4) rect(0, h - y, x, h);
  if (q & 8) rect(w - x, h - y, w, h);
}

/** [bit, column, row] of the eight dots. */
const DOTS = [[1, 0, 0], [2, 0, 1], [4, 0, 2], [0x40, 0, 3], [8, 1, 0], [0x10, 1, 1], [0x20, 1, 2], [0x80, 1, 3]];

function braille(cp: number, width: number, height: number, rect: Rect): void {
  let dot = Math.min(width >> 2, height >> 3);
  let gapX = width >> 2;
  let gapY = height >> 3;
  let marginX = gapX >> 1;
  let marginY = gapY >> 1;
  // Hand the left-over pixels out: dot size first if it is zero, then margins, gaps, margins, dot size.
  let restX = width - 2 * marginX - gapX - 2 * dot;
  let restY = height - 2 * marginY - 3 * gapY - 4 * dot;
  if (restX >= 2 && restY >= 4 && dot === 0) {
    dot++;
    restX -= 2;
    restY -= 4;
  }
  if (restX >= 2 && marginX === 0) {
    marginX = 1;
    restX -= 2;
  }
  if (restY >= 2 && marginY === 0) {
    marginY = 1;
    restY -= 2;
  }
  if (restX >= 1) {
    gapX++;
    restX--;
  }
  if (restY >= 3) {
    gapY++;
    restY -= 3;
  }
  if (restX >= 2) {
    marginX++;
    restX -= 2;
  }
  if (restY >= 2) {
    marginY++;
    restY -= 2;
  }
  if (restX >= 2 && restY >= 4) dot++;
  for (const [bit, col, row] of DOTS) {
    if (!(cp & bit)) continue;
    const x = marginX + col * (dot + gapX);
    const y = marginY + row * (dot + gapY);
    rect(x, y, x + dot, y + dot);
  }
}
