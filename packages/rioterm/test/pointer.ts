// What a browser's mouse event carries that a synthetic one has to be given.

const BIT = [1, 4, 2];

/**
 * The buttons held at each event, and where in its cell the pointer is: a press in the left half, everything after it
 * (and a Shift press, which moves the end of a selection) in the right half, so that the cells named are the ones a
 * drag to the right selects.
 */
export function pointerInit(cellWidth: () => number) {
  let held = 0;
  return (type: string, col: number, init: MouseEventInit): MouseEventInit => {
    const bit = BIT[init.button ?? 0] ?? 0;
    if (type === 'mousedown') held |= bit;
    if (type === 'mouseup') held &= ~bit;
    const right = type === 'mousemove' || type === 'mouseup' || !!init.shiftKey;
    return { buttons: held, clientX: right ? (col + 1) * cellWidth() - 1 : col * cellWidth() + 1 };
  };
}
