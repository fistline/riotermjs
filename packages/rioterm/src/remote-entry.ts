// `rioterm/remote`: renderers + input + RemoteScreen, without the wasm
// core. For embedders whose VT runs elsewhere (native, over IPC).

export * from './cells.js';
export { ColorResolver, buildPalette, defaultTheme, readableOn, themeExtra, withProgramColors } from './theme.js';
export type { ProgramColors, Theme } from './theme.js';
export { CanvasRenderer } from './canvas.js';
export type { CanvasRendererOptions, CanvasLiveOptions, PaintInfo, HoverRange, CursorStyle, InactiveCursorStyle, FontWeight } from './canvas.js';
export { GlyphAtlas } from './glyph-atlas.js';
export type { GlyphAtlasOptions, GlyphAtlasStats, GlyphSlot } from './glyph-atlas.js';
export { DOMRenderer } from './dom-renderer.js';
export type { DOMRendererOptions } from './dom-renderer.js';
export { attachInput, isCjkChar, PreeditOverlay } from './input.js';
export type { InputSink, InputOptions, InputHandle } from './input.js';
export * from './remote.js';
export { mountRemote } from './remote-dom.js';
export type { MountRemoteOptions, RemoteHandle, RemoteLiveOptions, LinkModifier, FastScrollModifier } from './remote-dom.js';
export { A11yMirror } from './a11y.js';
export type { A11yMirrorOptions, A11ySource } from './a11y.js';
export { renderStaticRows } from './static-rows.js';
export type { StaticRows, StaticRowsOptions } from './static-rows.js';
