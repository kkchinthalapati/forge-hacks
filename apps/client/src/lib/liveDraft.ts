interface Splice {
  start: number;
  end: number;
  text: string;
}

/** The single replaced region that turns `from` into `to`. */
function diffSplice(from: string, to: string): Splice {
  const max = Math.min(from.length, to.length);
  let start = 0;
  while (start < max && from[start] === to[start]) start += 1;
  let tail = 0;
  while (tail < max - start && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail += 1;
  return { start, end: from.length - tail, text: to.slice(start, to.length - tail) };
}

/**
 * Replays an unsaved draft on top of newer shared text. Returns null when both sides changed the
 * same place, so the caller can hand the decision to a person instead of guessing.
 */
export function rebaseDraft(base: string, remote: string, draft: string): string | null {
  if (draft === base || draft === remote) return remote;
  if (remote === base) return draft;
  const theirs = diffSplice(base, remote);
  const mine = diffSplice(base, draft);
  if (theirs.end < mine.start) {
    const shift = theirs.text.length - (theirs.end - theirs.start);
    return remote.slice(0, mine.start + shift) + mine.text + remote.slice(mine.end + shift);
  }
  if (mine.end < theirs.start) {
    return remote.slice(0, mine.start) + mine.text + remote.slice(mine.end);
  }
  return null;
}

/** Where a caret at `caret` in `before` belongs once the text becomes `after`. */
export function moveCaret(before: string, after: string, caret: number): number {
  if (before === after) return caret;
  const change = diffSplice(before, after);
  if (caret <= change.start) return caret;
  if (caret >= change.end) return caret + change.text.length - (change.end - change.start);
  return change.start + change.text.length;
}

export function caretPosition(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const lineStart = before.lastIndexOf('\n') + 1;
  return { line: before.split('\n').length, column: offset - lineStart + 1 };
}
