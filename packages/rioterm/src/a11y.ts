// Accessibility mirror: a canvas has no text for a screen reader, so the
// visible rows are kept as plain text in an off-screen element. It is a
// polite live region, written at most once per `throttleMs`, and only the
// rows whose text changed are touched (a screen reader announces those).

export interface A11yMirrorOptions {
  /** Minimum ms between DOM writes. Default 250. */
  throttleMs?: number;
  /** Accessible name of the region. */
  label?: string;
}

export interface A11ySource {
  readonly options: { rows: number };
  textRow(line: number): string;
}

export class A11yMirror {
  readonly element: HTMLElement;
  private rowEls: HTMLElement[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastWrite = -Infinity;
  private paused = false;
  /** DOM writes so far (row text changes), for tests and budgets. */
  writes = 0;

  constructor(
    private source: A11ySource,
    private opts: A11yMirrorOptions = {},
  ) {
    const el = document.createElement('div');
    el.setAttribute('role', 'log');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-relevant', 'additions text');
    el.setAttribute('aria-label', opts.label ?? 'Terminal output');
    // Visually hidden, still in the accessibility tree.
    Object.assign(el.style, {
      position: 'absolute', width: '1px', height: '1px', overflow: 'hidden',
      clipPath: 'inset(50%)', whiteSpace: 'pre', left: '0', top: '0',
    } satisfies Partial<CSSStyleDeclaration>);
    this.element = el;
    this.flush();
  }

  /** The screen changed; write the mirror now or at the end of the throttle window. */
  update(): void {
    if (this.paused || this.timer) return;
    const wait = (this.opts.throttleMs ?? 250) - (performance.now() - this.lastWrite);
    if (wait <= 0) this.flush();
    else this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  resume(): void {
    this.paused = false;
    this.update();
  }

  private flush(): void {
    this.lastWrite = performance.now();
    const rows = this.source.options.rows;
    while (this.rowEls.length < rows) {
      const r = document.createElement('div');
      this.element.appendChild(r);
      this.rowEls.push(r);
    }
    while (this.rowEls.length > rows) this.rowEls.pop()!.remove();
    for (let i = 0; i < rows; i++) {
      const text = this.source.textRow(i);
      if (this.rowEls[i].textContent !== text) {
        this.rowEls[i].textContent = text;
        this.writes++;
      }
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.element.remove();
  }
}
