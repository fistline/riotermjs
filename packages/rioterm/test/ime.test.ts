// @vitest-environment happy-dom
//
// IME composition contract of attachInput, replayed as the event orders
// real browsers produce (Chromium, WebKitGTK + IBus, WKWebView, Sogou on
// WebView2). Every committed syllable must reach the sink exactly once
// and no raw jamo may leak.

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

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
