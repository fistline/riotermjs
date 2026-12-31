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
// onResize (grid size, owner), onCopy (clipboard), onLink (open a URL),
// requestRows / onResync (data). Without a callback the effect does not
// happen: this module never touches the clipboard or opens windows.

import { A11yMirror, type A11yMirrorOptions } from './a11y.js';
import { CanvasRenderer, type CanvasLiveOptions, type CanvasRendererOptions } from './canvas.js';
import { attachInput, chordLetter, isLinux, isMac, MODIFIER_KEYS, namedForPrograms, PreeditOverlay, type InputHandle } from './input.js';
import {
  RemoteScreen,
  type Fold,
  type LinkHit,
  type Mods,
  type MouseButton,
  type RowRange,
  type ScrollState,
  type SearchMatch,
  type ViewMarks,
  type ViewPlace,
  type WireData,
  type WireInput,
} from './remote.js';
import { defaultTheme, themeExtra, withProgramColors, type ProgramColors, type Theme } from './theme.js';

export type LinkModifier = 'none' | 'ctrl' | 'meta' | 'alt' | 'shift' | 'mod';
/** Modifier that turns the wheel into fast scrolling. */
export type FastScrollModifier = 'alt' | 'ctrl' | 'shift' | 'meta';

export interface MountRemoteOptions extends CanvasRendererOptions {
  role?: 'owner' | 'observer';
  cols?: number;
  rows?: number;
  /** Semantic input for the remote VT (owner only). */
  onInput?: (event: WireInput) => void;
  /** The owner's grid changed (fit): resize the session. Never called for observers. */
  onResize?: (cols: number, rows: number) => void;
  /** A frame was lost or the view resumed: fetch a snapshot and apply() it. */
  onResync?: () => void;
  /** Scrollback rows the viewport needs; answer with the `rows` frame through apply(). */
  requestRows?: (startRowId: number, count: number) => void;
  /** Rows fetched beyond the viewport on each side. Default: one screen. */
  overscan?: number;
  /**
   * Link activation (OSC 8 or detected URL). Without it, links are not interactive.
   * `text` is what the user saw as the link (LinkHit.text) — compare it with `uri`
   * before opening an OSC 8 link whose text shows another place. `joined`: the address was put together from rows
   * that do not wrap into each other (joinFullRows): show it before opening it.
   */
  onLink?: (uri: string, info: { kind: LinkHit['kind']; text: string; joined?: boolean; event: MouseEvent }) => void;
  /** Modifier that arms link hover/activation. 'mod' = Cmd on macOS, Ctrl elsewhere. Default 'none'. */
  linkModifier?: LinkModifier;
  /** Detect plain-text URLs. Default true. */
  detectUrls?: boolean;
  /**
   * An address that fills its row to the last column goes on in the next one: for a program that wraps its rows
   * itself (a tmux pane). Asked at every look. Default: never.
   */
  joinFullRows?: () => boolean;
  /**
   * A link only the host can tell (a file that exists), asked where the program and `detectUrls` have none: the
   * unwrapped line and a place in it. `end` is excluded. Asked again at every look while the modifier is held, so it
   * answers from what it knows; `refreshLinks()` when it knows more.
   */
  findLink?: (text: string, at: number) => { uri: string; start: number; end: number } | undefined;
  /**
   * Clipboard writes go here (copy shortcut, copyOnSelect, copySelection()). Without it nothing is copied. `text` is
   * what the view holds of the selection, maybe nothing: see `screen.selectionHeld()`.
   */
  onCopy?: (text: string, range: RowRange | null) => void;
  /** A collapsed fold's line was clicked (setFolds): the host opens it. */
  onFold?: (foldId: number, event: MouseEvent) => void;
  /** Copy when a mouse selection ends. Default false. */
  copyOnSelect?: boolean;
  /** A person has selected something with the pointer, and let go of it: X11 and Wayland keep it for the middle button. */
  onSelect?: (text: string, range: RowRange | null) => void;
  /** Characters that end a word for double-click selection. Default: DEFAULT_WORD_SEPARATORS. */
  wordSeparators?: string;
  /** Right click selects the word under the pointer, unless it lands in the selection. Default false. */
  rightClickSelectsWord?: boolean;
  /** Typing, pasting or IME commit returns a scrolled view to the bottom. Default true. */
  scrollOnInput?: boolean;
  /** Wheel multiplier. Default 1; with fastScrollModifier held, fastScrollSensitivity (default 5). */
  scrollSensitivity?: number;
  fastScrollSensitivity?: number;
  /** Default 'alt'. */
  fastScrollModifier?: FastScrollModifier;
  /**
   * macOS: Option+key is Meta (the key's own character with alt, which the VT
   * sends as ESC-prefixed) instead of the character the layout composes
   * (Option+f = ƒ, sent as text). ASCII symbols the layout has on Option
   * only (`[`, `@`, `|` …) are typed either way. Default false, as in
   * xterm.js. Elsewhere Alt is always Meta.
   */
  macOptionIsMeta?: boolean;
  /**
   * macOS: Option+click selects text even while the program has mouse
   * tracking on (Shift does on every platform). Default false.
   */
  macOptionClickForcesSelection?: boolean;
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
  /** Return false to keep a keydown from the terminal (host shortcuts). Never called for IME keys. */
  customKeyHandler?: (event: KeyboardEvent) => boolean;
  autoFocus?: boolean;
}

/** Options setOptions() changes on a live view (a profile edited while it is open). */
export type RemoteLiveOptions = CanvasLiveOptions &
  Pick<
    MountRemoteOptions,
    | 'wordSeparators'
    | 'rightClickSelectsWord'
    | 'copyOnSelect'
    | 'scrollSensitivity'
    | 'fastScrollSensitivity'
    | 'fastScrollModifier'
    | 'linkModifier'
    | 'macOptionIsMeta'
    | 'macOptionClickForcesSelection'
  >;

export interface RemoteHandle {
  screen: RemoteScreen;
  renderer: CanvasRenderer;
  /** Any frame: snapshot/damage (seq chain) or a `rows` answer. */
  apply(frame: WireData): boolean;
  /** A `rows` answer (same as apply() with one). */
  history(frame: WireData): boolean;
  focus(): void;
  /**
   * Send the syllable still being written (Korean on macOS; owner). A host calls it before it writes to the program
   * past this view (a menu's paste) or takes the program away from it (another session, a hidden or closed view).
   */
  settleInput(): void;
  /** An input method is composing (owner); hosts hold their own shortcuts meanwhile. False for observers. */
  readonly composing: boolean;
  /** Host theme (resolved colours). The program's own colours stay over it. */
  setTheme(theme: Theme): void;
  /** The VT's `colors` message: the colours the program set, all of them. A host that paints around the view uses its `bg` too. */
  setColors(colors: ProgramColors): void;
  /** `findLink` would answer something else now: look again under the pointer. */
  refreshLinks(): void;
  /** Host font; the owner re-fits its grid. */
  setFont(font: { fontFamily?: string; fontSize?: number; lineHeight?: number }): void;
  /** Change pointer, keyboard, cursor and glyph options in place (no remount, no snapshot). Undefined keys stay. */
  setOptions(next: RemoteLiveOptions): void;
  /** Rows to draw as one line each; see RemoteScreen.setFolds. */
  setFolds(epoch: number, folds: Fold[]): void;
  /** Paint search hits found by the VT. */
  setSearchMatches(matches: SearchMatch[], active?: number): void;
  setActiveMatch(index: number, scroll?: boolean, covered?: number): void;
  /** Copy the selection through onCopy. False when nothing is selected or there is no onCopy. */
  copySelection(): boolean;
  getSelection(): string | undefined;
  selectAll(): void;
  clearSelection(): void;
  scrollLines(delta: number): void;
  scrollToBottom(): void;
  scrollToRow(rowId: number, align?: 'top' | 'center' | 'nearest'): void;
  scrollState(): ScrollState;
  restoreScroll(state: ScrollState): void;
  /** What the view looks at, to send along with a resize (onResize); undefined before the first snapshot. */
  marks(): ViewMarks | undefined;
  /** The VT's `place` message; see RemoteScreen.place. */
  place(place: ViewPlace): void;
  /** The next snapshot is of another session (RemoteScreen.forget), which has said nothing about its colours yet. */
  forget(): void;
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

/** DOM MouseEvent.button -> wire button; back/forward buttons are not reported. */
function buttonOf(button: number): MouseButton | undefined {
  return button === 0 ? 'left' : button === 1 ? 'middle' : button === 2 ? 'right' : undefined;
}

/** `buttons` bit of each `button`. */
const BUTTON_BIT = [1, 4, 2, 8, 16];

const NO_COLORS: ProgramColors = { type: 'colors', fg: null, bg: null, cursor: null, palette: {} };

/** A drag held past the edge of the view scrolls: how often, and lines a second at the edge, per row past it, at most. */
const EDGE_MS = 15;
/** How long a `mouseup` may take after a move that says the button is up. */
const RELEASE_MS = 100;
/** A program that draws clears a row before it writes it: other text under a selection is there for two looks this far apart. */
const CHANGED_MS = 150;
/** The rows a selection goes on in come at once. Those that come later were asked for by something else. */
const GROWN_MS = 2_000;
/** On a Mac a swipe goes on by itself after the fingers have gone. It is over when nothing comes for so long; at the latest after the other. */
const COAST_GAP_MS = 100;
const COAST_MS = 2000;
const EDGE_LINES = 10;
const EDGE_LINES_PER_ROW = 30;
const EDGE_LINES_MAX = 400;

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

const PRINTING_CODE = /^(?:Key[A-Z]|Digit\d|Intl\w+|Minus|Equal|Bracket\w+|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Space)$/;
const KEY_NAME = /^(?:F\d+|[A-Z][a-z]\w*)$/;

/** One character, or the several some layouts have on one key (Arabic `لا`). A longer `key` is the name of a key otherwise. */
const typesText = (e: KeyboardEvent) =>
  [...e.key].length === 1 || (PRINTING_CODE.test(e.code ?? '') && e.key !== '' && !KEY_NAME.test(e.key));

/** Keys that are no letter at their US places: what they type, and with Shift. */
const US_KEYS: Record<string, string> = {
  Minus: '-_', Equal: '=+', BracketLeft: '[{', BracketRight: ']}', Backslash: '\\|', Semicolon: ';:', Quote: '\'"',
  Backquote: '`~', Comma: ',<', Period: '.>', Slash: '/?', Space: '  ',
};
/** DOM keyCode of the same keys. WebKit takes it from the character the layout has there, if it knows that one. */
const US_KEY_CODES: Record<number, string> = {
  189: 'Minus', 187: 'Equal', 219: 'BracketLeft', 221: 'BracketRight', 220: 'Backslash', 186: 'Semicolon', 222: 'Quote',
  192: 'Backquote', 188: 'Comma', 190: 'Period', 191: 'Slash', 32: 'Space',
};
/**
 * Symbols that have another place in the pair than a US key's (`<` without Shift, `;` with it), by the key and WebKit's
 * `keyCode`, which is one for both: what the layouts of macOS have there, or most of them.
 */
const PAIRED_OTHERWISE: Record<string, string> = {
  Backquote188: '<', IntlBackslash188: '<', Minus187: '+', BracketRight187: '+', Period186: ':', Quote219: '{',
  Backslash221: '}', IntlBackslash220: '|',
  ShiftComma186: ';', ShiftComma190: '.', ShiftBracketLeft191: '/', ShiftBackslash222: "'",
};
const US_SHIFTED_DIGITS = ')!@#$%^&*(';
const ASCII_SYMBOL = /^[!-/:-@[-`{-~]$/;

/**
 * The key's own character, for Option as Meta: the event only has the one Option made of it. A letter or a symbol is
 * the layout's (`keyCode`), or that of the key's place where the layout has none that `keyCode` can tell.
 */
function metaKey(e: KeyboardEvent): string | undefined {
  const code = e.code ?? '';
  const symbol = US_KEY_CODES[e.keyCode];
  const letter =
    e.keyCode >= 65 && e.keyCode <= 90 ? String.fromCharCode(e.keyCode)
    : symbol ? undefined
    : /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return e.shiftKey ? letter : letter.toLowerCase();
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  // Of `=` Option makes `≠`, wherever it is.
  const otherwise = e.key === '≠' ? undefined : PAIRED_OTHERWISE[`${e.shiftKey ? 'Shift' : ''}${code}${e.keyCode}`];
  return otherwise ?? US_KEYS[symbol ?? code]?.[e.shiftKey ? 1 : 0];
}

/**
 * Option made a symbol a terminal needs (`[` on a French keyboard, `@` on a German one, the backquote of a Korean one):
 * the keyboard has it nowhere else, so it is typed, also with Option as Meta. A layout that has no Option character for
 * a key repeats the key's own (Korean: 31 symbols), which is a chord.
 */
function optionSymbol(e: KeyboardEvent): boolean {
  if (!ASCII_SYMBOL.test(e.key) || /^Numpad/.test(e.code)) return false;
  // Korean has no other backquote; a US layout has one on Shift+Option too, where M-~ is.
  if (e.code === 'Backquote' && e.key === '`') return !e.shiftKey;
  const digit = /^Digit(\d)$/.exec(e.code)?.[1];
  const own = digit ? (e.shiftKey ? US_SHIFTED_DIGITS[+digit] : digit) : US_KEYS[e.code]?.[e.shiftKey ? 1 : 0];
  return e.key !== own;
}

/** What a notch of the wheel scrolls: the usual number, also of WebKitGTK's own pages at a common size of window. */
const LINES_PER_NOTCH = 3;
/**
 * How far a mouse's wheel was turned, up positive; undefined for a touchpad, and where it is not WebKitGTK that tells.
 * WebKitGTK makes a notch more pixels the higher the page is, 84 at 775: several reports to a program for one notch. A
 * notch is 120 in `wheelDelta`, and a touchpad's is three times its pixels.
 */
function wheelNotches(wheelDelta: number | undefined, delta: number, mode: number): number | undefined {
  if (!wheelDelta || mode !== WheelEvent.DOM_DELTA_PIXEL || !isLinux()) return undefined;
  return Math.abs(Math.abs(wheelDelta) - 3 * Math.abs(delta)) <= 1 ? undefined : wheelDelta / 120;
}

function fastHeld(e: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>, which: FastScrollModifier): boolean {
  return which === 'ctrl' ? e.ctrlKey : which === 'meta' ? e.metaKey : which === 'shift' ? e.shiftKey : e.altKey;
}

const isCopyShortcut = (e: KeyboardEvent) =>
  (e.metaKey && !e.ctrlKey && !e.shiftKey && chordLetter(e) === 'c') || (e.ctrlKey && e.shiftKey && chordLetter(e) === 'c');

export function mountRemote(parent: HTMLElement, mountOptions: MountRemoteOptions = {}): RemoteHandle {
  // A copy: setOptions() changes it, and handlers read it when they run.
  const options: MountRemoteOptions = { ...mountOptions };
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
    findLink: options.findLink,
    joinFullRows: options.joinFullRows,
  });
  const renderer = new CanvasRenderer(screen, options);
  const disposers: Array<() => void> = [];
  if (options.onResync) {
    const sub = screen.onResync(options.onResync);
    disposers.push(() => sub.dispose());
  }
  let hostTheme: Theme = options.theme ?? defaultTheme;
  let programColors: ProgramColors = NO_COLORS;
  /** What is drawn: the host's theme under the program's colours. */
  let theme = hostTheme;

  const container = document.createElement('div');
  Object.assign(container.style, { position: 'relative', overflow: 'hidden' });
  container.appendChild(renderer.element);
  parent.appendChild(container);
  // Measured again in the document: WebKit hides user-installed fonts from a detached canvas.
  renderer.setFont({});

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
    if (!options.onCopy) return false;
    const text = screen.getSelection();
    // None of it may be here any more: the VT has it.
    if (!text && screen.selectionHeld()) return false;
    options.onCopy(text ?? '', screen.selectionRange());
    return true;
  };
  const selected = () => {
    const text = options.onSelect && screen.getSelection();
    if (options.onSelect && (text || !screen.selectionHeld())) options.onSelect(text ?? '', screen.selectionRange());
  };
  /** Tells of a selection once more, with the rows it goes on in, when they come soon. */
  let grown: (() => void) | null = null;
  const toBottom = () => {
    // What is left of a swipe would take the view up again.
    if (!screen.following && wheeling()) coasting = performance.now();
    screen.scrollToBottom();
  };
  /** Input reached the program: the selection is stale and the reader returns to the bottom. */
  const afterInput = () => {
    screen.clearSelection();
    clicked = null;
    if (options.scrollOnInput !== false) toBottom();
  };

  /** Where the last plain click was: Shift+click selects from there, however far the view went in between. */
  let clicked: { epoch: number; rowId: number; col: number; sideRight: boolean } | null = null;

  /** The last event of the wheel: when, which way, and whether it was the program's. */
  let wheel = { at: -Infinity, down: false, taken: false };
  /** Since when the rest of a swipe is dropped. */
  let coasting: number | null = null;
  const wheeling = () => isMac() && performance.now() - wheel.at < COAST_GAP_MS;
  /** This event is the rest of a swipe that was for something else: the view before a key, the program before it ended. */
  const coasts = (deltaY: number): boolean => {
    if (deltaY === 0) return false;
    const now = performance.now();
    const before = wheel;
    const going = wheeling() && deltaY > 0 === before.down;
    wheel = { at: now, down: deltaY > 0, taken: screen.modes.wheelToProgram };
    if (!going) coasting = null;
    else if (before.taken !== wheel.taken) coasting = now;
    if (coasting !== null && now - coasting > COAST_MS) coasting = null;
    return coasting !== null;
  };

  // ---- keyboard / IME (owner)

  let textarea: HTMLTextAreaElement | undefined;
  let preedit: PreeditOverlay | undefined;
  let input: InputHandle | undefined;
  if (owner) {
    const resizeSub = screen.onResize((cols, rows) => options.onResize?.(cols, rows));
    disposers.push(() => resizeSub.dispose());

    textarea = document.createElement('textarea');
    Object.assign(textarea.style, {
      position: 'absolute', left: '0', top: '0', width: '1px', height: '0', opacity: '0',
      padding: '0', border: '0', resize: 'none', overflow: 'hidden',
      // The hidden IME input needs a caret, independent of the visible preedit's font.
      // Inheriting the host's emoji font list delays native Hangul commits in WebKitGTK.
      fontFamily: 'ui-sans-serif, system-ui, sans-serif',
    } satisfies Partial<CSSStyleDeclaration>);
    for (const a of ['autocomplete', 'autocorrect', 'autocapitalize']) textarea.setAttribute(a, 'off');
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
    overlay.paint = (text, at) => renderer.paintPreedit(text, theme.foreground, theme.background, at);

    const handle = attachInput(
      textarea,
      {
        key(e) {
          if (e.type !== 'keydown') return false;
          // Option as Meta also covers the layout's dead keys (Option+e/u/i/n/` on US):
          // the key is the letter, not the start of an accent composition.
          const deadAsMeta = e.key === 'Dead' && e.altKey && !e.ctrlKey && !!options.macOptionIsMeta && isMac() && !!metaKey(e);
          if (MODIFIER_KEYS.has(e.key) && !deadAsMeta) return false;
          if (options.customKeyHandler && options.customKeyHandler(e) === false) return false;
          if (isCopyShortcut(e) && copy()) return true;
          // Browser shortcuts (cmd+v arrives as a paste event).
          if (e.metaKey) return false;
          if (e.ctrlKey && e.shiftKey && chordLetter(e) === 'v') return false;
          if (!deadAsMeta && !typesText(e) && !namedForPrograms(e)) return false;
          const macOption = e.altKey && !e.ctrlKey && isMac();
          if (macOption && options.macOptionIsMeta && !optionSymbol(e)) {
            // Option as Meta: the key's own character, with alt (the VT sends ESC + it).
            const k = metaKey(e) ?? e.key;
            send({ type: 'key', key: k, code: e.code, mods: modsOf(e), action: e.repeat ? 'repeat' : 'press' });
          } else if (typesText(e) && !e.ctrlKey && (!e.altKey || macOption)) {
            // macOS Option composes a character (Option+f = ƒ): that character is the input.
            send({ type: 'text', data: e.key });
          } else {
            send({ type: 'key', key: e.key, code: e.code, mods: modsOf(e), action: e.repeat ? 'repeat' : 'press' });
          }
          afterInput();
          return true;
        },
        text: (data) => {
          send({ type: 'text', data });
          afterInput();
          // IME commits: the caret goes where the echo will put the cursor (PreeditOverlay note).
          overlay.expectEcho(data, renderer.cursorRect(), renderer.cellWidth, screen.options.cols);
        },
        paste: (data) => {
          send({ type: 'paste', data });
          afterInput();
        },
        focus: (focused) => {
          renderer.setFocused(focused);
          send({ type: 'focus', focused });
          // The browser reports the caret on focus: be on the cursor by then.
          if (focused) overlay.follow(renderer.cursorRect());
        },
      },
      {
        preedit(text) {
          // What is being written is not sent yet, so nothing has brought the view back to the live screen.
          if (text && options.scrollOnInput !== false && !screen.scrollState().follow) toBottom();
          overlay.place(overlay.caret(renderer.cursorRect()));
          overlay.show(text);
        },
        beforeClear: () => overlay.follow(renderer.cursorRect()),
      },
    );
    input = handle;
    disposers.push(() => handle.dispose());
    // Keep the textarea on the cursor between compositions: the IME
    // (candidate window, and the preedit itself when the page has none)
    // opens wherever it is when the next composition starts.
    overlay.composing = () => handle.composing;
    overlay.cursor = () => renderer.cursorRect();
    const follow = renderer.onCursorMove(() => overlay.follow(renderer.cursorRect()));
    disposers.push(() => {
      follow.dispose();
      overlay.dispose();
    });
  } else {
    // Observers can select and copy; they own no input surface.
    container.tabIndex = 0;
    on(container, 'keydown', (e) => {
      if (isCopyShortcut(e) && copy()) e.preventDefault();
    });
  }
  renderer.setFocused(false);

  // ---- pointer: selection, program mouse, links

  const linkModifier = () => options.linkModifier ?? 'none';
  /** Option forces a selection over program mouse tracking (macOS, opt-in). */
  const optionForces = (e: Pick<MouseEvent, 'altKey'>) => !!options.macOptionClickForcesSelection && e.altKey && isMac();
  /** The program owns the pointer when it enabled mouse tracking (shift — or a forcing Option — overrides). Owner only. */
  const programOwns = (e: Pick<MouseEvent, 'shiftKey' | 'altKey'>) =>
    owner && screen.modes.mouse !== 'none' && !e.shiftKey && !optionForces(e);
  /**
   * The screen line the program knows for a viewport line. Scrolled back, the
   * view shows lines the program has not: motion past them is clamped.
   */
  const programRow = (row: number) => Math.min(screen.options.rows - 1, screen.liveLineAt(row) ?? 0);
  /** Buttons whose press was the program's, by `button`: their release and drag are too, also of one without a name there. */
  const pressed = new Map<number, MouseButton | undefined>();
  let selecting = false;
  let moved = false;
  let pending: { rowId: number; col: number; sideRight: boolean; kind: 'simple' | 'block' } | null = null;
  let lastCell = '';
  /** The press came with its button: a source that never fills `buttons` in says nothing with a move without one. */
  let tellsButtons = false;
  let lastPointer: { x: number; y: number } | null = null;
  type ModState = Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>;
  const NO_MODS: ModState = { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
  let lastMods: ModState = NO_MODS;

  const updateHover = (
    at: { x: number; y: number } | null,
    mods: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  ) => {
    let link: LinkHit | undefined;
    const overFold = !!at && !!options.onFold && !selecting && !!screen.foldLineAt(renderer.cellAt(at.x, at.y).row);
    if (at && options.onLink && !selecting && !programOwns(mods) && modifierHeld(mods, linkModifier())) {
      const { col, row } = renderer.cellAt(at.x, at.y);
      link = screen.linkAt(row, col);
    }
    renderer.setHoverLink(link ? { line: link.line, startCol: link.startCol, endLine: link.endLine, endCol: link.endCol } : null);
    container.style.cursor = link || overFold ? 'pointer' : '';
  };

  /** The far end of the selection goes where the pointer is. */
  const extendDrag = (e: { clientX: number; clientY: number }) => {
    const { col, row, sideRight } = renderer.cellAt(e.clientX, e.clientY);
    if (pending) {
      screen.selectionBeginAt(pending.rowId, pending.col, pending.kind, pending.sideRight);
      pending = null;
    }
    screen.selectionUpdate(row, col, sideRight);
    // Within half a cell of the press it is a click still.
    moved ||= screen.hasSelection();
  };

  // Past the top or bottom edge the view scrolls for as long as the pointer stays there, faster the further it is.
  let edge: { timer: ReturnType<typeof setInterval>; at: { clientX: number; clientY: number }; lines: number } | null = null;
  /** Pixels past the edge; negative above it. */
  const pastEdge = (y: number) => {
    const { top, bottom, height } = renderer.element.getBoundingClientRect();
    return height === 0 || (y >= top && y <= bottom) ? 0 : y < top ? y - top : y - bottom;
  };
  const stopEdge = () => {
    clearInterval(edge?.timer);
    edge = null;
  };
  const edgeStep = () => {
    if (!edge) return;
    const past = pastEdge(edge.at.clientY);
    const rows = Math.abs(past) / renderer.cellHeight;
    edge.lines += (Math.min(EDGE_LINES_MAX, EDGE_LINES + rows * EDGE_LINES_PER_ROW) * EDGE_MS) / 1000;
    const whole = Math.trunc(edge.lines);
    if (whole === 0) return;
    edge.lines -= whole;
    screen.scrollLines(past < 0 ? whole : -whole);
    extendDrag(edge.at);
  };

  /** The far end goes to where the pointer is, if that is another cell than before. */
  const dragTo = (e: MouseEvent) => {
    const { col, row, sideRight } = renderer.cellAt(e.clientX, e.clientY);
    const key = `${row}:${col}:${sideRight}`;
    if (key === lastCell) return;
    lastCell = key;
    extendDrag(e);
  };

  // The button is up in a move. WebKit asks the mouse for that, not the event, so the `mouseup` may be still to come
  // (and has the place): the press ends by itself only when none does, as when the button went up outside the window.
  let released: ReturnType<typeof setTimeout> | undefined;
  const heldAgain = () => {
    clearTimeout(released);
    released = undefined;
  };

  /** The button went up, or it did where no event told. */
  const endDrag = () => {
    heldAgain();
    stopEdge();
    selecting = false;
    pending = null;
    if (moved) made(!!options.copyOnSelect);
  };
  /** A selection was made. */
  const made = (andCopy: boolean) => {
    if (andCopy) copy();
    selected();
    const until = performance.now() + GROWN_MS;
    grown = screen.selectionGrows ? () => performance.now() < until && made(andCopy) : null;
  };
  const releaseProgram = (e: MouseEvent, buttons: number[]) => {
    heldAgain();
    const { col, row } = renderer.cellAt(e.clientX, e.clientY);
    for (const b of buttons) {
      const button = pressed.get(b);
      pressed.delete(b);
      // X10 reports presses only.
      if (!button || screen.modes.mouse === 'x10' || screen.modes.mouse === 'none') continue;
      send({ type: 'mouse', action: { kind: 'release' }, button, col, row: programRow(row), mods: modsOf(e) });
    }
  };
  /** Buttons a move says are up. */
  const letGo = (e: MouseEvent) => (selecting ? [0] : [...pressed.keys()]).filter((b) => !(e.buttons & (BUTTON_BIT[b] ?? 0)));

  on(container, 'mousedown', (e) => {
    if ((e.target as HTMLElement).dataset?.rioScrollbar) return;
    (textarea ?? container).focus();
    // What the pointer brings about (a paste, the program's own click) comes after what was being written.
    input?.settle();
    e.preventDefault();
    // Another button during a drag that selects does nothing.
    if (selecting && e.button !== 0) return;
    heldAgain();
    tellsButtons = e.buttons !== 0;
    const { col, row, sideRight } = renderer.cellAt(e.clientX, e.clientY);
    // A press on scrollback (a collapsed fold too) is the view's: the program has no such line.
    if (programOwns(e) && screen.liveLineAt(row) !== undefined) {
      const button = buttonOf(e.button);
      pressed.set(e.button, button);
      if (button) send({ type: 'mouse', action: { kind: 'press' }, button, col, row: programRow(row), mods: modsOf(e) });
      return;
    }
    // On a Mac Ctrl+click is the right click, unless Ctrl is for links.
    if (e.button === 2 || (e.button === 0 && e.ctrlKey && isMac() && linkModifier() !== 'ctrl')) {
      if (options.rightClickSelectsWord && !screen.selectionContains(row, col)) {
        screen.selectionBegin(row, col, 'word');
        made(false);
      }
      return;
    }
    if (e.button !== 0) return;
    grown = null;
    lastCell = `${row}:${col}:${sideRight}`;
    const from = e.shiftKey && !screen.hasSelection() && screen.modes.mouse === 'none' ? clicked : null;
    clicked = null;
    if (from && from.epoch === screen.epoch && from.rowId >= screen.scrollRange().oldestRowId) {
      screen.selectionBeginAt(from.rowId, from.col, 'simple', from.sideRight);
      screen.selectionExtend(row, col, sideRight);
      selecting = moved = true;
      return;
    }
    if (e.shiftKey && screen.hasSelection()) {
      screen.selectionExtend(row, col, sideRight);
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
    // Alt drags a block — unless it is Option forcing a plain selection over mouse tracking.
    const forced = screen.modes.mouse !== 'none' && optionForces(e);
    pending = { rowId: screen.rowIdAt(row), col, sideRight, kind: e.altKey && !forced ? 'block' : 'simple' };
    selecting = true;
    moved = false;
  });

  on(win, 'mousemove', (ev) => {
    const e = ev as MouseEvent;
    lastPointer = { x: e.clientX, y: e.clientY };
    if (tellsButtons && letGo(e).length > 0) {
      stopEdge();
      released ??= setTimeout(() => (selecting ? endDrag() : releaseProgram(e, letGo(e))), RELEASE_MS);
      return;
    }
    heldAgain();
    if (selecting) {
      if (pastEdge(e.clientY) === 0) stopEdge();
      else if (edge) edge.at = e;
      else {
        edge = { timer: setInterval(edgeStep, EDGE_MS), at: e, lines: 1 };
        edgeStep();
      }
      dragTo(e);
      return;
    }
    // Motion only when the program asked for it: 'drag' while a button
    // is held, 'motion' always over the view (button 'none' if none held).
    const mode = screen.modes.mouse;
    // Of several buttons, the one pressed last.
    const held = [...pressed.values()].filter((b) => b !== undefined).at(-1);
    const wantsMotion = (mode === 'drag' && held !== undefined) || mode === 'motion';
    if (owner && wantsMotion && (pressed.size > 0 || renderer.element.contains(e.target as Node))) {
      const { col, row } = renderer.cellAt(e.clientX, e.clientY);
      const key = `${row}:${col}`;
      if (key === lastCell) return;
      lastCell = key;
      send({ type: 'mouse', action: { kind: 'move' }, button: held ?? 'none', col, row: programRow(row), mods: modsOf(e) });
    }
  });

  on(win, 'mouseup', (ev) => {
    const e = ev as MouseEvent;
    if (pressed.has(e.button)) {
      releaseProgram(e, [e.button]);
      return;
    }
    if (!selecting || e.button !== 0) return;
    if (released) dragTo(e);
    const press = pending;
    endDrag();
    if (!moved) {
      if (press) clicked = { epoch: screen.epoch, ...press };
      // A click, not a drag: activate the link that was pressed. Output may have moved another one under the pointer.
      const { col, row } = press ? { col: press.col, row: screen.lineOf(press.rowId) } : renderer.cellAt(e.clientX, e.clientY);
      const fold = screen.foldLineAt(row);
      if (fold) {
        options.onFold?.(fold.id, e);
        return;
      }
      const link = options.onLink && modifierHeld(e, linkModifier()) ? screen.linkAt(row, col) : undefined;
      if (link) options.onLink!(link.uri, { kind: link.kind, text: link.text, ...(link.joined ? { joined: true } : {}), event: e });
    }
  });

  // Whatever took the window's focus takes the `mouseup` too.
  on(win, 'blur', () => {
    if (selecting) endDrag();
    // Nothing tells that the modifier is let go meanwhile.
    lastMods = NO_MODS;
    updateHover(null, NO_MODS);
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

  // ---- wheel: the program (when it takes the wheel), else the local viewport

  let wheelAcc = 0;
  on(
    container,
    'wheel',
    (e) => {
      e.preventDefault();
      // Shift turns the wheel of a mouse sideways (macOS, GTK).
      const sideways = e.deltaY === 0 && e.shiftKey;
      const deltaY = sideways ? e.deltaX : e.deltaY;
      if (coasts(deltaY)) return;
      // While a person selects, the wheel takes them to more of the text.
      const toProgram = owner && screen.modes.wheelToProgram && !e.shiftKey && !selecting;
      const { wheelDeltaX, wheelDeltaY } = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
      const notches = wheelNotches(sideways ? wheelDeltaX : wheelDeltaY, deltaY, e.deltaMode);
      const fast = fastHeld(e, options.fastScrollModifier ?? 'alt');
      const sens = fast ? (options.fastScrollSensitivity ?? 5) : (options.scrollSensitivity ?? 1);
      const lines =
        notches !== undefined
          ? // A program with the mouse scrolls by its own number of lines for each report.
            notches * (toProgram && screen.modes.mouse !== 'none' ? 1 : LINES_PER_NOTCH)
          : e.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? -deltaY
            : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? -deltaY * screen.options.rows
              : -deltaY / renderer.cellHeight;
      if (!Number.isFinite(lines)) return;
      // Trackpads send fractions of a line; keep them instead of dropping
      // them, but not across a change of direction.
      if (Math.sign(lines) !== Math.sign(wheelAcc)) wheelAcc = 0;
      wheelAcc += lines * sens;
      const whole = Math.trunc(wheelAcc);
      if (whole === 0) return;
      wheelAcc -= whole;
      // wheelToProgram covers mouse tracking and alternate scroll (alt
      // screen + 1007); the VT encodes either. Shift keeps the wheel local.
      // The alternate screen has no history here. With Shift the host may know who keeps it (tmux); it is no report.
      if (toProgram || (owner && screen.altScreen && e.shiftKey && !selecting)) {
        const { col, row } = renderer.cellAt(e.clientX, e.clientY);
        send({ type: 'mouse', action: { kind: 'wheel', lines: whole }, button: 'none', col, row: programRow(row), mods: modsOf(e) });
      } else if (!screen.altScreen) {
        screen.scrollLines(whole);
        // The pointer is over other text now.
        if (selecting && !pending) extendDrag(e);
      }
    },
    { passive: false },
  );

  // ---- scrollbar (viewport over the VT's scrollback)

  let track: HTMLElement | undefined;
  let thumb: HTMLElement | undefined;
  let lastBar = '';
  const thumbSize = () => {
    const { history, rows } = screen.scrollLinesRange();
    const height = container.clientHeight || rows * renderer.cellHeight;
    const size = Math.max(16, (height * rows) / (history + rows));
    return { size, room: Math.max(1, height - size) };
  };
  const updateScrollbar = () => {
    if (!track || !thumb) return;
    const { history, top: above } = screen.scrollLinesRange();
    const show = !screen.altScreen && history > 0;
    const { size: thumbH, room } = thumbSize();
    const top = history > 0 ? (above / history) * room : 0;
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
    /** Where the pointer took the thumb, and how far down that was: the history may grow under it. */
    let drag: { y: number; at: number } | null = null;
    on(thumb, 'pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      thumb!.setPointerCapture?.(e.pointerId);
      const { history, top } = screen.scrollLinesRange();
      drag = { y: e.clientY, at: history > 0 ? (top / history) * thumbSize().room : 0 };
    });
    on(thumb, 'pointermove', (e) => {
      if (!drag) return;
      const at = (drag.at + e.clientY - drag.y) / thumbSize().room;
      screen.scrollToLine(Math.round(Math.min(1, at) * screen.scrollLinesRange().history));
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
  /**
   * The parent's padding (a host pads the view with CSS): read when the box changes
   * (ResizeObserver — a padding change resizes the content box — and font/option
   * changes), not on every frame an observer re-scales.
   */
  let pad = { x: 0, y: 0 };
  const readPadding = () => {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(parent) : undefined;
    const px = (v: string | undefined) => parseFloat(v ?? '') || 0;
    pad = { x: px(cs?.paddingLeft) + px(cs?.paddingRight), y: px(cs?.paddingTop) + px(cs?.paddingBottom) };
  };
  readPadding();
  /** The parent's content box: its client size less its padding. */
  const contentBox = () => ({
    width: Math.max(0, parent.clientWidth - pad.x),
    height: Math.max(0, parent.clientHeight - pad.y),
  });
  const refit = () => {
    readPadding();
    fitBox();
  };
  const fitBox = () => {
    const box = contentBox();
    if (owner) {
      renderer.fit(box.width, box.height);
      // The host moved or resized the view: the caret moved on screen.
      preedit?.follow(renderer.cursorRect(), true);
      return;
    }
    const w = screen.options.cols * renderer.cellWidth;
    const h = screen.options.rows * renderer.cellHeight;
    const scale = Math.min(1, box.width / w || 1, box.height / h || 1);
    if (scale === lastScale) return;
    lastScale = scale;
    Object.assign(renderer.element.style, { transformOrigin: '0 0', transform: `scale(${scale})` });
    // The box takes the scaled size so overlays (scrollbar) line up.
    Object.assign(container.style, { width: `${w * scale}px`, height: `${h * scale}px` });
  };
  /** The cell may have another size: re-fit (owner) or re-scale (observer). */
  const remeasured = () => {
    preedit?.setStyle({ font: renderer.fontCss, lineHeight: renderer.cellHeight });
    lastScale = -1;
    refit();
  };
  const scaleSub = renderer.onScaleChange(remeasured);
  disposers.push(() => scaleSub.dispose());
  const observer = new ResizeObserver(refit);
  observer.observe(parent);
  // Other text where a person selected: a copy would be of something they never saw selected.
  let look: ReturnType<typeof setTimeout> | undefined;
  const otherText = () => !selecting && screen.selectionChanged();
  disposers.push(() => clearTimeout(look));
  const updateSub = screen.onUpdate(() => {
    if (grown && !screen.selectionGrows) {
      const tell = grown;
      grown = null; // what hears of it may bring the next update
      tell();
    }
    if (look === undefined && otherText()) {
      look = setTimeout(() => {
        look = undefined;
        if (otherText()) screen.clearSelection();
      }, CHANGED_MS);
    }
    if (!owner) fitBox();
    updateScrollbar();
    a11y?.update();
    if (renderer.isPaused) return;
    // Content moved under a still pointer.
    if (lastPointer && (options.onLink || options.onFold)) updateHover(lastPointer, lastMods);
  });
  disposers.push(() => updateSub.dispose());

  // ---- visibility

  let paused = false;
  const pause = () => {
    if (paused) return;
    paused = true;
    stopEdge();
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

  const applyTheme = () => {
    theme = withProgramColors(hostTheme, programColors);
    renderer.setTheme(theme);
    preedit?.setStyle({ color: theme.foreground, background: theme.background });
    if (thumb) thumb.style.background = themeExtra(theme).scrollbarThumb;
  };

  const setColors = (next: ProgramColors) => {
    // It comes with every snapshot; drawing everything again is for a change.
    if (JSON.stringify(next) === JSON.stringify(programColors)) return;
    programColors = next;
    applyTheme();
  };

  if (owner && options.autoFocus !== false) textarea!.focus();

  return {
    screen,
    renderer,
    apply: (frame) => screen.apply(frame),
    history: (frame) => screen.history(frame),
    focus: () => (textarea ?? container).focus(),
    settleInput: () => input?.settle(),
    get composing() {
      return input?.composing ?? false;
    },
    setTheme(next) {
      hostTheme = next;
      applyTheme();
    },
    setColors,
    setFont(font) {
      renderer.setFont(font);
      remeasured();
    },
    setOptions(next) {
      const defined = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as RemoteLiveOptions;
      const {
        cursorStyle, cursorInactiveStyle, cursorBlink, fontWeight, fontWeightBold, letterSpacing, allowTransparency,
        ...view
      } = defined;
      Object.assign(options, view);
      if (view.wordSeparators !== undefined) screen.setWordSeparators(view.wordSeparators);
      const metricsBefore = `${renderer.cellWidth}x${renderer.cellHeight}`;
      renderer.setOptions({ cursorStyle, cursorInactiveStyle, cursorBlink, fontWeight, fontWeightBold, letterSpacing, allowTransparency });
      if (`${renderer.cellWidth}x${renderer.cellHeight}` !== metricsBefore) {
        remeasured();
      }
      if (view.linkModifier !== undefined && lastPointer) updateHover(lastPointer, lastMods);
    },
    refreshLinks() {
      if (lastPointer) updateHover(lastPointer, lastMods);
    },
    setFolds: (epoch, folds) => screen.setFolds(epoch, folds),
    setSearchMatches: (matches, active) => screen.setSearchMatches(matches, active),
    setActiveMatch: (index, scroll, covered) => screen.setActiveMatch(index, scroll, covered),
    copySelection: copy,
    getSelection: () => screen.getSelection(),
    selectAll() {
      grown = null;
      screen.selectAll();
    },
    clearSelection: () => screen.clearSelection(),
    scrollLines: (d) => screen.scrollLines(d),
    scrollToBottom: toBottom,
    scrollToRow: (id, align) => screen.scrollToRow(id, align),
    scrollState: () => screen.scrollState(),
    restoreScroll: (s) => screen.restoreScroll(s),
    marks: () => screen.marks(),
    place: (p) => screen.place(p),
    forget() {
      // A drag was over the rows of the session before, a press for its program.
      heldAgain();
      stopEdge();
      selecting = false;
      pressed.clear();
      pending = clicked = null;
      screen.forget();
      setColors(NO_COLORS);
    },
    setAccessibility,
    pause,
    resume,
    get paused() {
      return paused;
    },
    dispose() {
      observer.disconnect();
      heldAgain();
      stopEdge();
      for (const d of disposers) d();
      a11y?.dispose();
      renderer.dispose();
      screen.dispose();
      container.remove();
    },
  };
}
