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

/** The offset of a 1-based line and column, kept inside the text. */
export function offsetAt(text: string, line: number, column: number): number {
  let start = 0;
  for (let n = 1; n < line; n += 1) {
    const next = text.indexOf('\n', start);
    if (next < 0) return text.length;
    start = next + 1;
  }
  const end = text.indexOf('\n', start);
  return Math.min(start + column - 1, end < 0 ? text.length : end);
}

/** How many cells `text` fills once tabs are expanded. */
export function visualWidth(text: string, tabSize = 4): number {
  let width = 0;
  for (const ch of text) width += ch === '\t' ? tabSize - (width % tabSize) : 1;
  return width;
}

export interface TextEdit {
  start: number;
  end: number;
  text: string;
  /** Selection after the edit. */
  select: [number, number];
}

const INDENT = '  ';

/** Start of the first selected line, and end of the last one. */
function selectedLines(text: string, from: number, to: number): [number, number] {
  const start = text.lastIndexOf('\n', from - 1) + 1;
  // A selection that stops at the start of a line does not include that line.
  const last = to > from && text[to - 1] === '\n' ? to - 1 : to;
  const end = text.indexOf('\n', last);
  return [start, end < 0 ? text.length : end];
}

function replaceLines(text: string, from: number, to: number, change: (line: string) => string): TextEdit {
  const [start, end] = selectedLines(text, from, to);
  const before = text.slice(start, end);
  const after = before.split('\n').map(change).join('\n');
  if (from !== to) return { start, end, text: after, select: [start, start + after.length] };
  const caret = Math.max(start, from + after.length - before.length);
  return { start, end, text: after, select: [caret, caret] };
}

export function indentEdit(text: string, from: number, to: number, outdent: boolean): TextEdit {
  if (outdent) return replaceLines(text, from, to, (line) => line.replace(/^(\t| {1,2})/, ''));
  if (from === to) return { start: from, end: to, text: INDENT, select: [from + INDENT.length, from + INDENT.length] };
  return replaceLines(text, from, to, (line) => (line ? INDENT + line : line));
}

/** Enter keeps the current indent and goes one level deeper after an opening bracket. */
export function newlineEdit(text: string, from: number, to: number): TextEdit {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, from))![0];
  const opens = /[{([]\s*$/.test(text.slice(lineStart, from));
  const closes = opens && /^[ \t]*[})\]]/.test(text.slice(to));
  const inner = `\n${indent}${opens ? INDENT : ''}`;
  const caret = from + inner.length;
  return { start: from, end: to, text: closes ? `${inner}\n${indent}` : inner, select: [caret, caret] };
}

export function toggleCommentEdit(text: string, from: number, to: number, marker: string): TextEdit {
  const [start, end] = selectedLines(text, from, to);
  const lines = text.slice(start, end).split('\n').filter((line) => line.trim());
  const commented = lines.length > 0 && lines.every((line) => line.trimStart().startsWith(marker));
  const depth = Math.min(...lines.map((line) => line.length - line.trimStart().length));
  return replaceLines(text, from, to, (line) => {
    if (!line.trim()) return line;
    if (!commented) return `${line.slice(0, depth)}${marker} ${line.slice(depth)}`;
    const at = line.indexOf(marker);
    const after = line.slice(at + marker.length);
    return line.slice(0, at) + (after.startsWith(' ') ? after.slice(1) : after);
  });
}
