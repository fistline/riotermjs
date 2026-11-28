// Recording stand-in for CanvasRenderingContext2D: happy-dom has no 2D
// context, and the renderer contract under test is which draw calls a
// frame issues, not pixels.

export interface DrawCall {
  op: 'fillRect' | 'fillText';
  args: unknown[];
  fillStyle: string;
}

export class RecordingContext {
  calls: DrawCall[] = [];
  fillStyle = '#000000';
  font = '';
  globalAlpha = 1;
  textBaseline = 'alphabetic';
  measureText(_text: string) {
    return { width: 8.4, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 };
  }
  fillRect(...args: unknown[]) {
    this.calls.push({ op: 'fillRect', args, fillStyle: this.fillStyle });
  }
  fillText(...args: unknown[]) {
    this.calls.push({ op: 'fillText', args, fillStyle: this.fillStyle });
  }
  setTransform() {}
  save() {}
  restore() {}
  beginPath() {}
  rect() {}
  clip() {}
  take(): DrawCall[] {
    const out = this.calls;
    this.calls = [];
    return out;
  }
}

/** Route every canvas.getContext('2d') to one recording context. */
export function installRecordingContext(): RecordingContext {
  const ctx = new RecordingContext();
  HTMLCanvasElement.prototype.getContext = (() => ctx) as unknown as HTMLCanvasElement['getContext'];
  return ctx;
}
