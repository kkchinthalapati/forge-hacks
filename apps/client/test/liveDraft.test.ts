import { describe, expect, it } from 'vitest';
import { caretPosition, indentEdit, moveCaret, newlineEdit, offsetAt, rebaseDraft, toggleCommentEdit, visualWidth, type TextEdit } from '../src/lib/liveDraft.ts';

describe('live draft rebasing', () => {
  const base = 'one\ntwo\nthree\nfour';

  it('keeps both edits when they touch different places', () => {
    expect(rebaseDraft(base, 'ONE!\ntwo\nthree\nfour', 'one\ntwo\nthree\nfour more')).toBe('ONE!\ntwo\nthree\nfour more');
    expect(rebaseDraft(base, 'one\ntwo\nthree\nfour more', 'ONE!\ntwo\nthree\nfour')).toBe('ONE!\ntwo\nthree\nfour more');
  });

  it('refuses to guess when both sides changed the same place', () => {
    expect(rebaseDraft(base, 'one\nTWO\nthree\nfour', 'one\n2\nthree\nfour')).toBeNull();
    expect(rebaseDraft('ab', 'aXb', 'aYb')).toBeNull();
  });

  it('adopts the shared text when there is no local change', () => {
    expect(rebaseDraft(base, 'new', base)).toBe('new');
    expect(rebaseDraft(base, 'same', 'same')).toBe('same');
    expect(rebaseDraft(base, base, 'mine')).toBe('mine');
  });

  it('keeps the caret beside the same text', () => {
    expect(moveCaret('hello', 'oh hello', 5)).toBe(8);
    expect(moveCaret('hello', 'hello there', 2)).toBe(2);
    expect(caretPosition('a\nbcd', 4)).toEqual({ line: 2, column: 3 });
  });
});

describe('editing keys', () => {
  const run = (text: string, edit: TextEdit) => {
    const next = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    return `${next.slice(0, edit.select[0])}[${next.slice(...edit.select)}]${next.slice(edit.select[1])}`;
  };

  it('indents and outdents a caret or every selected line', () => {
    expect(run('ab', indentEdit('ab', 1, 1, false))).toBe('a  []b');
    expect(run('a\nb\nc', indentEdit('a\nb\nc', 0, 4, false))).toBe('[  a\n  b]\nc');
    expect(run('  a\n\tb', indentEdit('  a\n\tb', 0, 6, true))).toBe('[a\nb]');
    expect(run('  a', indentEdit('  a', 1, 1, true))).toBe('[]a');
  });

  it('keeps the indent on Enter and opens a block between brackets', () => {
    expect(run('  a', newlineEdit('  a', 3, 3))).toBe('  a\n  []');
    expect(run('f({})', newlineEdit('f({})', 3, 3))).toBe('f({\n  []\n})');
  });

  it('toggles comments at the shallowest indent and back again', () => {
    const source = '  a\n\n    b';
    const on = toggleCommentEdit(source, 0, source.length, '//');
    expect(on.text).toBe('  // a\n\n  //   b');
    expect(toggleCommentEdit(on.text, 0, on.text.length, '//').text).toBe(source);
  });

  it('maps lines and columns to offsets and stays inside the text', () => {
    expect(offsetAt('ab\ncd', 2, 2)).toBe(4);
    expect(offsetAt('ab\ncd', 1, 99)).toBe(2);
    expect(offsetAt('ab\ncd', 9, 1)).toBe(5);
    expect(visualWidth('a\tb')).toBe(5);
  });
});
