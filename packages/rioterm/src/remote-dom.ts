// mountRemote(): a view of a VT that runs elsewhere. Frames come in via
// apply(); semantic input goes out through onInput. Nothing here parses
// VT bytes or encodes keys — the remote VT does both for the program's
// modes (SGR mouse, bracketed paste, kitty keys).
//
// Roles: the 'owner' view decides the grid size (fit -> resize event) and
// takes input. An 'observer' renders the same grid scaled into its box,
// never reflows it, and sends nothing. Both keep their own viewport,
// selection, search highlight and link hover — none of that is sent.
//
// Side effects leave through host callbacks only: onInput (to the VT),
// onCopy (clipboard), onLink (open a URL), requestRows / onResync (data).

import { A11yMirror, type A11yMirrorOptions } from './a11y.js';
import { CanvasRenderer, type CanvasRendererOptions } from './canvas.js';
import { attachInput, PreeditOverlay } from './input.js';
import {
  RemoteScreen,
  type LinkHit,
  type Mods,
  type RowRange,
  type ScrollState,
  type SearchMatch,
  type WireFrame,
  type WireInput,
  type WireLine,
} from './remote.js';
import { defaultTheme, themeExtra, type Theme } from './theme.js';

export type LinkModifier = 'none' | 'ctrl' | 'meta' | 'alt' | 'shift' | 'mod';

export interface MountRemoteOptions extends CanvasRendererOptions {
  role?: 'owner' | 'observer';
  cols?: number;
  rows?: number;
  /** Semantic input for the remote VT (owner only). */
  onInput?: (event: WireInput) => void;
  /** A frame was lost or the view resumed: fetch a snapshot and apply() it. */
  onResync?: () => void;
  /** Scrollback rows the viewport needs; answer with handle.history(). */
  requestRows?: (startRowId: number, count: number) => void;
  /** Rows fetched beyond the viewport on each side. Default: one screen. */
  overscan?: number;
  /** Link activation (OSC 8 or detected URL). Without it, links are not interactive. */
  onLink?: (uri: string, info: { kind: LinkHit['kind']; event: MouseEvent }) => void;
  /** Modifier that arms link hover/activation. 'mod' = Cmd on macOS, Ctrl elsewhere. Default 'none'. */
  linkModifier?: LinkModifier;
  /** Detect plain-text URLs. Default true. */
  detectUrls?: boolean;
  /** Clipboard writes go here (copy shortcut, copyOnSelect, copySelection()). */
  onCopy?: (text: string, range: RowRange | null) => void;
  /** Copy when a mouse selection ends. Default false. */
  copyOnSelect?: boolean;
  /** Word separators for double-click selection. */
  wordSeparators?: string;
  /** Right click selects the word under the pointer. Default false. */
  rightClickSelectsWord?: boolean;
  /** Typing, pasting or IME commit returns a scrolled view to the bottom. Default true. */
  scrollOnInput?: boolean;
  /** Wheel multiplier. Default 1; with Alt held, fastScrollSensitivity (default 5). */
  scrollSensitivity?: number;
  fastScrollSensitivity?: number;
  /** Show a scrollbar over the scrollback. Default true. */
  scrollbar?: boolean;
  /** Off-screen text mirror of the visible rows for screen readers. Default false. */
  accessibility?: boolean | A11yMirrorOptions;
  /**
   * Pause by itself when the view leaves the screen (IntersectionObserver,
   * document hidden) and resume (via a snapshot) when it comes back.
   * Default false: the host calls pause()/resume().
   */
  autoPause?: boolean;
  /** autoPause saw the view hide or show; a host unsubscribes/resubscribes here. */
  onVisibilityChange?: (visible: boolean) => void;
  /** Return false to keep a keydown from the terminal (host shortcuts). */
  customKeyHandler?: (event: KeyboardEvent) => boolean;
  autoFocus?: boolean;
}

export interface RemoteHandle {
  screen: RemoteScreen;
  renderer: CanvasRenderer;
  apply(frame: string | WireFrame): boolean;
  history(lines: WireLine[], links?: Record<string, string>): void;
  focus(): void;
  /** Host theme (resolved colours). */
  setTheme(theme: Theme): void;
  /** Host font; the owner re-fits its grid. */
  setFont(font: { fontFamily?: string; fontSize?: number; lineHeight?: number }): void;
  /** Paint search hits found by the VT. */
  setSearchMatches(matches: SearchMatch[], active?: number): void;
  setActiveMatch(index: number, scroll?: boolean): void;
  /** Copy the selection through onCopy. False when nothing is selected. */
  copySelection(): boolean;
  getSelection(): string | undefined;
  selectAll(): void;
  clearSelection(): void;
  scrollLines(delta: number): void;
  scrollToBottom(): void;
  scrollToRow(rowId: number, align?: 'top' | 'center' | 'nearest'): void;
  scrollState(): ScrollState;
  restoreScroll(state: ScrollState): void;
  setAccessibility(on: boolean): void;
  /** Stop painting and decoding (hidden). */
  pause(): void;
  /** Paint again; asks for a snapshot through onResync. */
  resume(): void;
  readonly paused: boolean;
  dispose(): void;
}

function modsOf(e: MouseEvent | KeyboardEvent): Mods {
  return { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey };
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Dead']);

const isMac = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');

function modifierHeld(m: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, which: LinkModifier): boolean {
  switch (which) {
    case 'none':
      return true;
    case 'ctrl':
      return m.ctrlKey;
    case 'meta':
      return m.metaKey;
    case 'alt':
      return m.altKey;
    case 'shift':
      return m.shiftKey;
    case 'mod':
      return isMac() ? m.metaKey : m.ctrlKey;
  }
}

const isCopyShortcut = (e: KeyboardEvent) =>
  (e.metaKey && !e.ctrlKey && e.key === 'c') || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c');

export function mountRemote(parent: HTMLElement, options: MountRemoteOptions = {}): RemoteHandle {
  const role = options.role ?? 'owner';
  const owner = role === 'owner';
  const send = (e: WireInput) => {
    if (owner) options.onInput?.(e);
  };
  const screen = new RemoteScreen(options.cols ?? 80, options.rows ?? 24, {
    requestRows: options.requestRows,
    overscan: options.overscan,
    wordSeparators: options.wordSeparators,
    detectUrls: options.detectUrls,
  });
  const renderer = new CanvasRenderer(screen, options);
  const disposers: Array<() => void> = [];
  if (options.onResync) {
    const sub = screen.onResync(options.onResync);
    disposers.push(() => sub.dispose());
  }
  let theme: Theme = options.theme ?? defaultTheme;

  const container = document.createElement('div');
  Object.assign(container.style, { position: 'relative', overflow: 'hidden' });
  container.appendChild(renderer.element);
  parent.appendChild(container);

  const on = <K extends keyof HTMLElementEventMap>(
    el: HTMLElement | Window,
    type: K,
    fn: (ev: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ) => {
    el.addEventListener(type, fn as EventListener, opts);
    disposers.push(() => el.removeEventListener(type, fn as EventListener, opts));
  };
  const win = window as unknown as HTMLElement;

  const copy = (): boolean => {
    const text = screen.getSelection();
    if (!text) return false;
    if (options.onCopy) options.onCopy(text, screen.selectionRange());
    else void globalThis.navigator?.clipboard?.writeText(text).catch(() => {});
    return true;
  };
  /** Input reached the program: the selection is stale and the reader returns to the bottom. */
  const afterInput = () => {
    screen.clearSelection();
    if (options.scrollOnInput !== false) screen.scrollToBottom();
  };

  // ---- keyboard / IME (owner)

  let textarea: HTMLTextAreaElement | undefined;
  let preedit: PreeditOverlay | undefined;
  if (owner) {
    const resizeSub = screen.onResize((cols, rows) => send({ type: 'resize', cols, rows }));
    disposers.push(() => resizeSub.dispose());

    textarea = document.createElement('textarea');
    Object.assign(textarea.style, {
      position: 'absolute', left: '0', top: '0', width: '1px', height: '0', opacity: '0',
      padding: '0', border: '0', resize: 'none', overflow: 'hidden',
    } satisfies Partial<CSSStyleDeclaration>);
    for (const a of ['autocorrect', 'autocapitalize']) textarea.setAttribute(a, 'off');
    textarea.setAttribute('spellcheck', 'false');
    textarea.setAttribute('aria-label', 'Terminal input');
    container.appendChild(textarea);
    preedit = new PreeditOverlay(textarea, {
      color: theme.foreground,
      background: theme.background,
      font: renderer.fontCss,
      lineHeight: renderer.cellHeight,
    });
    container.appendChild(preedit.element);
    const overlay = preedit;

    const input = attachInput(
      textarea,
      {
        key(e) {
          if (e.type !== 'keydown' || MODIFIER_KEYS.has(e.key)) return false;
          if (options.customKeyHandler && options.customKeyHandler(e) === false) return false;
          if (isCopyShortcut(e) && copy()) return true;
          // Browser shortcuts (cmd+v arrives as a paste event).
          if (e.metaKey) return false;
          if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') return false;
          if ([...e.key].length === 1 && !e.ctrlKey && !e.altKey) {
            send({ type: 'text', data: e.key });
          } else {
            send({ type: 'key', key: e.key, code: e.code, mods: modsOf(e) });
          }
          afterInput();
          return true;
        },
        text: (data) => {
          send({ type: 'text', data });
          afterInput();
        },
        paste: (data) => {
          send({ type: 'paste', data });
          afterInput();
        },
        focus: (focused) => {
          renderer.setFocused(focused);
          send({ type: 'focus', focused });
        },
      },
      {
        preedit(text) {
          overlay.place(renderer.cursorRect());
          overlay.show(text);
        },
      },
    );
    disposers.push(() => input.dispose());
  } else {
    // Observers can select and copy; they own no input surface.
    container.tabIndex = 0;
    on(container, 'keydown', (e) => {
      if (isCopyShortcut(e) && copy()) e.preventDefault();
    });
  }
  renderer.setFocused(false);

  // ---- pointer: selection, program mouse, links

  const linkModifier = options.linkModifier ?? 'none';
  /** The program owns the pointer when it enabled mouse tracking (shift overrides). Owner only. */
  const programOwns = (e: MouseEvent) => owner && screen.modes.mouse && !e.shiftKey;
  let pressed = -1;
  let selecting = false;
  let moved = false;
  let pending: { rowId: number; col: number; kind: 'simple' | 'block' } | null = null;
  let lastCell = '';
  let lastPointer: { x: number; y: number } | null = null;
  type ModState = Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;
  const NO_MODS: ModState = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  let lastMods: ModState = NO_MODS;

  const updateHover = (
    at: { x: number; y: number } | null,
    mods: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  ) => {
    let link: LinkHit | undefined;
    if (at && options.onLink && !selecting && !(owner && screen.modes.mouse && !mods.shiftKey)) {
      const { col, row } = renderer.cellAt(at.x, at.y);
      const hit = screen.linkAt(row, col);
      if (hit && modifierHeld(mods, linkModifier)) link = hit;
    }
    renderer.setHoverLink(link ? { line: link.line, startCol: link.startCol, endLine: link.endLine, endCol: link.endCol } : null);
    container.style.cursor = link ? 'pointer' : '';
  };

  on(container, 'mousedown', (e) => {
    if ((e.target as HTMLElement).dataset?.rioScrollbar) return;
    (textarea ?? container).focus();
    e.preventDefault();
    const { col, row } = renderer.cellAt(e.clientX, e.clientY);
    if (programOwns(e)) {
      pressed = e.button;
      send({ type: 'mouse', action: 'press', button: e.button, col, row, mods: modsOf(e) });
      return;
    }
    if (e.button === 2) {
      if (options.rightClickSelectsWord) screen.selectionBegin(row, col, 'word');
      return;
    }
    if (e.button !== 0) return;
    lastCell = `${row}:${col}`;
    if (e.shiftKey && screen.hasSelection()) {
      screen.selectionExtend(row, col);
      selecting = moved = true;
      return;
    }
    if (e.detail >= 2) {
      screen.selectionBegin(row, col, e.detail >= 3 ? 'line' : 'word');
      selecting = moved = true;
      return;
    }
    // A plain press clears the old selection; a new one starts on the first move.
    screen.clearSelection();
    pending = { rowId: screen.rowIdAt(row), col, kind: e.altKey ? 'block' : 'simple' };
    selecting = true;
    moved = false;
  });

  on(win, 'mousemove', (ev) => {
    const e = ev as MouseEvent;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (selecting) {
      // Dragging past the top or bottom edge scrolls the view.
      const rect = renderer.element.getBoundingClientRect();
      const outside = rect.height > 0 && (e.clientY < rect.top || e.clientY > rect.bottom);
      if (outside) screen.scrollLines(e.clientY < rect.top ? 1 : -1);
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      const key = `${row}:${col}`;
      if (key === lastCell && !outside) return;
      lastCell = key;
      if (pending) {
        screen.selectionBegin(pending.rowId - screen.rowIdAt(0), pending.col, pending.kind);
        pending = null;
      }
      moved = true;
      screen.selectionUpdate(row, col);
      return;
    }
    if (owner && screen.modes.mouse && (pressed >= 0 || renderer.element.contains(e.target as Node))) {
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      const key = `${row}:${col}`;
      if (key === lastCell) return;
      lastCell = key;
      send({ type: 'mouse', action: 'move', button: pressed, col, row, mods: modsOf(e) });
    }
  });

  on(win, 'mouseup', (ev) => {
    const e = ev as MouseEvent;
    if (pressed >= 0) {
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      send({ type: 'mouse', action: 'release', button: pressed, col, row, mods: modsOf(e) });
      pressed = -1;
      return;
    }
    if (!selecting) return;
    selecting = false;
    pending = null;
    if (!moved) {
      // A click, not a drag: activate the link under it.
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      const link = screen.linkAt(row, col);
      if (link && options.onLink && modifierHeld(e, linkModifier)) options.onLink(link.uri, { kind: link.kind, event: e });
      return;
    }
    if (options.copyOnSelect) copy();
  });

  on(container, 'mousemove', (e) => {
    lastMods = { ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey };
    updateHover({ x: e.clientX, y: e.clientY }, e);
  });
  on(container, 'mouseleave', () => {
    lastPointer = null;
    updateHover(null, NO_MODS);
  });
  // Pressing or releasing the link modifier over a link updates the hover.
  const onModifier = (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (!MODIFIER_KEYS.has(e.key) || !lastPointer) return;
    lastMods = { ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey };
    updateHover(lastPointer, e);
  };
  on(win, 'keydown', onModifier);
  on(win, 'keyup', onModifier);

  // ---- wheel: program (mouse mode), alternate scroll (alt screen), or the local viewport

  let wheelAcc = 0;
  on(
    container,
    'wheel',
    (e) => {
      e.preventDefault();
      const sens = e.altKey ? (options.fastScrollSensitivity ?? 5) : (options.scrollSensitivity ?? 1);
      const lines =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? -e.deltaY
          : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? -e.deltaY * screen.options.rows
            : -e.deltaY / renderer.cellHeight;
      if (!Number.isFinite(lines)) return;
      // Trackpads send fractions of a line; keep them instead of dropping them.
      wheelAcc += lines * sens;
      const whole = Math.trunc(wheelAcc);
      if (whole === 0) return;
      wheelAcc -= whole;
      if (programOwns(e)) {
        const { col, row } = renderer.cellAt(e.clientX, e.clientY);
        for (let i = 0; i < Math.abs(whole); i++) {
          send({ type: 'mouse', action: 'wheel', button: whole > 0 ? 4 : 5, col, row, mods: modsOf(e) });
        }
      } else if (screen.altScreen) {
        // No scrollback on the alternate screen: arrows, as xterm does.
        const key = whole > 0 ? 'ArrowUp' : 'ArrowDown';
        for (let i = 0; i < Math.abs(whole); i++) send({ type: 'key', key, code: key, mods: modsOf(e) });
      } else {
        screen.scrollLines(whole);
      }
    },
    { passive: false },
  );

  // ---- scrollbar (viewport over the VT's scrollback)

  let track: HTMLElement | undefined;
  let thumb: HTMLElement | undefined;
  let lastBar = '';
  const updateScrollbar = () => {
    if (!track || !thumb) return;
    const { oldestRowId, liveTopRowId, topRowId, rows } = screen.scrollRange();
    const history = liveTopRowId - oldestRowId;
    const height = container.clientHeight || rows * renderer.cellHeight;
    const show = !screen.altScreen && history > 0;
    const thumbH = Math.max(16, (height * rows) / (history + rows));
    const top = history > 0 ? ((topRowId - oldestRowId) / history) * (height - thumbH) : 0;
    const key = show ? `${Math.round(thumbH)}:${Math.round(top)}` : 'hidden';
    if (key === lastBar) return;
    lastBar = key;
    track.style.display = show ? '' : 'none';
    thumb.style.height = `${thumbH}px`;
    thumb.style.transform = `translateY(${top}px)`;
  };
  if (options.scrollbar !== false) {
    track = document.createElement('div');
    thumb = document.createElement('div');
    track.dataset.rioScrollbar = 'track';
    thumb.dataset.rioScrollbar = 'thumb';
    Object.assign(track.style, { position: 'absolute', right: '0', top: '0', bottom: '0', width: '8px', display: 'none' });
    Object.assign(thumb.style, {
      position: 'absolute', left: '1px', right: '1px', top: '0', borderRadius: '3px', opacity: '0.6',
      background: themeExtra(theme).scrollbarThumb,
    });
    track.appendChild(thumb);
    container.appendChild(track);
    let drag: { y: number; top: number } | null = null;
    on(thumb, 'pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      thumb!.setPointerCapture?.(e.pointerId);
      drag = { y: e.clientY, top: screen.scrollRange().topRowId };
    });
    on(thumb, 'pointermove', (e) => {
      if (!drag) return;
      const { oldestRowId, liveTopRowId, rows } = screen.scrollRange();
      const history = liveTopRowId - oldestRowId;
      const height = container.clientHeight || rows * renderer.cellHeight;
      const thumbH = Math.max(16, (height * rows) / (history + rows));
      const perPx = history / Math.max(1, height - thumbH);
      screen.scrollToRow(Math.round(drag.top + (e.clientY - drag.y) * perPx), 'top');
    });
    on(thumb, 'pointerup', () => (drag = null));
    on(track, 'pointerdown', (e) => {
      if (e.target !== track) return;
      e.preventDefault();
      const above = e.clientY < thumb!.getBoundingClientRect().top;
      screen.scrollLines(above ? screen.options.rows : -screen.options.rows);
    });
  }

  // ---- accessibility mirror

  let a11y: A11yMirror | null = null;
  const setAccessibility = (on: boolean) => {
    if (on && !a11y) {
      a11y = new A11yMirror(screen, typeof options.accessibility === 'object' ? options.accessibility : {});
      container.appendChild(a11y.element);
    } else if (!on && a11y) {
      a11y.dispose();
      a11y = null;
    }
  };
  setAccessibility(!!options.accessibility);

  // ---- sizing: owner fits the grid, observer scales the shared grid

  let lastScale = -1;
  const fitBox = () => {
    if (owner) {
      renderer.fit(parent.clientWidth, parent.clientHeight);
      return;
    }
    const w = screen.options.cols * renderer.cellWidth;
    const h = screen.options.rows * renderer.cellHeight;
    const scale = Math.min(1, parent.clientWidth / w || 1, parent.clientHeight / h || 1);
    if (scale === lastScale) return;
    lastScale = scale;
    Object.assign(renderer.element.style, { transformOrigin: '0 0', transform: `scale(${scale})` });
    // The box takes the scaled size so overlays (scrollbar) line up.
    Object.assign(container.style, { width: `${w * scale}px`, height: `${h * scale}px` });
  };
  const observer = new ResizeObserver(fitBox);
  observer.observe(parent);
  const updateSub = screen.onUpdate(() => {
    if (!owner) fitBox();
    updateScrollbar();
    a11y?.update();
    if (renderer.isPaused) return;
    // Content moved under a still pointer.
    if (lastPointer && options.onLink) updateHover(lastPointer, lastMods);
  });
  disposers.push(() => updateSub.dispose());

  // ---- visibility

  let paused = false;
  const pause = () => {
    if (paused) return;
    paused = true;
    renderer.pause();
    screen.pause();
    a11y?.pause();
  };
  const resume = () => {
    if (!paused) return;
    paused = false;
    renderer.resume();
    a11y?.resume();
    screen.resume(); // -> onResync: the host answers with a snapshot
  };
  if (options.autoPause) {
    let intersecting = true;
    const apply = () => {
      const visible = intersecting && !document.hidden;
      if (visible === !paused) return;
      if (visible) resume();
      else pause();
      options.onVisibilityChange?.(visible);
    };
    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          intersecting = entries.some((en) => en.isIntersecting);
          apply();
        })
      : undefined;
    io?.observe(container);
    disposers.push(() => io?.disconnect());
    document.addEventListener('visibilitychange', apply);
    disposers.push(() => document.removeEventListener('visibilitychange', apply));
  }

  if (owner && options.autoFocus !== false) textarea!.focus();

  return {
    screen,
    renderer,
    apply: (frame) => screen.apply(frame),
    history: (lines, links) => screen.history(lines, links),
    focus: () => (textarea ?? container).focus(),
    setTheme(next) {
      theme = next;
      renderer.setTheme(next);
      preedit?.setStyle({ color: next.foreground, background: next.background });
      if (thumb) thumb.style.background = themeExtra(next).scrollbarThumb;
    },
    setFont(font) {
      renderer.setFont(font);
      preedit?.setStyle({ font: renderer.fontCss, lineHeight: renderer.cellHeight });
      lastScale = -1;
      fitBox();
    },
    setSearchMatches: (matches, active) => screen.setSearchMatches(matches, active),
    setActiveMatch: (index, scroll) => screen.setActiveMatch(index, scroll),
    copySelection: copy,
    getSelection: () => screen.getSelection(),
    selectAll: () => screen.selectAll(),
    clearSelection: () => screen.clearSelection(),
    scrollLines: (d) => screen.scrollLines(d),
    scrollToBottom: () => screen.scrollToBottom(),
    scrollToRow: (id, align) => screen.scrollToRow(id, align),
    scrollState: () => screen.scrollState(),
    restoreScroll: (s) => screen.restoreScroll(s),
    setAccessibility,
    pause,
    resume,
    get paused() {
      return paused;
    },
    dispose() {
      observer.disconnect();
      for (const d of disposers) d();
      a11y?.dispose();
      renderer.dispose();
      screen.dispose();
      container.remove();
    },
  };
}
