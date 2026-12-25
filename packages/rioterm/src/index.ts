export {
  Terminal,
  initWasm,
  CELL_WORDS,
  COLOR_NAMED,
  COLOR_INDEXED,
  COLOR_RGB,
  STYLE_INVERSE,
  STYLE_BOLD,
  STYLE_ITALIC,
  STYLE_DIM,
  STYLE_HIDDEN,
  STYLE_STRIKEOUT,
  STYLE_UNDERLINE,
  STYLE_DOUBLE_UNDERLINE,
  STYLE_UNDERCURL,
  STYLE_DOTTED_UNDERLINE,
  STYLE_DASHED_UNDERLINE,
  STYLE_ANY_UNDERLINE,
  WIDE_NARROW,
  WIDE_WIDE,
  WIDE_SPACER,
} from './core.js';
export type {
  TerminalOptions,
  Snapshot,
  Selection,
  SearchMatch,
  Disposable,
  RenderSource,
} from './core.js';
export type { RowDecoration } from './cells.js';

export { ColorResolver, buildPalette, defaultTheme, readableOn, themeExtra } from './theme.js';
export type { Theme } from './theme.js';

export * from './keys.js';

export { CanvasRenderer } from './canvas.js';
export type { CanvasRendererOptions, PaintInfo, HoverRange, CursorStyle } from './canvas.js';
export { GlyphAtlas } from './glyph-atlas.js';
export type { GlyphAtlasOptions, GlyphAtlasStats, GlyphSlot } from './glyph-atlas.js';

export { DOMRenderer } from './dom-renderer.js';
export type { DOMRendererOptions } from './dom-renderer.js';

export { attachInput, isCjkChar, PreeditOverlay } from './input.js';
export type { InputSink, InputOptions, InputHandle } from './input.js';

export { open } from './dom.js';

export {
  RemoteScreen,
  decodeFrame,
  encodeFrame,
  runCells,
  WireError,
  WIRE_VERSION,
  RUN_BOLD,
  RUN_ITALIC,
  RUN_UNDERLINE,
  RUN_INVERSE,
  RUN_DIM,
  RUN_STRIKE,
  RUN_HIDDEN,
} from './remote.js';
export type {
  RemoteScreenOptions,
  WireData,
  WireFrame,
  WireFrameType,
  WireLine,
  WireRun,
  WireCursor,
  WireModes,
  WireMouseMode,
  WireMark,
  WireLink,
  WireInput,
  Mods,
  MouseAction,
  MouseButton,
  RowPos,
  RowRange,
  SearchMatch as RemoteSearchMatch,
  LinkHit,
  ScrollState,
  SelectionKind,
} from './remote.js';
export { DEFAULT_WORD_SEPARATORS } from './remote.js';
export { mountRemote } from './remote-dom.js';
export { renderStaticRows } from './static-rows.js';
export type { StaticRows, StaticRowsOptions } from './static-rows.js';
export type { MountRemoteOptions, RemoteHandle, LinkModifier } from './remote-dom.js';
export { A11yMirror } from './a11y.js';
export type { A11yMirrorOptions, A11ySource } from './a11y.js';
export type { OpenOptions, RioTermHandle, LinkHandler } from './dom.js';

export { PredictionEngine, PredictionStats } from './predict.js';
export type { PredictionOptions, PredictionStyle, Overlay, OverlayCell } from './predict.js';
