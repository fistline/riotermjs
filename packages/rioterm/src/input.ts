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
//    non-IME key before any compositionupdate clears that state, and on
//    macOS so does text.
//  - Some Windows IMEs (Sogou) finish with insertText instead of
//    compositionend; that commits only inside a real composition.
//  - Korean on macOS (WebKit) has no composition events: the input method
//    inserts a letter as text and rewrites it in place on the next key, as
//    long as it still finds the letter in the field. So the syllable being
//    written stays in the field and is shown as preedit, and is sent when
//    something ends it. Emptying the field earlier splits it into letters.
//    The order of the input event and its keydown is not relied on (WebKit
//    changed it twice in 2026).
//  - That input method can also go over to compositions. The key that asks
//    for hanja (Option+Return) then ends the composition first, and the
//    method reads the syllable back from the field: gone, it gives the key
//    up. So there too the last syllable stays until something ends it.
//  - A line break no key brought (dictation) is pasted: as a key it would
//    run what was said so far.

import { isWideCodepoint } from './glyph-fit.js';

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
  /**
   * Right before input in flight (a commit) is cleared from the textarea,
   * in the same task: the clear is an editor state change, so the browser
   * reports the caret where the textarea is placed by then.
   */
  beforeClear?: () => void;
}

export interface InputHandle {
  readonly composing: boolean;
  /**
   * Send the syllable still being written in the field (Korean on macOS). For a host action that writes to the
   * program without a key in the field: a press of the mouse, a menu.
   */
  settle(): void;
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

export const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Dead']);

/** On these keys nothing goes to a program: Num Lock, the volume, Print Screen. The view does not take them for typing either. */
const NAMED_FOR_PROGRAMS = /^(?:Enter|Tab|Backspace|Escape|Arrow\w+|Home|End|Page\w+|Insert|Delete|F\d+)$/;
export const namedForPrograms = (e: KeyboardEvent) => NAMED_FOR_PROGRAMS.test(e.key) || /^Numpad/.test(e.code ?? '');

export const isMac = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');
export const isLinux = () => /Linux/.test(globalThis.navigator?.platform ?? '');

/** The letter or syllable at the end; old Korean writes a syllable as a run of conjoining letters. */
const LAST_HANGUL =
  /(?:[\u3131-\u318e\uac00-\ud7a3]|[\u1100-\u115f\ua960-\ua97c]+[\u1160-\u11a7\ud7b0-\ud7c6]*[\u11a8-\u11ff\ud7cb-\ud7fb]*)$/;

/** A syllable written once more this long after the key that ended it is the input method letting go of it. */
const ENDED_MS = 300;

function isImeKey(e: KeyboardEvent): boolean {
  if (e.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Unidentified') return true;
  // Ctrl+C under a Korean layout is `ㅊ` with ctrlKey: a chord for the program, never text of an IME.
  return !e.ctrlKey && isCjkChar(e.key);
}

/**
 * The letter a chord names, lower case. A layout without Latin letters (Korean, Cyrillic) reports its own
 * character for Ctrl+C; the key's place on the keyboard says which chord was meant.
 */
export function chordLetter(e: KeyboardEvent): string {
  const key = e.key.toLowerCase();
  if ([...key].length !== 1 || key.charCodeAt(0) < 0x80) return key;
  return /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : key;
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
  /** The syllable the input method is writing in the field (macOS Korean): shown, not sent. */
  let syllable = '';
  /** What stands before it in the field: sent, and left there because the input method reads the field. */
  let sent = '';
  /** The syllable a key just ended: the input method may write it once more while letting go of it. */
  let ended: { text: string; until: number } | null = null;
  /** The input method shows its list of hanja for the syllable (Option+Return). */
  let choosing = false;
  /** Something other than a key ends the composition (focus left, the host settles): no key will follow to send a syllable. */
  let leaving = false;
  let clearCommitted: ReturnType<typeof setTimeout> | undefined;

  /** A key event in this task: what the field gets now is that key's. */
  let inKey = false;

  const showPreedit = (text: string | null) => options.preedit?.(text);
  /** Committed text to the sink. A line break in it that no key brought is no Enter. */
  const deliver = (text: string) => {
    if (/[\r\n]/.test(text) && !inKey && !imeKeyDown) sink.paste(text);
    else sink.text(text);
  };

  const commit = (text: string) => {
    if (!text) return;
    justCommitted = text;
    clearTimeout(clearCommitted);
    clearCommitted = setTimeout(() => (justCommitted = null), 0);
    deliver(text);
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
    if (composing || syllable) return;
    sent = '';
    if (textarea.value === '') return;
    options.beforeClear?.();
    textarea.value = '';
  };

  /** Not {@link commit}: no composition ended, so no echo of one is due, and the same syllable may follow. */
  const sendSyllable = () => {
    if (!syllable) return;
    const text = syllable;
    syllable = '';
    sent += text;
    sink.text(text);
  };
  const settle = () => {
    leaving = composing;
    if (!syllable) return;
    ended = { text: syllable, until: performance.now() + ENDED_MS };
    sendSyllable();
    showPreedit(null);
    clearTextarea();
  };

  /**
   * Text on macOS outside a composition. What happened is read from the field: a rewrite is an insertReplacementText
   * or, with WebKit's other event order, an insertText over the letter. False: not Korean being written.
   */
  const writeInPlace = (ie: InputEvent): boolean => {
    const { value } = textarea;
    const fresh = value.startsWith(sent) ? value.slice(sent.length) : (ie.data ?? '');
    const last = LAST_HANGUL.exec(fresh)?.[0] ?? '';
    if (!syllable) {
      // Letting go of the syllable only after the key that ended it. A person types a syllable letter by letter.
      const again = fresh !== '' && fresh === ended?.text && performance.now() < ended.until;
      if (again && (ie.inputType === 'insertReplacementText' || /[\uac00-\ud7a3]/.test(fresh))) {
        ended = null;
        clearTextarea();
        return true;
      }
      // Many letters at once (dictation) are finished.
      if (fresh === '' || fresh !== last) return false;
    }
    const before = fresh.slice(0, fresh.length - last.length);
    // A sink that settles the input inside text() must not send the new syllable before the old one.
    syllable = '';
    if (before) {
      sent += before;
      deliver(before);
    }
    syllable = last;
    showPreedit(syllable || null);
    clearTextarea();
    return true;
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
    inKey = true;
    setTimeout(() => (inKey = false), 0);
    flushHeld();
    leaving = false;
    // With a syllable open WebKit may mark a chord or Escape as the input method's (229): neither writes a letter.
    const command = e.ctrlKey || e.metaKey || (e.key === 'Escape' && !choosing);
    // Shift is part of a syllable (있); a dead key is a letter of its own.
    const modifier = MODIFIER_KEYS.has(e.key) && e.key !== 'Dead';
    choosing = (!!syllable || composing) && isImeKey(e) && (e.key === 'Enter' ? e.altKey : choosing && e.key !== 'Escape');
    if (syllable && !modifier && (command || !isImeKey(e))) {
      // The program does not have the syllable yet: the field takes the key, and the input event says what is left.
      const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
      if (e.key === 'Backspace' && plain && textarea.selectionEnd === textarea.value.length) return;
      settle();
    } else if (isImeKey(e)) {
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
    // The input method went over to a composition: it either takes the syllable in (selected) or writes after it.
    if (textarea.selectionStart === textarea.selectionEnd) {
      sendSyllable();
      choosing = false; // The next letter is written: the list of hanja is closed.
    }
    syllable = '';
    composing = true;
    leaving = false;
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
    const { value } = textarea;
    if (isMac() && !leaving && text !== '' && LAST_HANGUL.exec(text)?.[0] === text && value.endsWith(text)) {
      sent = value.slice(0, -text.length);
      syllable = text;
      showPreedit(syllable);
      return;
    }
    commit(text);
    sent = textarea.value;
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
        if (syllable && writeInPlace(ie)) return;
        clearTextarea();
        if ((ie.inputType === 'insertLineBreak' || ie.inputType === 'insertParagraph') && !composing) {
          if (!inKey && !imeKeyDown) sink.paste('\n');
        }
        return;
    }
    const data = ie.data ?? '';
    // The compositionstart was a focus artefact here too.
    if (composing && !hadUpdate && isMac()) endComposition();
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
    if (isMac() && writeInPlace(ie)) return;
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
    settle();
    const text = e.clipboardData?.getData('text');
    if (text) sink.paste(text);
    e.preventDefault();
  });

  on('focus', () => sink.focus?.(true));
  on('blur', () => {
    imeKeyDown = false;
    settle();
    sink.focus?.(false);
  });

  return {
    get composing() {
      return composing;
    },
    settle,
    dispose() {
      dropHeld();
      clearTimeout(clearCommitted);
      for (const [type, fn] of listeners) textarea.removeEventListener(type, fn);
    },
  };
}

/** At most one caret re-report per this many ms while the cursor keeps moving (output bursts). */
const REPORT_MS = 50;
/** How long the caret a commit predicted waits for the echo before the painted cursor wins again. */
const ECHO_MS = 500;

type CellRect = { x: number; y: number; height: number };

/** A composition as a picture: its place from the cell it is written at, and how far below that cell its last row is (px). */
export interface PreeditPicture {
  picture: HTMLCanvasElement;
  left: number;
  top: number;
  end: number;
}

/**
 * Cells a program's echo of `text` advances the cursor, or null when that is
 * not certain (controls, combining marks, emoji, ambiguous width): then the
 * caret is not predicted and waits for the echo.
 */
export function echoCells(text: string): number | null {
  let cells = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x20 && cp < 0x7f) cells += 1;
    else if (isWideCodepoint(cp)) cells += 2;
    else return null;
  }
  return cells > 0 ? cells : null;
}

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
 *
 * Following the painted cursor still leaves the commit of a Korean syllable
 * late: the key that commits it also starts the next syllable's preedit, and
 * the IME draws that preedit at the caret it knows at that moment, while the
 * cursor moves only when the program's echo is painted (commit -> PTY ->
 * echo -> frame -> paint). Real app (WebKitGTK + IBus): the echo is painted
 * 6-10 ms after the commit, but 35-60 ms whenever an unrelated long task of
 * the host page runs first (measured 30-50 ms tasks after each commit), so the
 * next syllable sat on the one just committed for that long. So a commit
 * moves the caret to where its echo will put the cursor ({@link expectEcho})
 * when the input layer clears the commit from the textarea (the next task, before the
 * echo): that clear is the value change that reports it. The painted cursor
 * wins again as soon as it moves, or after ECHO_MS if no echo moves it.
 */
export class PreeditOverlay {
  readonly element: HTMLElement;
  private placed = { x: NaN, y: NaN, height: NaN };
  private lastReport = -Infinity;
  private reportTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Commits whose echo is in flight: the painted cursor was `from`, each
   * commit's echo moves it to the next cell of `to` (in order).
   */
  private expected: { from: CellRect; to: CellRect[]; timer: ReturnType<typeof setTimeout> } | undefined;
  /** True while an IME composition is open: the textarea is the IME's then. Set by the mount. */
  composing: () => boolean = () => false;
  /** The painted cursor cell (container px). Set by the mount; read when a prediction expires. */
  cursor: () => CellRect | undefined = () => undefined;
  /** Picture of the preedit, drawn like committed text. Set by the mount; without it the text is shown in the page font. */
  paint: ((text: string, at: { x: number; y: number }) => PreeditPicture | undefined) | undefined;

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
  place(rect: CellRect): boolean {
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
  follow(rect: CellRect, moved = false): void {
    if (this.composing()) return;
    if (this.place(this.caret(rect)) || moved) this.reportCaret();
  }

  /**
   * Where the caret belongs given the painted cursor cell: the cell a commit
   * predicted while its echo is in flight (the painted cursor has not moved
   * since), else the painted cursor.
   */
  caret(cursor: CellRect): CellRect {
    const e = this.expected;
    if (!e) return cursor;
    const same = (r: CellRect) => r.x === cursor.x && r.y === cursor.y && r.height === cursor.height;
    if (same(e.from)) return e.to[e.to.length - 1];
    // An earlier commit's echo landed where predicted; later ones are still in flight.
    const landed = e.to.findIndex(same);
    if (landed >= 0 && landed < e.to.length - 1) {
      e.from = e.to[landed];
      e.to = e.to.slice(landed + 1);
      return e.to[e.to.length - 1];
    }
    this.dropExpected();
    return cursor;
  }

  /**
   * Text was committed at the painted cursor `cursor`: move the caret now to
   * where the program's echo will put the cursor (see the class note). No
   * prediction when the width is uncertain or the echo would wrap.
   */
  expectEcho(text: string, cursor: CellRect, cellWidth: number, cols: number): void {
    const cells = echoCells(text);
    if (cells === null || !(cellWidth > 0)) return;
    const base = this.caret(cursor); // a commit before the previous one's echo
    const col = Math.round(base.x / cellWidth) + cells;
    if (col >= cols) return;
    // The renderer places the cursor at column * width: the same product, so that caret() finds it (a sum of
    // fractional widths differs in the last bits).
    const to = { x: col * cellWidth, y: base.y, height: base.height };
    const prev = this.expected;
    clearTimeout(prev?.timer);
    const timer = setTimeout(() => {
      this.expected = undefined;
      const now = this.cursor();
      if (now) this.follow(now);
    }, ECHO_MS);
    this.expected = prev ? { from: prev.from, to: [...prev.to, to], timer } : { from: cursor, to: [to], timer };
    // The commit is still in the textarea: the input layer's clear places the
    // caret (beforeClear -> follow) and reports it. Moving it now would report
    // the caret after the uncleared text, a cell or more too far right
    // (measured: +14 px for 한). An already empty textarea is placed now.
    if (this.composing() || this.textarea.value !== '') return;
    if (this.place(to)) this.reportCaret();
  }

  private dropExpected(): void {
    clearTimeout(this.expected?.timer);
    this.expected = undefined;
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
    // The candidates open under the row that is being written.
    const ends = (below: number) => {
      const top = `${this.placed.y + below}px`;
      if (this.textarea.style.top !== top && !Number.isNaN(this.placed.y)) this.textarea.style.top = top;
    };
    if (text === null || text === '') {
      ends(0);
      this.element.style.display = 'none';
      this.element.textContent = '';
      return;
    }
    this.element.textContent = text;
    this.element.style.display = '';
    const drawn = this.paint?.(text, this.placed);
    this.element.style.visibility = drawn ? 'hidden' : '';
    ends(drawn?.end ?? 0);
    if (!drawn) return;
    // The text stays (hidden) as the content; the picture lies over it.
    Object.assign(drawn.picture.style, { position: 'absolute', left: `${drawn.left}px`, top: `${drawn.top}px`, visibility: 'visible' });
    this.element.appendChild(drawn.picture);
  }

  dispose(): void {
    clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.dropExpected();
  }
}
