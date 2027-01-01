import { describe, expect, it } from 'vitest';
import { highlight, languageForPath, type TokenKind } from '../src/lib/highlight.ts';

const kinds = (source: string, path = 'a.ts') =>
  highlight(source.split('\n'), languageForPath(path)).map((line) => line.tokens.map((t) => [t.kind, t.text] as [TokenKind, string]));
const find = (source: string, text: string, path?: string) => kinds(source, path).flat().find(([, t]) => t.includes(text))?.[0];

describe('highlight', () => {
  it('never loses or reorders a character', () => {
    const samples: Array<[string, string]> = [
      ['a.tsx', 'const a = <Foo bar="x">it\'s</Foo>; // hi\n/* one\n two */ const r = /["`\\/]/g;\n`tpl ${a}\nmore` + 0xff'],
      ['a.html', '<!-- a\nb --><div class="x"\n  id=\'y\'>don\'t</div>'],
      ['a.md', '# Title\n- **bold** `code` [x](y)\n```js\nconst a = 1\n```\nend'],
      ['a.py', 'def f(x):\n  """doc\n  string"""\n  return "it\'s" # no'],
      ['a.yml', 'name: "x" # c\non:\n  push: true'],
      ['a.css', '.a { color: #fff; margin: 0 4px; } /* x */\n@media print { }'],
      ['a.json', '{"a": [1, true, "b"]}'],
      ['a.rs', "fn f<'a>(x: &'a str) -> u8 { 1 }"],
      ['a.txt', 'anything "goes'],
    ];
    for (const [path, source] of samples) {
      expect(kinds(source, path).map((line) => line.map(([, t]) => t).join('')).join('\n')).toBe(source);
    }
  });

  it('carries block comments and template strings across lines', () => {
    expect(find('/* a\nconst b\n*/ const c', 'const b')).toBe('comment');
    expect(find('/* a\nconst b\n*/ const c', 'const')).toBe('comment');
    expect(kinds('/* a\n*/ const c')[1]).toContainEqual(['keyword', 'const']);
    expect(find('x = `a\nreturn\n`', 'return')).toBe('string');
  });

  it('does not let a quote or backtick inside a regex colour the rest of the file', () => {
    expect(kinds('const r = /[`"]/;\nreturn 1')[1]![0]).toEqual(['keyword', 'return']);
    expect(kinds('const x = a / b; const y = "s" / 2')[0]).toContainEqual(['string', '"s"']);
  });

  it('names what it sees', () => {
    expect(find('checkRateLimit(1)', 'checkRateLimit')).toBe('function');
    expect(find('new Map()', 'new')).toBe('keyword');
    expect(find('{"name": "x"}', '"name"', 'package.json')).toBe('property');
    expect(find('# Title', 'Title', 'README.md')).toBe('heading');
    expect(languageForPath('src/.env.local')).toBe('ini');
    expect(languageForPath('LICENSE')).toBe('text');
  });

  it('reuses untouched lines and gives the same answer as a fresh pass', () => {
    const before = Array.from({ length: 500 }, (_, i) => `const v${i} = ${i};`);
    const first = highlight(before, 'typescript');
    const after = [...before.slice(0, 250), '/* open', ...before.slice(250, 300), '*/', ...before.slice(300)];
    const incremental = highlight(after, 'typescript', first);
    expect(incremental).toEqual(highlight(after, 'typescript'));
    expect(incremental[10]).toBe(first[10]);
    expect(incremental[501]).toBe(first[499]);
  });
});
