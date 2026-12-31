// Vanilla entry point: mounts a Terminal + CanvasRenderer into an element
// and wires keyboard, mouse selection, wheel, paste, and clipboard.

import { Terminal, initWasm, type TerminalOptions } from './core.js';
import { CanvasRenderer, type CanvasRendererOptions } from './canvas.js';
import { DOMRenderer } from './dom-renderer.js';
import { handleKeyboardEvent, modsOf } from './keys.js';
import { attachInput, PreeditOverlay } from './input.js';
import { defaultTheme } from './theme.js';
import { PredictionEngine, type PredictionOptions } from './predict.js';

export interface LinkHandler {
  /** Called when the user clicks an OSC 8 hyperlink. */
  activate: (uri: string) => void;
}

export interface OpenOptions extends TerminalOptions, CanvasRendererOptions {
  /** How to paint the grid: GPU-friendly canvas (default) or DOM rows. */
  renderer?: 'canvas' | 'dom';
  /** Autofocus the terminal after mounting (default true). */
  autoFocus?: boolean;
  /** Track the container size and refit the grid (default true). */
  fit?: boolean;
  /**
   * OSC 8 hyperlink activation. Defaults to a confirm() prompt followed
   * by window.open with noopener; pass your own to route links through
   * a bridge (Electron, mobile WebView) or to disable the prompt.
   */
  linkHandler?: LinkHandler;
  /**
   * Predictive local echo (mosh-style): paint typed characters immediately
   * and reconcile against the server's echo, so a high-latency PTY feels
   * responsive. Canvas renderer only. Pass true for defaults or an options
   * object to tune the latency threshold / style. Default off.
   */
  predictiveEcho?: boolean | PredictionOptions;
  /**
   * What to do when a program writes the clipboard with OSC 52:
   * 'allow' (default) writes the system clipboard, 'deny' drops it, a
   * function receives the text so the embedder applies its own policy
   * (prompt, size cap, origin check).
   */
  clipboardWrite?: 'allow' | 'deny' | ((text: string) => void);
}

export interface RioTermHandle {
  terminal: Terminal;
  renderer: CanvasRenderer | DOMRenderer;
  focus(): void;
  dispose(): void;
  /**
   * Toggle predictive echo at runtime (e.g. when a viewer's role flips
   * between controller and observer). No-op unless the terminal was opened
   * with predictiveEcho, since that is when the engine is created.
   */
  setPredictiveEcho(enabled: boolean): void;
}

export async function open(
  parent: HTMLElement,
  options: OpenOptions = {},
): Promise<RioTermHandle> {
  await initWasm();
  const terminal = new Terminal(options);
  const renderer =
    options.renderer === 'dom'
      ? new DOMRenderer(terminal, options)
      : new CanvasRenderer(terminal, options);

  // Predictive echo is a canvas-renderer overlay; wire it before input.
  let predictions: PredictionEngine | undefined;
  if (options.predictiveEcho && renderer instanceof CanvasRenderer) {
    const popts = typeof options.predictiveEcho === 'object' ? options.predictiveEcho : {};
    predictions = new PredictionEngine(terminal, popts);
    renderer.predictions = predictions;
  }
  // Only genuine keystrokes should seed predictions; parser auto-responses
  // (DA/DSR/OSC) also reach onData, so scope feeding to the keydown handler.
  let userTyping = false;
  terminal.onData((bytes) => {
    if (userTyping) predictions?.onInput(bytes);
  });

  const container = document.createElement('div');
  container.style.position = 'relative';
  container.style.overflow = 'hidden';
  container.appendChild(renderer.element);

  // Hidden textarea holds focus so keyboard and paste events arrive and
  // IME composition has somewhere to live. It sits on the cursor cell
  // (invisible) so the IME candidate window opens there.
  const textarea = document.createElement('textarea');
  Object.assign(textarea.style, {
    position: 'absolute',
    left: '0',
    top: '0',
    width: '1px',
    height: '0',
    opacity: '0',
    padding: '0',
    border: '0',
    resize: 'none',
    overflow: 'hidden',
  } satisfies Partial<CSSStyleDeclaration>);
  textarea.setAttribute('autocomplete', 'off');
  textarea.setAttribute('autocorrect', 'off');
  textarea.setAttribute('autocapitalize', 'off');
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
  parent.appendChild(container);
  if (renderer instanceof CanvasRenderer) {
    // Measured again in the document: WebKit hides user-installed fonts from a detached canvas.
    renderer.setFont({});
    preedit.setStyle({ font: renderer.fontCss, lineHeight: renderer.cellHeight });
    preedit.paint = (text, at) => renderer.paintPreedit(text, renderer.theme.foreground, renderer.theme.background, at);
  }

  const disposers: Array<() => void> = [];
  const on = <K extends keyof HTMLElementEventMap>(
    el: HTMLElement | Window,
    type: K,
    fn: (ev: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ) => {
    el.addEventListener(type, fn as EventListener, opts);
    disposers.push(() => el.removeEventListener(type, fn as EventListener, opts));
  };

  const input = attachInput(
    textarea,
    {
      key(e) {
        if (e.type === 'keyup') {
          handleKeyboardEvent(terminal, e);
          return false;
        }
        // Copy/paste shortcuts act on librio's selection, since there is no
        // DOM selection over a canvas: cmd+c (mac) / ctrl+shift+c, and
        // ctrl+shift+v (cmd+v arrives via the paste event).
        const isCopy =
          (e.metaKey && !e.ctrlKey && e.key === 'c') ||
          (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c');
        if (isCopy) {
          const text = terminal.getSelection();
          if (text) {
            void navigator.clipboard?.writeText(text).catch(() => {});
            return true;
          }
        }
        if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'v') {
          void navigator.clipboard
            ?.readText()
            .then((text) => text && terminal.paste(text))
            .catch(() => {});
          return true;
        }
        userTyping = true;
        try {
          return handleKeyboardEvent(terminal, e);
        } finally {
          userTyping = false;
        }
      },
      text(data) {
        // IME commits and text the key path left to the browser.
        userTyping = true;
        try {
          terminal.input(data);
        } finally {
          userTyping = false;
        }
        // The caret goes where the echo will put the cursor (PreeditOverlay note).
        preedit.expectEcho(data, renderer.cursorRect(), renderer.cellWidth, terminal.options.cols);
      },
      paste(data) {
        // A paste is bulk output we cannot predict; drop the current epoch.
        predictions?.flush();
        terminal.paste(data);
      },
    },
    {
      preedit(text) {
        preedit.place(preedit.caret(renderer.cursorRect()));
        preedit.show(text);
      },
      beforeClear: () => preedit.follow(renderer.cursorRect()),
    },
  );
  disposers.push(() => input.dispose());
  // Keep the textarea on the cursor between compositions (PreeditOverlay.follow).
  preedit.composing = () => input.composing;
  preedit.cursor = () => renderer.cursorRect();
  const follow = renderer.onCursorMove(() => preedit.follow(renderer.cursorRect()));
  disposers.push(() => {
    follow.dispose();
    preedit.dispose();
  });
  on(textarea, 'focus', () => preedit.follow(renderer.cursorRect()));

  // OSC 52 writes from programs go to the system clipboard when allowed.
  const clipboardPolicy = options.clipboardWrite ?? 'allow';
  if (clipboardPolicy !== 'deny') {
    terminal.onClipboardWrite((text) => {
      if (typeof clipboardPolicy === 'function') clipboardPolicy(text);
      else void navigator.clipboard?.writeText(text).catch(() => {});
    });
  }

  // OSC 8 hyperlink activation, default: confirm then open.
  const activateLink =
    options.linkHandler?.activate ??
    ((uri: string) => {
      if (window.confirm(`Open link?\n\n${uri}`)) {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }
    });

  // Mouse selection: click begins, drag extends, double/triple click
  // select word/line; a completed selection is copied when the platform
  // allows it (matching terminal muscle memory).
  let selecting = false;
  let downAt: { x: number; y: number } | null = null;
  on(container, 'mousedown', (e) => {
    if (e.button !== 0) return;
    textarea.focus();
    input.settle();
    downAt = { x: e.clientX, y: e.clientY };
    const { col, row, sideRight } = renderer.cellAt(e.clientX, e.clientY);
    const kind = e.detail >= 3 ? 'line' : e.detail === 2 ? 'word' : e.altKey ? 'block' : 'simple';
    terminal.selectionBegin(row, col, kind, sideRight);
    selecting = true;
    e.preventDefault();
  });
  on(window as unknown as HTMLElement, 'mousemove', (e) => {
    if (!selecting) return;
    const me = e as MouseEvent;
    const { col, row, sideRight } = renderer.cellAt(me.clientX, me.clientY);
    terminal.selectionUpdate(row, col, sideRight);
  });
  on(window as unknown as HTMLElement, 'mouseup', (e) => {
    if (!selecting) return;
    selecting = false;
    const text = terminal.getSelection();
    if (text) void navigator.clipboard?.writeText(text).catch(() => {});

    // A plain click (no drag) on an OSC 8 link activates it.
    const me = e as MouseEvent;
    if (downAt && Math.hypot(me.clientX - downAt.x, me.clientY - downAt.y) < 5) {
      const { col, row } = renderer.cellAt(me.clientX, me.clientY);
      const link = terminal.linkAt(row, col);
      if (link) activateLink(link.uri);
    }
    downAt = null;
  });

  // OSC 8 hover: underline the run and show a pointer cursor.
  let hoverCell: { row: number; col: number } | null = null;
  on(container, 'mousemove', (e) => {
    const { col, row } = renderer.cellAt(e.clientX, e.clientY);
    if (hoverCell && hoverCell.row === row && hoverCell.col === col) return;
    hoverCell = { row, col };
    const link = terminal.linkAt(row, col);
    renderer.setHoverLink(link ? { line: row, startCol: link.startCol, endCol: link.endCol } : null);
    container.style.cursor = link ? 'pointer' : '';
  });
  on(container, 'mouseleave', () => {
    hoverCell = null;
    renderer.setHoverLink(null);
    container.style.cursor = '';
  });

  on(
    container,
    'wheel',
    (e) => {
      const lines =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? -e.deltaY
          : -e.deltaY / renderer.cellHeight;
      const whole = Math.trunc(lines);
      if (whole === 0) return;
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      // Claim the event only when the terminal used it (mouse report,
      // alternate scroll, or the scrollback view moved); otherwise the
      // page keeps scrolling instead of trapping the wheel.
      const offsetBefore = terminal.displayOffset();
      const consumed = terminal.scrollWheel(
        whole,
        col,
        row,
        modsOf(e as unknown as KeyboardEvent),
      );
      if (consumed || terminal.displayOffset() !== offsetBefore) {
        e.preventDefault();
      }
    },
    { passive: false },
  );

  let observer: ResizeObserver | undefined;
  if (options.fit !== false) {
    const refit = () => {
      renderer.fit(parent.clientWidth, parent.clientHeight);
      preedit.follow(renderer.cursorRect(), true);
    };
    observer = new ResizeObserver(refit);
    observer.observe(parent);
    if (renderer instanceof CanvasRenderer) {
      const scaleSub = renderer.onScaleChange(() => {
        preedit.setStyle({ font: renderer.fontCss, lineHeight: renderer.cellHeight });
        refit();
      });
      disposers.push(() => scaleSub.dispose());
    }
  }

  if (options.autoFocus !== false) textarea.focus();

  return {
    terminal,
    renderer,
    focus: () => textarea.focus(),
    setPredictiveEcho: (enabled: boolean) => predictions?.setEnabled(enabled),
    dispose() {
      observer?.disconnect();
      for (const dispose of disposers) dispose();
      renderer.dispose();
      terminal.dispose();
      container.remove();
    },
  };
}
