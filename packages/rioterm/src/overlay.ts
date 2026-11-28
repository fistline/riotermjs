// What a renderer composites over the grid (predictive echo), as types
// only. Kept apart from predict.ts so the renderers — and the remote
// entry, which has no wasm core — do not reach core.ts through
// PredictionEngine's Terminal even at the type level.

import type { Snapshot } from './cells.js';

export type PredictionStyle = 'underline' | 'dim';

/** A drawable prediction the renderer composites over the grid. */
export interface OverlayCell {
  row: number;
  col: number;
  codepoint: number;
  /** Mark it tentative (underline/dim) because the link is slow. */
  flagged: boolean;
  /**
   * A predicted deletion: the renderer masks this cell with the theme
   * background instead of drawing a glyph (codepoint is 0). Never a grid write.
   */
  erase?: boolean;
}

export interface Overlay {
  cells: OverlayCell[];
  /** The predicted cursor (frontier); null hands the cursor back to the grid. */
  cursor: { row: number; col: number } | null;
}

/** What CanvasRenderer reads from a prediction engine (PredictionEngine implements it). */
export interface OverlaySource {
  readonly markStyle: PredictionStyle;
  overlay(snap: Snapshot): Overlay;
}
