import { describe, expect, it } from 'vitest';
import { caretPosition, moveCaret, rebaseDraft } from '../src/lib/liveDraft.ts';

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
