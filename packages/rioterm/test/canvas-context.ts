// Recording stand-in for CanvasRenderingContext2D: happy-dom has no 2D
// context, and the renderer contract under test is which draw calls a
// frame issues, not pixels. Every canvas gets its own context; all of them
// append to one log, each call tagged with the canvas it drew on (the
// glyph atlas draws on its own pages, the renderer on its canvas).

export interface DrawCall {
  op: 'fillRect' | 'fillText' | 'drawImage' | 'clearRect' | 'strokeRect';
  args: unknown[];
  fillStyle: string;
  globalAlpha: number;
  letterSpacing: string;
  font: string;
  canvas: HTMLCanvasElement | null;
}

export class RecordingContext {
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  font = '';
  globalAlpha = 1;
  textBaseline = 'alphabetic';
  imageSmoothingEnabled = true;
  letterSpacing = '0px';
  /** The attributes getContext() was first called with (alpha, …). */
  attributes: CanvasRenderingContext2DSettings | undefined;
  /** Width measureText reports for any text at a font size (tests may override per text). */
  textWidth: (text: string, fontPx: number) => number = () => 8.4;
  /** Ink above and below the baseline. */
  textInk: (text: string, fontPx: number) => [number, number] = () => [10, 2];

  constructor(
    readonly log: DrawCall[],
    readonly canvas: HTMLCanvasElement | null = null,
  ) {}

  private rec(op: DrawCall['op'], args: unknown[]) {
    this.log.push({ op, args, fillStyle: this.fillStyle, globalAlpha: this.globalAlpha, letterSpacing: this.letterSpacing, font: this.font, canvas: this.canvas });
  }
  measureText(text: string) {
    // Like browsers, the advance includes letterSpacing per character.
    const spacing = parseFloat(this.letterSpacing) || 0;
    const px = parseFloat(/([\d.]+)px/.exec(this.font)?.[1] ?? '0');
    const [actualBoundingBoxAscent, actualBoundingBoxDescent] = this.textInk(text, px);
    return { width: this.textWidth(text, px) + [...text].length * spacing, actualBoundingBoxAscent, actualBoundingBoxDescent };
  }
  fillRect(...args: unknown[]) {
    this.rec('fillRect', args);
  }
  fillText(...args: unknown[]) {
    this.rec('fillText', args);
  }
  drawImage(...args: unknown[]) {
    this.rec('drawImage', args);
  }
  clearRect(...args: unknown[]) {
    this.rec('clearRect', args);
  }
  strokeRect(...args: unknown[]) {
    this.log.push({ op: 'strokeRect', args, fillStyle: this.strokeStyle, globalAlpha: this.globalAlpha, letterSpacing: this.letterSpacing, font: this.font, canvas: this.canvas });
  }
  /** Last setTransform(a, b, c, d, e, f) of this context. */
  transform: number[] = [1, 0, 0, 1, 0, 0];
  setTransform(...m: number[]) {
    this.transform = m;
  }
  scale() {}
  save() {}
  restore() {}
  /** Rectangles of the open path; fill() logs each as a fillRect. */
  private path: unknown[][] = [];
  beginPath() {
    this.path = [];
  }
  closePath() {}
  moveTo() {}
  lineTo() {}
  bezierCurveTo() {}
  stroke() {}
  fill() {
    for (const r of this.path) this.rec('fillRect', r);
  }
  rect(...args: unknown[]) {
    this.path.push(args);
  }
  clip() {}
  /** Calls since the last take(), across every canvas. */
  take(): DrawCall[] {
    return this.log.splice(0);
  }
}

/**
 * Give every canvas.getContext('2d') a recording context. The returned
 * context's take() drains the shared log (calls from all canvases).
 */
export function installRecordingContext(): RecordingContext {
  const log: DrawCall[] = [];
  const shared = new RecordingContext(log);
  const contexts = new WeakMap<HTMLCanvasElement, RecordingContext>();
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, _type: string, attributes?: CanvasRenderingContext2DSettings) {
    let ctx = contexts.get(this);
    if (!ctx) {
      ctx = new RecordingContext(log, this);
      ctx.attributes = attributes;
      ctx.textWidth = (t, px) => shared.textWidth(t, px);
      ctx.textInk = (t, px) => shared.textInk(t, px);
      contexts.set(this, ctx);
    }
    return ctx;
  } as unknown as HTMLCanvasElement['getContext'];
  return shared;
}
