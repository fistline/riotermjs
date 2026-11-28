// Hidden-textarea input with IME composition. Engine-neutral: keys and
// committed text go to an InputSink, which may encode them with the wasm
// core (open()) or forward them as semantic events to a VT elsewhere.
//
// The composition rules come from a production xterm.js embedding that
// was hardened on WKWebView (macOS), WebKitGTK + IBus (Linux) and
// WebView2 (Windows). Each rule is tagged with the browser behaviour it
// answers:
//
//  - IME keydowns (isComposing, keyCode 229, 'Process', 'Unidentified',
//    a bare CJK key) never reach the sink: the IME owns them, and a
//    preventDefault there would kill the composition.
//  - Commit text is the last compositionupdate data, falling back to
//    compositionend data (Chromium's compositionend.data is unreliable).
//  - Text arrives once: composition events own commits; input events
//    of type insertCompositionText/insertFromComposition are ignored, and
//    a deleteCompositionText drops the preedit it removed (WebKitGTK
//    deletes the preedit, ends with empty data, then commits again).
//  - WKWebView can deliver the first jamo as insertText before
//    compositionstart. Such text is held until the next key event and
//    dropped if a composition starts in between.
//  - WKWebView can fire compositionstart on focus with no composition; a
//    non-IME key before any compositionupdate clears that state.
//  - Some Windows IMEs (Sogou) finish with insertText instead of
//    compositionend; that commits only inside a real composition.

export interface InputSink {
  /** A keydown/keyup outside IME composition. Return true when consumed. */
  key(event: KeyboardEvent): boolean;
  /** Committed text: IME commit, dictation, or typing the sink left to the browser. */
  text(data: string): void;
  paste(data: string): void;
  focus?(focused: boolean): void;
}

export interface InputOptions {
  /** Preedit text while composing; null when composition ends. */
  preedit?: (text: string | null) => void;
}

export interface InputHandle {
  readonly composing: boolean;
  dispose(): void;
}

/** First-jamo text waits at most this long for compositionstart. */
const HOLD_MS = 100;

export function isCjkChar(data: string): boolean {
  if ([...data].length !== 1) return false;
  const code = data.codePointAt(0)!;
  return (
    (code >= 0x1100 && code <= 0x11ff) || // Hangul Jamo
    (code >= 0x3130 && code <= 0x318f) || // Hangul Compatibility Jamo
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0x3100 && code <= 0x312f) || // Bopomofo
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0x3040 && code <= 0x30ff) // Hiragana + Katakana
  );
}

function isImeKey(e: KeyboardEvent): boolean {
  return (
    e.isComposing ||
    e.keyCode === 229 ||
    e.key === 'Process' ||
    e.key === 'Unidentified' ||
    isCjkChar(e.key)
  );
}

export function attachInput(
  textarea: HTMLTextAreaElement,
  sink: InputSink,
  options: InputOptions = {},
): InputHandle {
  let composing = false;
  /** A real compositionstart arrived (not just a held first jamo). */
  let started = false;
  /** A compositionupdate arrived; without one, compositionstart may be spurious. */
  let hadUpdate = false;
  let preedit = '';
  let imeKeyDown = false;
  let held: { text: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let justCommitted: string | null = null;
  let clearCommitted: ReturnType<typeof setTimeout> | undefined;

  const showPreedit = (text: string | null) => options.preedit?.(text);

  const commit = (text: string) => {
    if (!text) return;
    justCommitted = text;
    clearTimeout(clearCommitted);
    clearCommitted = setTimeout(() => (justCommitted = null), 0);
    sink.text(text);
  };

  const dropHeld = () => {
    if (!held) return;
    clearTimeout(held.timer);
    held = null;
  };
  const flushHeld = () => {
    if (!held) return;
    const { text } = held;
    dropHeld();
    commit(text);
  };

  const endComposition = () => {
    composing = false;
    started = false;
    hadUpdate = false;
    preedit = '';
    showPreedit(null);
  };

  const clearTextarea = () => {
    if (!composing) textarea.value = '';
  };

  const listeners: Array<[string, EventListener]> = [];
  const on = <K extends keyof HTMLElementEventMap>(
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
  ) => {
    textarea.addEventListener(type, fn as EventListener);
    listeners.push([type, fn as EventListener]);
  };

  on('keydown', (e) => {
    flushHeld();
    if (isImeKey(e)) {
      imeKeyDown = true;
      return;
    }
    imeKeyDown = false;
    // A plain key before any compositionupdate: the compositionstart was
    // a focus artefact, not a composition.
    if (composing && !hadUpdate) endComposition();
    if (composing) return;
    if (sink.key(e)) e.preventDefault();
  });

  on('keyup', (e) => {
    imeKeyDown = false;
    flushHeld();
    if (composing || isImeKey(e)) return;
    sink.key(e);
  });

  on('compositionstart', () => {
    dropHeld();
    composing = true;
    started = true;
    hadUpdate = false;
    preedit = '';
    showPreedit('');
  });

  on('compositionupdate', (e) => {
    hadUpdate = true;
    preedit = e.data ?? '';
    showPreedit(preedit);
  });

  on('compositionend', (e) => {
    const text = preedit || e.data || '';
    endComposition();
    commit(text);
    setTimeout(clearTextarea, 0);
  });

  on('input', (e) => {
    const ie = e as InputEvent;
    switch (ie.inputType) {
      case 'deleteCompositionText':
        preedit = '';
        return;
      case 'insertCompositionText':
      case 'insertFromComposition':
        return;
      case 'insertText':
      case 'insertReplacementText':
        break;
      default:
        clearTextarea();
        return;
    }
    const data = ie.data ?? '';
    if (composing) {
      // Sogou-style finish: insertText inside a real composition commits it.
      if (started && ie.inputType === 'insertText') {
        const text = data || preedit;
        endComposition();
        commit(text);
        clearTextarea();
      }
      return;
    }
    if (data === justCommitted) {
      justCommitted = null;
      clearTextarea();
      return;
    }
    if ((imeKeyDown || ie.isComposing) && isCjkChar(data)) {
      // Possibly a first jamo racing ahead of compositionstart.
      flushHeld();
      held = { text: data, timer: setTimeout(flushHeld, HOLD_MS) };
      return;
    }
    commit(data);
    clearTextarea();
  });

  on('paste', (e) => {
    const text = e.clipboardData?.getData('text');
    if (text) sink.paste(text);
    e.preventDefault();
  });

  on('focus', () => sink.focus?.(true));
  on('blur', () => {
    imeKeyDown = false;
    sink.focus?.(false);
  });

  return {
    get composing() {
      return composing;
    },
    dispose() {
      dropHeld();
      clearTimeout(clearCommitted);
      for (const [type, fn] of listeners) textarea.removeEventListener(type, fn);
    },
  };
}

/** At most one caret re-report per this many ms while the cursor keeps moving (output bursts). */
const REPORT_MS = 50;

/**
 * Keep the (invisible) textarea on the cursor cell so the OS places the
 * IME candidate window there, and paint the preedit over the cell.
 *
 * Moving the textarea is not enough on WebKitGTK: it tells the input method
 * where the caret is (GtkIMContext cursor location -> IBus SetCursorLocation)
 * only when the editor state changes, not when the element moves. With
 * in-page preedit off (wry/Tauri) the IME draws the preedit itself at that
 * location, so a stale one puts it where the cursor was. Measured on
 * WebKitGTK 4.1 + IBus with in-page preedit off: a move alone, and
 * setSelectionRange to the same collapsed caret, report nothing; a value
 * change reports at once; a blur/focus cycle reports but restarts the input
 * context (and the host sees focus events). So {@link follow} re-reports with
 * a no-op value change on the empty textarea. GTK itself drops moves under
 * 10 px from the last reported point (a one-cell step of a narrow font).
 */
export class PreeditOverlay {
  readonly element: HTMLElement;
  private placed = { x: NaN, y: NaN, height: NaN };
  private lastReport = -Infinity;
  private reportTimer: ReturnType<typeof setTimeout> | undefined;
  /** True while an IME composition is open: the textarea is the IME's then. Set by the mount. */
  composing: () => boolean = () => false;

  constructor(
    private textarea: HTMLTextAreaElement,
    style: { color: string; background: string; font: string; lineHeight: number },
  ) {
    this.element = document.createElement('span');
    Object.assign(this.element.style, {
      position: 'absolute',
      display: 'none',
      whiteSpace: 'pre',
      pointerEvents: 'none',
      textDecoration: 'underline',
      color: style.color,
      backgroundColor: style.background,
      font: style.font,
      lineHeight: `${style.lineHeight}px`,
      zIndex: '1',
    } satisfies Partial<CSSStyleDeclaration>);
  }

  /** Host theme or font changed. */
  setStyle(style: { color?: string; background?: string; font?: string; lineHeight?: number }): void {
    const st = this.element.style;
    if (style.color !== undefined) st.color = style.color;
    if (style.background !== undefined) st.backgroundColor = style.background;
    if (style.font !== undefined) st.font = style.font;
    if (style.lineHeight !== undefined) st.lineHeight = `${style.lineHeight}px`;
  }

  /**
   * Move the textarea (and the overlay) to a cell rect in container px.
   * Writes styles only when the rect changed; returns whether it did.
   */
  place(rect: { x: number; y: number; height: number }): boolean {
    const p = this.placed;
    if (p.x === rect.x && p.y === rect.y && p.height === rect.height) return false;
    this.placed = { x: rect.x, y: rect.y, height: rect.height };
    const left = `${rect.x}px`;
    const top = `${rect.y}px`;
    const ta = this.textarea.style;
    ta.left = left;
    ta.top = top;
    ta.height = `${rect.height}px`;
    this.element.style.left = left;
    this.element.style.top = top;
    return true;
  }

  /**
   * Outside composition: keep the textarea on the cursor and make the
   * browser report the new caret to the input method (see the class note).
   * `moved` forces the report when the textarea stayed put in its container
   * but the container itself moved (host layout change).
   */
  follow(rect: { x: number; y: number; height: number }, moved = false): void {
    if (this.composing()) return;
    if (this.place(rect) || moved) this.reportCaret();
  }

  /** Leading edge at once, then at most one per REPORT_MS with a trailing report. */
  private reportCaret(): void {
    if (this.reportTimer !== undefined) return;
    const wait = this.lastReport + REPORT_MS - performance.now();
    if (wait <= 0) {
      this.nudge();
      return;
    }
    this.reportTimer = setTimeout(() => {
      this.reportTimer = undefined;
      this.nudge();
    }, wait);
  }

  private nudge(): void {
    const ta = this.textarea;
    // Only an empty, focused textarea: anything in it is input in flight
    // (a commit not yet cleared, a first jamo held for compositionstart),
    // and clearing it would also report the caret anyway.
    if (this.composing() || ta.ownerDocument.activeElement !== ta || ta.value !== '') return;
    this.lastReport = performance.now();
    // Programmatic value changes fire no input event.
    ta.value = ' ';
    ta.value = '';
  }

  show(text: string | null): void {
    if (text === null || text === '') {
      this.element.style.display = 'none';
      this.element.textContent = '';
      return;
    }
    this.element.textContent = text;
    this.element.style.display = '';
  }

  dispose(): void {
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
  }
}
