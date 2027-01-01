/**
 * A small line-based highlighter. Each line carries the state it starts in, so block comments and
 * template strings colour correctly across lines, and an edit only re-reads the lines it affects.
 */
export type TokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'function' | 'type' | 'property' | 'tag' | 'heading';

export interface Token {
  kind: TokenKind;
  text: string;
}

type LineState = '' | 'block' | 'template' | '"""' | "'''" | 'markup-comment' | 'markup-tag' | 'fence';

export interface HighlightedLine {
  text: string;
  start: LineState;
  end: LineState;
  tokens: Token[];
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  json: 'json', jsonc: 'json', webmanifest: 'json',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', xml: 'xml', svg: 'xml', vue: 'html',
  md: 'markdown', mdx: 'markdown', markdown: 'markdown',
  py: 'python', rb: 'ruby', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', env: 'ini',
  go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  php: 'php', sql: 'sql', graphql: 'graphql', gql: 'graphql',
};

const LANGUAGE_LABEL: Record<string, string> = {
  javascript: 'JavaScript', jsx: 'JavaScript JSX', typescript: 'TypeScript', tsx: 'TypeScript JSX', json: 'JSON', css: 'CSS',
  html: 'HTML', xml: 'XML', markdown: 'Markdown', python: 'Python', ruby: 'Ruby', bash: 'Shell', powershell: 'PowerShell',
  yaml: 'YAML', toml: 'TOML', ini: 'INI', go: 'Go', rust: 'Rust', java: 'Java', kotlin: 'Kotlin', swift: 'Swift', c: 'C',
  cpp: 'C++', csharp: 'C#', php: 'PHP', sql: 'SQL', graphql: 'GraphQL', dockerfile: 'Dockerfile', text: 'Plain text',
};

export function languageForPath(filePath: string): string {
  const name = filePath.split('/').pop()!.toLowerCase();
  if (name === 'dockerfile' || name === 'makefile') return name === 'dockerfile' ? 'dockerfile' : 'bash';
  if (name.startsWith('.env') || name === '.gitignore' || name === '.npmrc') return 'ini';
  return LANGUAGE_BY_EXTENSION[name.split('.').pop()!] ?? 'text';
}

export function languageLabel(language: string): string {
  return LANGUAGE_LABEL[language] ?? language;
}

const words = (list: string) => new Set(list.split(' '));
const COMMON = 'break case class const continue default do else enum false for if new null return static switch this true while';
const JS = words(`${COMMON} abstract any as async await boolean catch debugger declare delete export extends finally from function get implements import in infer instanceof interface is keyof let namespace never number object of override package private protected public readonly satisfies set string super symbol throw try type typeof undefined unique unknown var void with yield`);
const KEYWORDS: Record<string, Set<string>> = {
  python: words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield'),
  ruby: words('begin class def do else elsif end ensure false for if in module next nil not or require rescue return self super then true unless until when while yield'),
  bash: words('case do done echo elif else esac exit export fi for function if in local return set then while'),
  powershell: words('begin catch else elseif end finally for foreach function if in param process return switch throw try while'),
  go: words('break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var'),
  rust: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'),
  sql: words('and as asc begin by case commit create cross default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not null on or order outer primary references right rollback select set table then trigger union unique update values view when where with'),
  graphql: words('enum extend fragment implements input interface mutation on query scalar schema subscription type union true false null'),
  dockerfile: words('add arg cmd copy entrypoint env expose from healthcheck label run shell user volume workdir as'),
  yaml: words('true false null yes no on off'),
  toml: words('true false'),
  ini: words('true false'),
  json: words('true false null'),
};
const OTHER = words(`${COMMON} abstract bool boolean byte catch char const constexpr data double else explicit extends extern final finally float fn fun func function guard implements import in include int interface internal is let long mut mutable namespace nil object operator override package private protected public readonly record sealed short signed sizeof string struct super template throw throws try typedef typename union unsigned using val var virtual void volatile when where`);

const HASH_COMMENTS = new Set(['python', 'ruby', 'bash', 'powershell', 'yaml', 'toml', 'ini', 'dockerfile', 'graphql', 'php']);
const NO_SLASH_COMMENTS = new Set(['python', 'ruby', 'bash', 'powershell', 'yaml', 'toml', 'ini', 'dockerfile', 'graphql', 'sql', 'json', 'css']);
const SCRIPT = new Set(['javascript', 'typescript', 'jsx', 'tsx']);
const CASELESS = new Set(['sql', 'dockerfile', 'powershell']);

/** The line comment marker, or null when the language only has block comments or none. */
export function lineComment(language: string): string | null {
  if (language === 'sql') return '--';
  if (HASH_COMMENTS.has(language)) return '#';
  if (['json', 'css', 'html', 'xml', 'markdown', 'text'].includes(language)) return null;
  return '//';
}

class Line {
  readonly tokens: Token[] = [];
  push(kind: TokenKind, text: string): void {
    if (!text) return;
    const last = this.tokens[this.tokens.length - 1];
    if (last && last.kind === kind) last.text += text;
    else this.tokens.push({ kind, text });
  }
}

/** Index just past the closing quote, or -1 when the string does not close on this line. */
function closeQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text.startsWith(quote, i)) return i + quote.length;
  }
  return -1;
}

function regexEnd(text: string, from: number): number {
  let inClass = false;
  for (let i = from + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i += 1;
      while (i < text.length && /[a-z]/.test(text[i]!)) i += 1;
      return i;
    }
  }
  return -1;
}

function code(text: string, language: string, start: LineState, line: Line): LineState {
  const keywords = KEYWORDS[language] ?? (SCRIPT.has(language) ? JS : OTHER);
  const script = SCRIPT.has(language);
  let state = start;
  let i = 0;
  while (i < text.length) {
    if (state === 'block' || state === 'template' || state === '"""' || state === "'''") {
      const end = state === 'block' ? text.indexOf('*/', i) : closeQuote(text, i, state === 'template' ? '`' : state);
      const stop = end < 0 ? text.length : state === 'block' ? end + 2 : end;
      line.push(state === 'block' ? 'comment' : 'string', text.slice(i, stop));
      if (end < 0) return state;
      state = '';
      i = stop;
      continue;
    }
    const ch = text[i]!;
    const rest = text.slice(i);
    if (rest.startsWith('/*') && (language === 'css' || !NO_SLASH_COMMENTS.has(language))) {
      line.push('comment', '/*');
      state = 'block';
      i += 2;
      // Keep the opening marker and body as one state, even when the line ends here.
      if (i >= text.length) return state;
      continue;
    }
    if (
      (rest.startsWith('//') && !NO_SLASH_COMMENTS.has(language)) ||
      (ch === '#' && HASH_COMMENTS.has(language) && (i === 0 || /\s/.test(text[i - 1]!))) ||
      (language === 'sql' && rest.startsWith('--'))
    ) {
      line.push('comment', rest);
      return '';
    }
    if (language === 'python' && (rest.startsWith('"""') || rest.startsWith("'''"))) {
      state = rest.slice(0, 3) as LineState;
      line.push('string', rest.slice(0, 3));
      i += 3;
      if (i >= text.length) return state;
      continue;
    }
    if (ch === '`' && (script || language === 'go')) {
      line.push('string', '`');
      state = 'template';
      i += 1;
      if (i >= text.length) return state;
      continue;
    }
    // An apostrophe is a lifetime in Rust and plain text in YAML and Dockerfiles.
    if (ch === '"' || (ch === "'" && language !== 'rust' && !(/\w/.test(text[i - 1] ?? '')))) {
      const end = closeQuote(text, i + 1, ch);
      const stop = end < 0 ? text.length : end;
      const isKey = (language === 'json' || script) && /^\s*:/.test(text.slice(stop)) && /^[\s{,]*$/.test(text.slice(0, i).slice(-1));
      line.push(isKey ? 'property' : 'string', text.slice(i, stop));
      i = stop;
      continue;
    }
    if (script && ch === '/' && /(^|[(,=:[!&|?{};]|\breturn|=>)\s*$/.test(text.slice(0, i))) {
      const end = regexEnd(text, i);
      if (end > 0) {
        line.push('string', text.slice(i, end));
        i = end;
        continue;
      }
    }
    if ((language === 'tsx' || language === 'jsx') && ch === '<' && !/[\w$)]/.test(text[i - 1] ?? '')) {
      const tag = /^<\/?[A-Za-z][\w.-]*/.exec(rest);
      if (tag) {
        line.push('tag', tag[0]);
        i += tag[0].length;
        continue;
      }
    }
    if (/\d/.test(ch)) {
      const number = /^(0[xXbBoO][\da-fA-F_]+|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?)[a-zA-Z%]*/.exec(rest)!;
      line.push('number', number[0]);
      i += number[0].length;
      continue;
    }
    if (/[A-Za-z_$@]/.test(ch)) {
      const word = (language === 'css' ? /^[@\w-]+/ : /^[@A-Za-z_$][\w$]*/).exec(rest)![0];
      const after = text.slice(i + word.length);
      const known = keywords.has(CASELESS.has(language) ? word.toLowerCase() : word) && text[i - 1] !== '.';
      if (language === 'css') line.push(word[0] === '@' ? 'keyword' : /^\s*:(?!:)/.test(after) && /^\s/.test(text) ? 'property' : 'plain', word);
      else if ((language === 'yaml' || language === 'toml' || language === 'ini') && /^[\w.-]*\s*[:=]/.test(after) && !/[:=]/.test(text.slice(0, i))) {
        const key = /^[\w.-]*/.exec(after)![0];
        line.push('property', word + key);
        i += key.length;
      } else if (known) line.push('keyword', word);
      else if (/^\s*\(/.test(after)) line.push('function', word);
      else if (/^[A-Z]/.test(word) && language !== 'yaml') line.push('type', word);
      else line.push('plain', word);
      i += word.length;
      continue;
    }
    line.push('plain', ch);
    i += 1;
  }
  return state;
}

function markup(text: string, start: LineState, line: Line): LineState {
  let state = start;
  let i = 0;
  while (i < text.length) {
    if (state === 'markup-comment') {
      const end = text.indexOf('-->', i);
      line.push('comment', text.slice(i, end < 0 ? text.length : end + 3));
      if (end < 0) return state;
      state = '';
      i = end + 3;
      continue;
    }
    const rest = text.slice(i);
    if (state === 'markup-tag') {
      const close = /^\/?>/.exec(rest);
      const name = /^[\w:@.-]+/.exec(rest);
      if (close) {
        line.push('tag', close[0]);
        state = '';
        i += close[0].length;
      } else if (rest[0] === '"' || rest[0] === "'") {
        const end = text.indexOf(rest[0], i + 1);
        const stop = end < 0 ? text.length : end + 1;
        line.push('string', text.slice(i, stop));
        i = stop;
      } else if (name) {
        line.push('property', name[0]);
        i += name[0].length;
      } else {
        line.push('plain', rest[0]!);
        i += 1;
      }
      continue;
    }
    if (rest.startsWith('<!--')) {
      state = 'markup-comment';
      continue;
    }
    const tag = /^<[/!?]?[A-Za-z][\w:.-]*/.exec(rest);
    if (tag) {
      line.push('tag', tag[0]);
      state = 'markup-tag';
      i += tag[0].length;
      continue;
    }
    line.push('plain', rest[0]!);
    i += 1;
  }
  return state;
}

function markdown(text: string, start: LineState, line: Line): LineState {
  if (/^\s*(```|~~~)/.test(text)) {
    line.push('comment', text);
    return start === 'fence' ? '' : 'fence';
  }
  if (start === 'fence') {
    line.push('string', text);
    return 'fence';
  }
  if (/^#{1,6}\s/.test(text)) {
    line.push('heading', text);
    return '';
  }
  const parts = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]*\]\([^)]*\))|(^\s*(?:[-*+]|\d+\.)\s)|(^>.*)/g;
  let last = 0;
  for (let m = parts.exec(text); m; m = parts.exec(text)) {
    line.push('plain', text.slice(last, m.index));
    line.push(m[1] ? 'string' : m[2] ? 'type' : m[3] ? 'function' : m[4] ? 'keyword' : 'comment', m[0]);
    last = m.index + m[0].length;
  }
  line.push('plain', text.slice(last));
  return '';
}

export function highlightLine(text: string, language: string, start: LineState = ''): HighlightedLine {
  const line = new Line();
  let end: LineState = '';
  if (language === 'text' || text.length > 2000) line.push('plain', text);
  else if (language === 'html' || language === 'xml') end = markup(text, start, line);
  else if (language === 'markdown') end = markdown(text, start, line);
  else end = code(text, language, start, line);
  return { text, start, end, tokens: line.tokens };
}

/** Highlights a document, reusing every line of `previous` whose text and starting state are unchanged. */
export function highlight(lines: readonly string[], language: string, previous: readonly HighlightedLine[] = []): HighlightedLine[] {
  // An insert or delete shifts everything below it, so also look up lines counted from the end.
  const shift = previous.length - lines.length;
  let state: LineState = '';
  return lines.map((text, index) => {
    const same = [previous[index], previous[index + shift]].find((p) => p && p.text === text && p.start === state);
    const next = same ?? highlightLine(text, language, state);
    state = next.end;
    return next;
  });
}
