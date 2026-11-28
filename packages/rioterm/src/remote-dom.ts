// mountRemote(): a view of a VT that runs elsewhere. Frames come in via
// apply(); semantic input goes out through onInput. Nothing here parses
// VT bytes or encodes keys — the remote VT does both for the program's
// modes (SGR mouse, bracketed paste, kitty keys).
//
// Roles: the 'owner' view decides the grid size (fit -> resize event) and
// takes input. An 'observer' renders the same grid scaled into its box,
// never reflows it, and sends nothing.

import { CanvasRenderer, type CanvasRendererOptions } from './canvas.js';
import { attachInput, PreeditOverlay } from './input.js';
import { RemoteScreen, type Mods, type WireFrame, type WireInput, type WireLine } from './remote.js';
import { defaultTheme } from './theme.js';

export interface MountRemoteOptions extends CanvasRendererOptions {
  role?: 'owner' | 'observer';
  cols?: number;
  rows?: number;
  /** Semantic input for the remote VT (owner only). */
  onInput?: (event: WireInput) => void;
  /** A frame was lost: fetch a snapshot and apply() it. */
  onResync?: () => void;
  /** Scrollback rows the viewport needs; answer with handle.history(). */
  requestRows?: (startId: number, count: number) => void;
  /** OSC 8 activation (default: none). */
  onLink?: (uri: string) => void;
  autoFocus?: boolean;
}

export interface RemoteHandle {
  screen: RemoteScreen;
  renderer: CanvasRenderer;
  apply(frame: string | WireFrame): boolean;
  history(lines: WireLine[], links?: Record<string, string>): void;
  focus(): void;
  dispose(): void;
}

function modsOf(e: MouseEvent | KeyboardEvent): Mods {
  return { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey };
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Dead']);

export function mountRemote(parent: HTMLElement, options: MountRemoteOptions = {}): RemoteHandle {
  const role = options.role ?? 'owner';
  const send = (e: WireInput) => {
    if (role === 'owner') options.onInput?.(e);
  };
  const screen = new RemoteScreen(options.cols ?? 80, options.rows ?? 24, {
    requestRows: options.requestRows,
  });
  const renderer = new CanvasRenderer(screen, options);
  const disposers: Array<() => void> = [];
  if (options.onResync) {
    const sub = screen.onResync(options.onResync);
    disposers.push(() => sub.dispose());
  }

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

  let textarea: HTMLTextAreaElement | undefined;
  if (role === 'owner') {
    const resizeSub = screen.onResize((cols, rows) => send({ type: 'resize', cols, rows }));
    disposers.push(() => resizeSub.dispose());

    textarea = document.createElement('textarea');
    Object.assign(textarea.style, {
      position: 'absolute', left: '0', top: '0', width: '1px', height: '0', opacity: '0',
      padding: '0', border: '0', resize: 'none', overflow: 'hidden',
    } satisfies Partial<CSSStyleDeclaration>);
    for (const a of ['autocorrect', 'autocapitalize']) textarea.setAttribute(a, 'off');
    textarea.setAttribute('spellcheck', 'false');
    container.appendChild(textarea);
    const theme = options.theme ?? defaultTheme;
    const preedit = new PreeditOverlay(textarea, {
      color: theme.foreground,
      background: theme.background,
      font: renderer.fontCss,
      lineHeight: renderer.cellHeight,
    });
    container.appendChild(preedit.element);

    const input = attachInput(
      textarea,
      {
        key(e) {
          if (e.type !== 'keydown' || MODIFIER_KEYS.has(e.key)) return false;
          const isCopy =
            (e.metaKey && !e.ctrlKey && e.key === 'c') ||
            (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c');
          if (isCopy) {
            const text = screen.getSelection();
            if (text) {
              void navigator.clipboard?.writeText(text).catch(() => {});
              return true;
            }
          }
          // Browser shortcuts (cmd+v arrives as a paste event).
          if (e.metaKey) return false;
          if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') return false;
          if ([...e.key].length === 1 && !e.ctrlKey && !e.altKey) {
            send({ type: 'text', data: e.key });
          } else {
            send({ type: 'key', key: e.key, code: e.code, mods: modsOf(e) });
          }
          screen.clearSelection();
          return true;
        },
        text: (data) => send({ type: 'text', data }),
        paste: (data) => send({ type: 'paste', data }),
        focus: (focused) => send({ type: 'focus', focused }),
      },
      {
        preedit(text) {
          preedit.place(renderer.cursorRect());
          preedit.show(text);
        },
      },
    );
    disposers.push(() => input.dispose());

    // Pointer: the program owns it when it enabled mouse tracking (and
    // shift is not held); otherwise it drives this view's own selection.
    let pressed = -1;
    let selecting = false;
    let lastCell = '';
    const programOwns = (e: MouseEvent) => screen.modes.mouse && !e.shiftKey;
    on(container, 'mousedown', (e) => {
      textarea!.focus();
      e.preventDefault();
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      if (programOwns(e)) {
        pressed = e.button;
        send({ type: 'mouse', action: 'press', button: e.button, col, row, mods: modsOf(e) });
        return;
      }
      if (e.button !== 0) return;
      screen.selectionBegin(row, col, e.altKey ? 'block' : 'simple');
      selecting = true;
    });
    on(window as unknown as HTMLElement, 'mousemove', (e) => {
      const me = e as MouseEvent;
      const { col, row } = renderer.cellAt(me.clientX, me.clientY);
      const key = `${row}:${col}`;
      if (key === lastCell) return;
      lastCell = key;
      if (selecting) screen.selectionUpdate(row, col);
      else if (screen.modes.mouse && (pressed >= 0 || renderer.element.contains(me.target as Node))) {
        send({ type: 'mouse', action: 'move', button: pressed, col, row, mods: modsOf(me) });
      }
    });
    on(window as unknown as HTMLElement, 'mouseup', (e) => {
      const me = e as MouseEvent;
      if (pressed >= 0) {
        const { col, row } = renderer.cellAt(me.clientX, me.clientY);
        send({ type: 'mouse', action: 'release', button: pressed, col, row, mods: modsOf(me) });
        pressed = -1;
        return;
      }
      if (!selecting) return;
      selecting = false;
      const text = screen.getSelection();
      if (text) void navigator.clipboard?.writeText(text).catch(() => {});
      const { col, row } = renderer.cellAt(me.clientX, me.clientY);
      const link = screen.linkAt(row, col);
      if (link && options.onLink && !text?.trim()) options.onLink(link.uri);
    });
    on(
      container,
      'wheel',
      (e) => {
        const lines = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? -e.deltaY : -e.deltaY / renderer.cellHeight;
        const whole = Math.trunc(lines);
        if (whole === 0) return;
        e.preventDefault();
        if (programOwns(e) || screen.altScreen) {
          const { col, row } = renderer.cellAt(e.clientX, e.clientY);
          for (let i = 0; i < Math.abs(whole); i++) {
            send({ type: 'mouse', action: 'wheel', button: whole > 0 ? 4 : 5, col, row, mods: modsOf(e) });
          }
        } else {
          screen.scrollLines(whole);
        }
      },
      { passive: false },
    );
  }

  // OSC 8 hover (both roles).
  on(container, 'mousemove', (e) => {
    const { col, row } = renderer.cellAt(e.clientX, e.clientY);
    const link = screen.linkAt(row, col);
    renderer.setHoverLink(link ? { line: row, startCol: link.startCol, endCol: link.endCol } : null);
    container.style.cursor = link ? 'pointer' : '';
  });

  // Owner: the box decides cols/rows. Observer: scale the shared grid
  // into the box without reflowing it.
  let lastScale = -1;
  const fitBox = () => {
    if (role === 'owner') {
      renderer.fit(parent.clientWidth, parent.clientHeight);
      return;
    }
    const w = screen.options.cols * renderer.cellWidth;
    const h = screen.options.rows * renderer.cellHeight;
    const scale = Math.min(1, parent.clientWidth / w || 1, parent.clientHeight / h || 1);
    if (scale === lastScale) return;
    lastScale = scale;
    Object.assign(renderer.element.style, { transformOrigin: '0 0', transform: `scale(${scale})` });
  };
  const observer = new ResizeObserver(fitBox);
  observer.observe(parent);
  const sizeSub = screen.onUpdate(() => {
    if (role === 'observer') fitBox();
  });
  disposers.push(() => sizeSub.dispose());

  if (role === 'owner' && options.autoFocus !== false) textarea!.focus();

  return {
    screen,
    renderer,
    apply: (frame) => screen.apply(frame),
    history: (lines, links) => screen.history(lines, links),
    focus: () => textarea?.focus(),
    dispose() {
      observer.disconnect();
      for (const d of disposers) d();
      renderer.dispose();
      screen.dispose();
      container.remove();
    },
  };
}
