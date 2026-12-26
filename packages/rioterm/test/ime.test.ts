// @vitest-environment happy-dom
//
// IME composition contract of attachInput, replayed as the event orders
// real browsers produce (Chromium, WebKitGTK + IBus, WKWebView, Sogou on
// WebView2). Every committed syllable must reach the sink exactly once
// and no raw jamo may leak.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { attachInput, open, type InputSink } from '../src/index.js';
import { echoCells } from '../src/input.js';
import { ensureWasm } from './helpers.js';

beforeAll(ensureWasm);

/** happy-dom's CompositionEvent drops `data`; build the event by hand. */
function composition(type: string, data: string): Event {
  const e = new Event(type, { bubbles: true });
  Object.defineProperty(e, 'data', { value: data });
  return e;
}

type Op =
  | { t: 'keydown' | 'keyup'; key: string; keyCode?: number; isComposing?: boolean }
  | { t: 'start' }
  | { t: 'update'; d: string }
  | { t: 'end'; d: string }
  | { t: 'input'; d: string; inputType: string; isComposing?: boolean }
  | { t: 'wait'; ms: number };

function harness() {
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);
  const log: string[] = [];
  const sink: InputSink = {
    key(e) {
      log.push(`key:${e.type}:${e.key}`);
      return e.type === 'keydown';
    },
    text: (d) => log.push(`text:${d}`),
    paste: (d) => log.push(`paste:${d}`),
    focus: (f) => log.push(`focus:${f}`),
  };
  const preedits: Array<string | null> = [];
  const handle = attachInput(textarea, sink, { preedit: (p) => preedits.push(p) });
  const keyEvent = (type: string, key: string, keyCode = 0, isComposing = false) => {
    const e = new KeyboardEvent(type, { key, isComposing, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { value: keyCode });
    return e;
  };
  async function play(ops: Op[]) {
    for (const op of ops) {
      switch (op.t) {
        case 'keydown':
        case 'keyup':
          textarea.dispatchEvent(keyEvent(op.t, op.key, op.keyCode ?? 0, op.isComposing ?? false));
          break;
        case 'start':
          textarea.dispatchEvent(composition('compositionstart', ''));
          break;
        case 'update':
          textarea.dispatchEvent(composition('compositionupdate', op.d));
          break;
        case 'end':
          textarea.dispatchEvent(composition('compositionend', op.d));
          break;
        case 'input':
          textarea.dispatchEvent(
            new InputEvent('input', { data: op.d, inputType: op.inputType, isComposing: op.isComposing ?? false }),
          );
          break;
        case 'wait':
          await new Promise((r) => setTimeout(r, op.ms));
      }
    }
  }
  return { textarea, log, preedits, play, handle, keyEvent };
}

let current: ReturnType<typeof harness> | undefined;
afterEach(() => {
  current?.handle.dispose();
  current?.textarea.remove();
  current = undefined;
});
const mount = () => (current = harness());

describe('attachInput — composition', () => {
  it('commits a Chromium composition once, from the last update', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'Process', keyCode: 229 },
      { t: 'start' },
      { t: 'update', d: 'ㅎ' },
      { t: 'input', d: 'ㅎ', inputType: 'insertCompositionText', isComposing: true },
      { t: 'update', d: '하' },
      { t: 'update', d: '한' },
      // Chromium can hand compositionend stale data.
      { t: 'end', d: '하' },
    ]);
    expect(h.log).toEqual(['text:한']);
    expect(h.preedits).toEqual(['', 'ㅎ', '하', '한', null]);
  });

  it('WebKitGTK delete-then-commit commits each syllable once and drops a deleted preedit', async () => {
    const h = mount();
    for (let i = 0; i < 2; i++) {
      await h.play([
        { t: 'start' },
        { t: 'update', d: '한' },
        { t: 'input', d: '', inputType: 'deleteCompositionText' },
        { t: 'end', d: '' },
        { t: 'input', d: '한', inputType: 'insertFromComposition' },
        { t: 'end', d: '한' },
      ]);
    }
    await h.play([
      { t: 'start' },
      { t: 'update', d: 'ㄱ' },
      { t: 'input', d: '', inputType: 'deleteCompositionText' },
      { t: 'end', d: '' },
    ]);
    expect(h.log).toEqual(['text:한', 'text:한']);
  });

  it('Enter that ends a composition commits first, then reaches the sink as a key', async () => {
    const h = mount();
    await h.play([
      { t: 'start' },
      { t: 'update', d: '글' },
      { t: 'keydown', key: 'Enter', keyCode: 229, isComposing: true },
      { t: 'end', d: '글' },
      { t: 'keydown', key: 'Enter', keyCode: 13 },
    ]);
    expect(h.log).toEqual(['text:글', 'key:keydown:Enter']);
  });

  it('keeps IME keydowns away from the sink', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'Unidentified', keyCode: 229 },
      { t: 'keydown', key: 'Process', keyCode: 229 },
      { t: 'keydown', key: 'ㄷ', keyCode: 229 },
      { t: 'keydown', key: '한', keyCode: 0 },
      { t: 'keydown', key: 'Enter', keyCode: 13, isComposing: true },
      { t: 'keydown', key: 'b', keyCode: 66 },
    ]);
    expect(h.log).toEqual(['key:keydown:b']);
  });

  it('WebKit insertText without any composition commits immediately', async () => {
    const h = mount();
    await h.play([{ t: 'input', d: '한', inputType: 'insertText' }]);
    expect(h.log).toEqual(['text:한']);
  });

  it('drops a first jamo that raced ahead of compositionstart (WKWebView)', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'Unidentified', keyCode: 229 },
      { t: 'input', d: 'ㅎ', inputType: 'insertText' },
      { t: 'start' },
      { t: 'update', d: '하' },
      { t: 'end', d: '하' },
      { t: 'keyup', key: 'ㅎ', keyCode: 229 },
    ]);
    expect(h.log).toEqual(['text:하']);
  });

  it('delivers a held jamo when no composition follows', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'Unidentified', keyCode: 229 },
      { t: 'input', d: 'ㅎ', inputType: 'insertText' },
      { t: 'keyup', key: 'Unidentified', keyCode: 229 },
    ]);
    expect(h.log).toEqual(['text:ㅎ']);
    const g = h;
    await g.play([
      { t: 'keydown', key: 'Unidentified', keyCode: 229 },
      { t: 'input', d: 'ㄱ', inputType: 'insertText' },
      { t: 'wait', ms: 150 },
    ]);
    expect(g.log).toEqual(['text:ㅎ', 'text:ㄱ']);
  });

  it('a plain key clears a spurious compositionstart (focus artefact)', async () => {
    const h = mount();
    await h.play([{ t: 'start' }, { t: 'keydown', key: 'a', keyCode: 65 }]);
    expect(h.log).toEqual(['key:keydown:a']);
    expect(h.handle.composing).toBe(false);
  });

  it('Sogou-style insertText finishes a real composition once', async () => {
    const h = mount();
    await h.play([
      { t: 'start' },
      { t: 'update', d: '你' },
      { t: 'input', d: '你', inputType: 'insertText' },
    ]);
    expect(h.log).toEqual(['text:你']);
    expect(h.handle.composing).toBe(false);
  });

  it('an echo of the commit as insertText in the same task is not sent twice', async () => {
    const h = mount();
    await h.play([
      { t: 'start' },
      { t: 'update', d: '한' },
      { t: 'end', d: '한' },
      { t: 'input', d: '한', inputType: 'insertText' },
    ]);
    expect(h.log).toEqual(['text:한']);
  });

  // Cases carried over from moum-ops' xterm-era IME matrix
  // (src/lib/utils/terminal-common/__tests__/ime-handler.test.ts) that had no
  // exact counterpart here.

  it('WKWebView inverted order with per-jamo IME keydowns commits only the syllable', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'Unidentified', keyCode: 229 },
      { t: 'input', d: 'ㅎ', inputType: 'insertText' },
      { t: 'start' },
      { t: 'update', d: 'ㅎ' },
      { t: 'keydown', key: 'ㅏ', keyCode: 229 },
      { t: 'update', d: '하' },
      { t: 'keydown', key: 'ㄴ', keyCode: 229 },
      { t: 'update', d: '한' },
      { t: 'end', d: '한' },
    ]);
    expect(h.log).toEqual(['text:한']);
  });

  it('Sogou pinyin preedit never leaks: only the chosen character is sent', async () => {
    const h = mount();
    await h.play([
      { t: 'start' },
      { t: 'update', d: 'zhong' },
      { t: 'update', d: '中' },
      { t: 'input', d: '中', inputType: 'insertText' },
      { t: 'wait', ms: 150 },
    ]);
    expect(h.log).toEqual(['text:中']);
  });

  it('Doubao-style keyCode 229 for plain latin letters still types (no composition)', async () => {
    const h = mount();
    await h.play([
      { t: 'keydown', key: 'a', keyCode: 229 },
      { t: 'input', d: 'a', inputType: 'insertText' },
      { t: 'keyup', key: 'a', keyCode: 229 },
      { t: 'keydown', key: 'b', keyCode: 229 },
      { t: 'input', d: 'b', inputType: 'insertText' },
      { t: 'wait', ms: 150 },
    ]);
    expect(h.log).toEqual(['text:a', 'text:b']);
  });

  it('a line break no key brought (dictation) is pasted, not entered; one of a key is the key’s', async () => {
    const h = mount();
    await h.play([
      { t: 'input', d: 'first', inputType: 'insertText' },
      { t: 'input', d: '', inputType: 'insertLineBreak' },
      { t: 'input', d: 'second\nthird', inputType: 'insertText' },
    ]);
    expect(h.log).toEqual(['text:first', 'paste:\n', 'paste:second\nthird']);
    h.log.length = 0;
    // An Enter the input method keeps, and one the host keeps from the program.
    await h.play([{ t: 'keydown', key: 'Enter', keyCode: 229 }, { t: 'wait', ms: 5 }, { t: 'input', d: '', inputType: 'insertLineBreak' }, { t: 'keyup', key: 'Enter', keyCode: 229 }]);
    await h.play([{ t: 'keydown', key: 'Enter', keyCode: 13 }, { t: 'input', d: '', inputType: 'insertLineBreak' }, { t: 'keyup', key: 'Enter', keyCode: 13 }]);
    expect(h.log.filter((l) => l.startsWith('paste'))).toEqual([]);
  });

  it('routes paste and focus', async () => {
    const h = mount();
    const paste = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '첫 줄\n둘째' } });
    h.textarea.dispatchEvent(paste);
    h.textarea.dispatchEvent(new FocusEvent('focus'));
    h.textarea.dispatchEvent(new FocusEvent('blur'));
    expect(h.log).toEqual(['paste:첫 줄\n둘째', 'focus:true', 'focus:false']);
    expect(paste.defaultPrevented).toBe(true);
  });
});

/**
 * macOS Korean in WebKit: no composition events. The input method inserts a letter and rewrites it in place on the
 * next key, as long as it finds the letter in the field. The orders below are recordings of the real input method
 * (xterm.js #6284, WebKit 22626): the input event comes first and its keydown (229) after it.
 */
describe('attachInput — Korean written in place (macOS WebKit)', () => {
  const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
  const platform = (value: string) => Object.defineProperty(globalThis.navigator, 'platform', { value, configurable: true });
  beforeEach(() => platform('MacIntel'));
  afterEach(() => {
    if (desc) Object.defineProperty(globalThis.navigator, 'platform', desc);
    else delete (globalThis.navigator as unknown as Record<string, unknown>).platform;
  });

  /** The field as the input method sees it: what an event says it did is in the value when the event arrives. */
  function ime(h: ReturnType<typeof harness>, order: 'text first' | 'key first' = 'text first') {
    const { textarea } = h;
    const rewrite = order === 'text first' ? 'insertReplacementText' : 'insertText';
    const input = (inputType: string, data: string | null, keep: number) => {
      textarea.value = textarea.value.slice(0, keep) + (data ?? '');
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      textarea.dispatchEvent(new InputEvent('input', { data, inputType }));
    };
    const key = (k: string, keyCode: number, mods: KeyboardEventInit = {}) => {
      const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...mods });
      Object.defineProperty(e, 'keyCode', { value: keyCode });
      textarea.dispatchEvent(e);
      return e;
    };
    /** One key of the input method, and what it writes. */
    const typed = (write: () => void) => {
      if (order === 'key first') key('ㅎ', 71);
      write();
      if (order === 'text first') key('ㅎ', 229);
      return self;
    };
    const self = {
      /** A new letter after what is there. */
      add: (d: string) => typed(() => input('insertText', d, textarea.value.length)),
      /** The last letter becomes `d`. */
      turn: (d: string) => typed(() => input(rewrite, d, textarea.value.length - 1)),
      /** The last letter loses its final consonant to the next syllable: two inputs, one key. */
      move: (left: string, next: string) =>
        typed(() => {
          input(rewrite, left, textarea.value.length - 1);
          input('insertText', next, textarea.value.length);
        }),
      /** The input method lets go of the syllable: it writes it once more, then the key goes on. */
      settle: () => (input(rewrite, textarea.value.slice(-1), textarea.value.length - 1), self),
      /** Backspace the input method hands on: the field deletes a letter, unless the terminal took the key. */
      back() {
        if (key('Backspace', 8).defaultPrevented) return self;
        input('deleteContentBackward', null, Math.max(0, textarea.value.length - 1));
        return self;
      },
      input,
      key,
    };
    return self;
  }

  it('the first syllable is sent once and whole, when a key ends it', () => {
    const h = mount();
    const k = ime(h).add('ㅎ').turn('하').turn('한');
    expect(h.log).toEqual([]);
    expect(h.preedits).toEqual(['ㅎ', '하', '한']);
    expect(h.textarea.value).toBe('한'); // emptied, the input method would start over with a composition
    k.settle().key('Enter', 13);
    expect(h.log).toEqual(['text:한', 'key:keydown:Enter']);
    expect(h.preedits.at(-1)).toBeNull();
    expect(h.textarea.value).toBe('');
  });

  it('a syllable goes out when the next one starts; a final consonant that moves on is not sent twice', () => {
    const h = mount();
    // 안녕하세요
    const k = ime(h).add('ㅇ').turn('아').turn('안').add('ㄴ').turn('녀').turn('녕').add('ㅎ').turn('하').turn('핫').move('하', '세');
    expect(h.log).toEqual(['text:안', 'text:녕', 'text:하']);
    k.turn('셍').move('세', '요').settle().key(' ', 32);
    expect(h.log.slice(3)).toEqual(['text:세', 'text:요', 'key:keydown: ']);
  });

  it('the same syllable twice is two syllables, the same letter on two lines two letters', () => {
    const h = mount();
    const k = ime(h).add('ㅎ').turn('하').turn('핳').move('하', '하').settle();
    k.key('Enter', 13);
    expect(h.log).toEqual(['text:하', 'text:하', 'key:keydown:Enter']);
    k.add('ㅋ').key('Enter', 13);
    k.add('ㅋ').key('Enter', 13);
    expect(h.log.slice(3)).toEqual(['text:ㅋ', 'key:keydown:Enter', 'text:ㅋ', 'key:keydown:Enter']);
  });

  it('Shift inside a syllable does not end it (있)', () => {
    const h = mount();
    const k = ime(h).add('ㅇ').turn('이');
    k.key('Shift', 16);
    k.turn('있').settle().key('Enter', 13);
    expect(h.log).toEqual(['key:keydown:Shift', 'text:있', 'key:keydown:Enter']);
  });

  it('Backspace inside a syllable takes one letter; on its last letter it takes the syllable, not the program\'s text', () => {
    const h = mount();
    const k = ime(h).add('ㄴ').turn('나').add('ㄱ').turn('가').turn('각').turn('가').turn('ㄱ');
    expect(h.log).toEqual(['text:나']);
    k.back();
    expect(h.log).toEqual(['text:나']);
    expect(h.preedits.at(-1)).toBeNull();
    expect(h.textarea.value).toBe('');
    k.back();
    expect(h.log).toEqual(['text:나', 'key:keydown:Backspace']);
  });

  it('Option+Backspace deletes a word of the program: the syllable belongs to it', () => {
    const h = mount();
    ime(h).add('ㅎ').turn('하').key('Backspace', 8, { altKey: true });
    expect(h.log).toEqual(['text:하', 'key:keydown:Backspace']);
  });

  it.each([
    ['c', 67, { ctrlKey: true }],
    ['ㅊ', 229, { ctrlKey: true }],
    ['v', 229, { metaKey: true }],
    ['Dead', 69, { altKey: true }],
    ['Escape', 27, {}],
    ['Escape', 229, {}],
  ])('%s (%i) reaches the program after the syllable, also when WebKit marks the key as the input method\'s', (name, code, mods) => {
    const h = mount();
    ime(h).add('ㅎ').turn('하').key(name, code, mods);
    expect(h.log).toEqual(['text:하', `key:keydown:${name}`]);
  });

  it.each(['insertText', 'insertReplacementText'])('the input method letting go only after the key does not send the syllable again (%s)', (inputType) => {
    const h = mount();
    const k = ime(h).add('ㅎ').turn('하');
    k.key('Enter', 13);
    k.input(inputType, '하', 0);
    expect(h.log).toEqual(['text:하', 'key:keydown:Enter']);
    expect(h.textarea.value).toBe('');
    k.add('ㅎ').turn('하').settle().key('Enter', 13);
    expect(h.log.slice(2)).toEqual(['text:하', 'key:keydown:Enter']);
  });

  it('WebKit\'s other event order: a key before its text, and a rewrite as insertText over the letter', () => {
    const h = mount();
    const k = ime(h, 'key first').add('ㅎ').turn('하').turn('핫').move('하', '세');
    expect(h.log).toEqual(['text:하']);
    // Backspace inside a syllable comes with its own key code, then the rewrite.
    k.turn('셍').key('Backspace', 8);
    k.input('insertText', '세', 1);
    expect(h.preedits.at(-1)).toBe('세');
    k.key('Enter', 13);
    k.input('insertText', '세', 0);
    expect(h.log).toEqual(['text:하', 'text:세', 'key:keydown:Enter']);
  });

  it('a syllable of old Korean is several characters', () => {
    const h = mount();
    const { input, key } = ime(h);
    input('insertText', '\u1112', 0);
    input('insertReplacementText', '\u1112\u119e', 0);
    input('insertReplacementText', '\u1112\u119e\u11ab', 0);
    key('Enter', 13);
    expect(h.log).toEqual(['text:\u1112\u119e\u11ab', 'key:keydown:Enter']);
  });

  it('text of another kind follows the syllable; a hanja takes its place', () => {
    const h = mount();
    ime(h).add('ㅎ').turn('하').input('insertText', '.', 1);
    expect(h.log).toEqual(['text:하.']);
    expect(h.textarea.value).toBe('');
    ime(h).add('ㅎ').turn('하').turn('한').input('insertReplacementText', '漢', 0);
    expect(h.log.slice(1)).toEqual(['text:漢']);
    expect(h.preedits.at(-1)).toBeNull();
  });

  it('the list of hanja: neither the key that opens it nor the Escape that closes it is the program\'s', () => {
    const h = mount();
    const k = ime(h).add('ㅎ').turn('하');
    k.key('Enter', 229, { altKey: true });
    k.key('ArrowDown', 229);
    k.key('Escape', 229);
    expect(h.log).toEqual([]);
    expect(h.textarea.value).toBe('하');
    k.key('Escape', 229);
    expect(h.log).toEqual(['text:하', 'key:keydown:Escape']);
  });

  it('hanja in place of more than the syllable being written: nothing of it is lost', () => {
    const h = mount();
    ime(h).add('ㄷ').turn('대').add('ㅎ').turn('하').turn('한').input('insertReplacementText', '大韓', 0);
    expect(h.log).toEqual(['text:대', 'text:大韓']);
  });

  it('dictation (many letters at once) is sent at once; a word of one syllable may follow itself', async () => {
    const h = mount();
    const k = ime(h);
    k.input('insertText', '안녕하세요', 0);
    expect(h.log).toEqual(['text:안녕하세요']);
    expect(h.textarea.value).toBe('');
    k.input('insertText', '네', 0);
    k.key('Enter', 13);
    await h.play([{ t: 'wait', ms: 320 }]);
    k.input('insertText', '네', 0);
    k.key('Enter', 13);
    expect(h.log.slice(1)).toEqual(['text:네', 'key:keydown:Enter', 'text:네', 'key:keydown:Enter']);
  });

  it('a compositionstart of the focus alone is no composition', async () => {
    const h = mount();
    await h.play([{ t: 'start' }]);
    ime(h).add('ㅎ').turn('하').turn('한').settle().key('Enter', 13);
    expect(h.log).toEqual(['text:한', 'key:keydown:Enter']);
  });

  it('a sink that settles the input when text arrives keeps the order', () => {
    const textarea = document.body.appendChild(document.createElement('textarea'));
    const log: string[] = [];
    const handle = attachInput(textarea, { key: () => true, text: (d) => (log.push(d), handle.settle()), paste: () => {} });
    const write = (value: string) => {
      textarea.value = value;
      textarea.dispatchEvent(new InputEvent('input', { data: value.slice(-1), inputType: 'insertText' }));
    };
    write('하');
    write('하ㄴ');
    handle.settle();
    expect(log).toEqual(['하', 'ㄴ']);
    handle.dispose();
    textarea.remove();
  });

  it('a syllable is sent before focus leaves, before a paste, and when the host settles the input', () => {
    const h = mount();
    ime(h).add('ㅎ').turn('하');
    h.textarea.dispatchEvent(new Event('blur'));
    expect(h.log).toEqual(['text:하', 'focus:false']);
    ime(h).add('ㄱ').turn('가');
    const paste = new Event('paste', { cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'x' } });
    h.textarea.dispatchEvent(paste);
    expect(h.log.slice(2)).toEqual(['text:가', 'paste:x']);
    ime(h).add('ㄴ').turn('나');
    h.handle.settle();
    h.handle.settle();
    expect(h.log.slice(4)).toEqual(['text:나']);
    expect(h.textarea.value).toBe('');
  });

  it('a composition after a letter: the letter is sent, unless the composition takes it in', async () => {
    const h = mount();
    ime(h).add('ㅎ');
    await h.play([{ t: 'start' }, { t: 'update', d: 'の' }, { t: 'end', d: 'の' }, { t: 'wait', ms: 1 }]);
    expect(h.log).toEqual(['text:ㅎ', 'text:の']);
    expect(h.textarea.value).toBe('');
    ime(h).add('ㅎ');
    h.textarea.setSelectionRange(0, 1);
    await h.play([{ t: 'start' }, { t: 'update', d: '하' }]);
    h.textarea.value = '하';
    await h.play([{ t: 'end', d: '하' }, { t: 'wait', ms: 1 }]);
    // The next letter sends the syllable the composition left; the field keeps both.
    ime(h).add('ㄱ');
    expect(h.log.slice(2)).toEqual(['text:하']);
    expect(h.textarea.value).toBe('하ㄱ');
    ime(h).turn('그').key('Enter', 13);
    expect(h.log.slice(3)).toEqual(['text:그', 'key:keydown:Enter']);
  });

  /** The input method writes in compositions: what they say is in the field when they end. */
  async function compose(h: ReturnType<typeof harness>, ...steps: string[]) {
    const { textarea } = h;
    const before = textarea.value.slice(0, textarea.selectionStart);
    await h.play([{ t: 'start' }]);
    for (const d of steps) {
      textarea.value = before + d;
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      await h.play([{ t: 'update', d }]);
    }
    await h.play([{ t: 'end', d: steps.at(-1)! }, { t: 'wait', ms: 1 }]);
  }

  it('a syllable stays after its composition: hanja is asked for it, and takes its place', async () => {
    const h = mount();
    await compose(h, 'ㅎ', '하', '한');
    expect(h.log).toEqual([]);
    expect(h.preedits.at(-1)).toBe('한');
    expect(h.textarea.value).toBe('한');
    h.textarea.setSelectionRange(0, 1);
    await compose(h, '韓');
    expect(h.log).toEqual(['text:韓']);
    expect(h.preedits.at(-1)).toBeNull();
    expect(h.textarea.value).toBe('');
  });

  it('a syllable of a composition goes out with the next one, or before the key that follows it', async () => {
    const h = mount();
    await compose(h, 'ㅎ', '한');
    await compose(h, 'ㄱ', '글');
    expect(h.log).toEqual(['text:한']);
    ime(h).key('Enter', 13);
    expect(h.log.slice(1)).toEqual(['text:글', 'key:keydown:Enter']);
    expect(h.textarea.value).toBe('');
    await compose(h, 'ㄱ', '글');
    ime(h).back();
    expect(h.log).toHaveLength(3);
    expect(h.preedits.at(-1)).toBeNull();
    // It took in more than the syllable being written: what stood before is gone from the field.
    ime(h).add('ㄷ').turn('대').add('ㅎ').turn('한');
    h.textarea.setSelectionRange(0, 2);
    await compose(h, '한');
    ime(h).add('ㄱ').key('Enter', 13);
    expect(h.log.slice(3)).toEqual(['text:대', 'text:한', 'text:ㄱ', 'key:keydown:Enter']);
  });

  it('WebKit\'s other event order: the list of hanja opens, and the Escape that closes it is not the program\'s', async () => {
    const h = mount();
    await h.play([{ t: 'start' }, { t: 'update', d: '한' }]);
    h.textarea.value = '한';
    const k = ime(h);
    k.key('Enter', 229, { altKey: true, isComposing: true });
    await h.play([{ t: 'end', d: '한' }, { t: 'wait', ms: 1 }]);
    k.key('Escape', 229);
    expect(h.log).toEqual([]);
    expect(h.textarea.value).toBe('한');
    // Chosen by its number, without a key that says so; the Escape after the next syllable is the program's.
    k.key('Enter', 229, { altKey: true });
    h.textarea.setSelectionRange(0, 1);
    await compose(h, '韓');
    await compose(h, 'ㄱ', '글');
    k.key('Escape', 229);
    expect(h.log.splice(0)).toEqual(['text:韓', 'text:글', 'key:keydown:Escape']);
    // An arrow left the caret before the syllable: there the field has nothing to delete.
    await compose(h, '한');
    h.textarea.setSelectionRange(0, 0);
    k.key('Backspace', 8);
    expect(h.log).toEqual(['text:한', 'key:keydown:Backspace']);
  });

  it('a composition ended by the host or by the focus leaving is sent at once', async () => {
    const h = mount();
    await h.play([{ t: 'start' }, { t: 'update', d: '글' }]);
    h.textarea.value = '글';
    h.handle.settle();
    await h.play([{ t: 'end', d: '글' }, { t: 'wait', ms: 1 }]);
    expect(h.log.splice(0)).toEqual(['text:글']);
    // The host settled, and the person writes on: it is held as before.
    await h.play([{ t: 'start' }, { t: 'update', d: '하' }]);
    h.handle.settle();
    await h.play([{ t: 'keydown', key: 'ㄴ', keyCode: 229 }, { t: 'update', d: '한' }]);
    h.textarea.value = '한';
    await h.play([{ t: 'end', d: '한' }, { t: 'wait', ms: 1 }]);
    expect(h.log).toEqual([]);
    h.handle.settle();
    expect(h.log.splice(0)).toEqual(['text:한']);
    await h.play([{ t: 'start' }, { t: 'update', d: '한' }]);
    h.textarea.value = '한';
    h.textarea.dispatchEvent(new Event('blur'));
    await h.play([{ t: 'end', d: '한' }, { t: 'wait', ms: 1 }]);
    expect(h.log).toEqual(['focus:false', 'text:한']);
    h.textarea.dispatchEvent(new Event('focus'));
    await compose(h, '글');
    expect(h.log.slice(2)).toEqual(['focus:true']);
  });

  it('elsewhere a syllable comes finished and is sent at once', async () => {
    platform('Linux x86_64');
    const h = mount();
    ime(h).input('insertText', '한', 0);
    expect(h.log).toEqual(['text:한']);
    expect(h.textarea.value).toBe('');
    await compose(h, '한');
    expect(h.log.slice(1)).toEqual(['text:한']);
    expect(h.textarea.value).toBe('');
  });
});

describe('echoCells — how far a commit\'s echo moves the cursor', () => {
  it('Hangul syllables, compatibility jamo, kana and ideographs are two cells; ASCII one', () => {
    expect(echoCells('한')).toBe(2);
    expect(echoCells('한글')).toBe(4);
    expect(echoCells('ㄱ')).toBe(2);
    expect(echoCells('か')).toBe(2);
    expect(echoCells('漢')).toBe(2);
    expect(echoCells('Ａ')).toBe(2);
    expect(echoCells('a')).toBe(1);
    expect(echoCells('한a')).toBe(3);
  });
  it('unsure widths are not predicted: combining jamo and marks, emoji, controls, empty', () => {
    expect(echoCells('\u1161')).toBeNull(); // medial jamo (width 0)
    expect(echoCells('e\u0301')).toBeNull();
    expect(echoCells('😀')).toBeNull();
    expect(echoCells('\r')).toBeNull();
    expect(echoCells('')).toBeNull();
  });
});

describe('open() — wasm terminal receives IME commits', () => {
  it('a Korean composition reaches onData as UTF-8 once', async () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = await open(parent, { renderer: 'dom', fit: false, autoFocus: false });
    const out: number[] = [];
    handle.terminal.onData((b) => out.push(...b));
    const textarea = parent.querySelector('textarea')!;
    textarea.dispatchEvent(composition('compositionstart', ''));
    textarea.dispatchEvent(composition('compositionupdate', '한'));
    textarea.dispatchEvent(composition('compositionend', '한'));
    expect(new TextDecoder().decode(new Uint8Array(out))).toBe('한');
    handle.dispose();
    parent.remove();
  });
  it('a press of the mouse comes after the Korean syllable being written (macOS)', async () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const desc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'platform');
    Object.defineProperty(globalThis.navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      const handle = await open(parent, { renderer: 'dom', fit: false, autoFocus: false });
      const out: number[] = [];
      handle.terminal.onData((b) => out.push(...b));
      const textarea = parent.querySelector('textarea')!;
      textarea.value = '한';
      textarea.dispatchEvent(new InputEvent('input', { data: '한', inputType: 'insertReplacementText' }));
      expect(out).toEqual([]);
      textarea.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      expect(new TextDecoder().decode(new Uint8Array(out))).toBe('한');
      handle.dispose();
    } finally {
      if (desc) Object.defineProperty(globalThis.navigator, 'platform', desc);
      else delete (globalThis.navigator as unknown as Record<string, unknown>).platform;
      parent.remove();
    }
  });
  it('an IME commit moves the textarea to where the echo will put the cursor, before the echo', async () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = await open(parent, { renderer: 'dom', fit: false, autoFocus: false });
    const textarea = parent.querySelector('textarea')!;
    const cw = handle.renderer.cellWidth;
    const px = (v: string) => parseFloat(v);
    handle.terminal.write('IME-READY');
    handle.renderer.render();
    expect(px(textarea.style.left)).toBeCloseTo(9 * cw, 3);
    // WebKitGTK with in-page preedit off: the commit only.
    textarea.dispatchEvent(composition('compositionend', '한'));
    expect(px(textarea.style.left)).toBeCloseTo(11 * cw, 3);
    // The echo lands there.
    handle.terminal.write('한');
    handle.renderer.render();
    expect(px(textarea.style.left)).toBeCloseTo(11 * cw, 3);
    handle.dispose();
    parent.remove();
  });
  it('the textarea follows the cursor as output moves it (before any composition)', async () => {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const handle = await open(parent, { renderer: 'dom', fit: false, autoFocus: false });
    const textarea = parent.querySelector('textarea')!;
    const cw = handle.renderer.cellWidth;
    handle.terminal.write('IME-READY');
    handle.renderer.render();
    // DOM cells are measured in fractional px.
    const px = (v: string) => parseFloat(v);
    expect(px(textarea.style.left)).toBeCloseTo(9 * cw, 3);
    handle.terminal.write('\r\n한');
    handle.renderer.render();
    expect(px(textarea.style.left)).toBeCloseTo(2 * cw, 3);
    expect(px(textarea.style.top)).toBeCloseTo(handle.renderer.cellHeight, 3);
    handle.dispose();
    parent.remove();
  });
});
