import React, { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { highlight, languageForPath, lineComment, type HighlightedLine, type TokenKind } from '../../lib/highlight.ts';
import { caretPosition, indentEdit, newlineEdit, offsetAt, toggleCommentEdit, visualWidth, type TextEdit } from '../../lib/liveDraft.ts';
import { IconButton, cx } from '../ui.tsx';

const ROW = 20;
const PAD = 10;
const OVERSCAN = 24;
const TAB_SIZE = 4;
const MAX_MATCHES = 2000;

const TOKEN_CLASS: Record<TokenKind, string | undefined> = {
  plain: undefined,
  keyword: 'syn-keyword',
  string: 'syn-string',
  comment: 'syn-comment',
  number: 'syn-number',
  function: 'syn-function',
  type: 'syn-type',
  property: 'syn-property',
  tag: 'syn-keyword',
  heading: 'syn-heading',
};

export interface RemoteCaret {
  key: string;
  name: string;
  color: string;
  offset: number;
}

export interface CodeEditorHandle {
  goTo: (line: number, column?: number, focus?: boolean) => void;
  focus: () => void;
  openFind: () => void;
}

export interface CodeEditorProps {
  path: string;
  /** What to draw. The textarea holds the same text but is written by its owner through `mount`. */
  value: string;
  mount: (el: HTMLTextAreaElement | null) => void;
  handle?: React.Ref<CodeEditorHandle>;
  readOnly?: boolean;
  label: string;
  onInput: (value: string, caret: number) => void;
  onCaret?: (position: { line: number; column: number; selected: number }) => void;
  onBlur?: () => void;
  /** The person scrolled or clicked, as opposed to the editor moving by itself. */
  onUserMove?: () => void;
  remoteCarets?: RemoteCaret[];
  /** Lines with a note, and what to do when a line number is pressed. */
  markedLines?: ReadonlySet<number>;
  onLineClick?: (line: number) => void;
  /** Kept by the owner, because a teammate's edit can move the caret too. */
  caretLine: number;
}

/** Unchanged lines keep their object between keystrokes, so each is measured once. */
const widths = new WeakMap<HighlightedLine, number>();
function lineWidth(line: HighlightedLine): number {
  let width = widths.get(line);
  if (width === undefined) widths.set(line, (width = visualWidth(line.text, TAB_SIZE)));
  return width;
}

const LineView = React.memo<{ line: HighlightedLine }>(({ line }) => (
  <div style={{ height: ROW }}>
    {line.tokens.map((token, i) => (
      <span key={i} className={TOKEN_CLASS[token.kind]}>
        {token.text}
      </span>
    ))}
  </div>
));

/** Types into the textarea the way a person would, so the browser's own undo history stays intact. */
function applyEdit(el: HTMLTextAreaElement, edit: TextEdit): void {
  if (el.value.slice(edit.start, edit.end) !== edit.text) {
    el.setSelectionRange(edit.start, edit.end);
    const done = document.execCommand(edit.text ? 'insertText' : 'delete', false, edit.text);
    if (!done) {
      el.setRangeText(edit.text, edit.start, edit.end, 'end');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  el.setSelectionRange(...edit.select);
}

export const CodeEditor: React.FC<CodeEditorProps> = ({
  path,
  value,
  mount,
  handle,
  readOnly = false,
  label,
  onInput,
  onCaret,
  onBlur,
  onUserMove,
  remoteCarets = [],
  markedLines,
  onLineClick,
  caretLine,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const linesRef = useRef<HighlightedLine[]>([]);
  const languageRef = useRef('');
  const [view, setView] = useState({ first: 0, count: 60 });
  const [focused, setFocused] = useState(false);
  const [find, setFind] = useState<{ query: string; index: number } | null>(null);
  const findRef = useRef<HTMLInputElement | null>(null);
  /** Escape lets the next Tab leave the editor, so the keyboard is never trapped. */
  const tabLeavesRef = useRef(false);

  const language = languageForPath(path);
  const lines = useMemo(() => {
    const previous = languageRef.current === language ? linesRef.current : [];
    languageRef.current = language;
    linesRef.current = highlight(value.split('\n'), language, previous);
    return linesRef.current;
  }, [value, language]);
  const columns = useMemo(() => lines.reduce((max, line) => Math.max(max, lineWidth(line)), 0), [lines]);

  // Stable on purpose: a new callback each render would rewrite the text and lose the caret.
  const attach = useCallback(
    (el: HTMLTextAreaElement | null) => {
      areaRef.current = el;
      mount(el);
    },
    [mount],
  );

  const measure = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Whole steps of ten rows, so scrolling only renders when new lines are needed.
    const first = Math.max(0, Math.floor(el.scrollTop / ROW / 10) * 10 - OVERSCAN);
    const count = Math.ceil(el.clientHeight / ROW / 10) * 10 + OVERSCAN * 2 + 10;
    setView((cur) => (cur.first === first && cur.count === count ? cur : { first, count }));
  }, []);

  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scrollRef.current!);
    return () => observer.disconnect();
  }, [measure]);

  useLayoutEffect(() => {
    scrollRef.current?.scrollTo(0, 0);
    setFind(null);
  }, [path]);

  const reveal = useCallback((line: number, column = 1) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = PAD + (line - 1) * ROW;
    if (top < el.scrollTop + ROW || top > el.scrollTop + el.clientHeight - ROW * 3) {
      el.scrollTop = Math.max(0, top - el.clientHeight / 2);
    }
    if (column < 40) el.scrollLeft = 0;
  }, []);

  useImperativeHandle(
    handle,
    () => ({
      focus: () => areaRef.current?.focus(),
      goTo: (line, column = 1, focus = true) => {
        const el = areaRef.current;
        if (!el) return;
        if (focus) {
          const at = offsetAt(el.value, line, column);
          el.focus({ preventScroll: true });
          el.setSelectionRange(at, at);
        }
        reveal(line, column);
      },
      openFind: () => setFind((cur) => cur ?? { query: '', index: 0 }),
    }),
    [reveal],
  );

  const reportCaret = () => {
    const el = areaRef.current;
    if (!el) return;
    const position = caretPosition(el.value, el.selectionDirection === 'backward' ? el.selectionStart : el.selectionEnd);
    onCaret?.({ ...position, selected: el.selectionEnd - el.selectionStart });
  };

  const matches = useMemo(() => {
    const query = find?.query.toLowerCase();
    if (!query) return [];
    const text = value.toLowerCase();
    const found: number[] = [];
    for (let at = text.indexOf(query); at >= 0 && found.length < MAX_MATCHES; at = text.indexOf(query, at + query.length)) found.push(at);
    return found;
  }, [value, find?.query]);
  const matchIndex = matches.length ? (((find?.index ?? 0) % matches.length) + matches.length) % matches.length : -1;

  const showMatch = (index: number) => {
    if (!matches.length) return;
    const at = matches[((index % matches.length) + matches.length) % matches.length]!;
    const position = caretPosition(value, at);
    reveal(position.line, position.column);
  };

  const closeFind = () => {
    const el = areaRef.current;
    const at = matches[matchIndex];
    setFind(null);
    el?.focus({ preventScroll: true });
    if (el && at !== undefined && find) el.setSelectionRange(at, at + find.query.length);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      const selected = el.value.slice(el.selectionStart, el.selectionEnd);
      setFind({ query: selected.includes('\n') ? '' : selected, index: 0 });
      return;
    }
    if (e.key === 'Escape') {
      tabLeavesRef.current = true;
      return;
    }
    if (e.key === 'Tab' && tabLeavesRef.current) return;
    if (e.key !== 'Shift') tabLeavesRef.current = false;
    if (readOnly || e.nativeEvent.isComposing || e.altKey) return;
    const { selectionStart: from, selectionEnd: to, value: text } = el;
    let edit: TextEdit | null = null;
    if (e.key === 'Tab' && !mod) edit = indentEdit(text, from, to, e.shiftKey);
    else if (e.key === 'Enter' && !mod && !e.shiftKey) edit = newlineEdit(text, from, to);
    else if (e.key === '/' && mod) {
      const marker = lineComment(language);
      if (marker) edit = toggleCommentEdit(text, from, to, marker);
    }
    if (!edit) return;
    e.preventDefault();
    applyEdit(el, edit);
  };

  const shown = lines.slice(view.first, view.first + view.count);
  const gutterWidth = `${Math.max(3, String(lines.length).length) + 3}ch`;
  const at = (offset: number) => {
    const { line, column } = caretPosition(value, Math.min(offset, value.length));
    return { line, left: visualWidth(lines[line - 1]!.text.slice(0, column - 1), TAB_SIZE) };
  };
  const colorByLine = new Map<number, string>();
  const carets = remoteCarets.map((caret) => {
    const position = at(caret.offset);
    colorByLine.set(position.line, caret.color);
    return { ...caret, ...position };
  });
  const visibleMatches = matches
    .map((offset, index) => ({ index, ...at(offset) }))
    .filter((m) => m.line > view.first && m.line <= view.first + view.count);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {find && (
        <div
          role="search"
          className="absolute right-3 top-2 z-20 flex items-center gap-1 rounded-md border border-line-strong bg-surface p-1 shadow-pop"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              closeFind();
            }
          }}
        >
          <input
            ref={findRef}
            autoFocus
            aria-label="Find in this file"
            placeholder="Find"
            className="field h-7 w-44 py-0 text-[13px]"
            value={find.query}
            onChange={(e) => setFind({ query: e.target.value, index: 0 })}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const next = matchIndex + (e.shiftKey ? -1 : 1);
              setFind({ ...find, index: next });
              showMatch(next);
            }}
          />
          <span className="min-w-14 text-center text-[12px] tabular-nums text-fg-subtle" aria-live="polite">
            {find.query ? (matches.length ? `${matchIndex + 1} of ${matches.length}${matches.length === MAX_MATCHES ? '+' : ''}` : 'No results') : ''}
          </span>
          {([[-1, 'Previous match', ChevronUp], [1, 'Next match', ChevronDown]] as const).map(([step, name, Icon]) => (
            <IconButton
              key={name}
              label={name}
              className="h-7 w-7"
              disabled={!matches.length}
              onClick={() => {
                setFind({ ...find, index: matchIndex + step });
                showMatch(matchIndex + step);
              }}
            >
              <Icon className="h-3.5 w-3.5" />
            </IconButton>
          ))}
          <IconButton label="Close find" className="h-7 w-7" onClick={closeFind}>
            <X className="h-3.5 w-3.5" />
          </IconButton>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={measure}
        onWheel={onUserMove}
        onPointerDown={onUserMove}
        className="mono min-h-0 flex-1 overflow-auto bg-surface text-[13px]"
        style={{ lineHeight: `${ROW}px`, scrollPaddingLeft: `calc(${gutterWidth} + 16px)`, scrollPaddingBlock: ROW }}
      >
        <div className="relative flex min-h-full w-max min-w-full" style={{ height: PAD * 2 + lines.length * ROW + ROW * 6 }}>
          <div className="sticky left-0 z-10 shrink-0 select-none border-r border-line bg-surface text-right text-fg-faint" style={{ width: gutterWidth }}>
            <div className="absolute inset-x-0" style={{ top: PAD + view.first * ROW }}>
              {shown.map((_, i) => {
                const line = view.first + i + 1;
                const color = colorByLine.get(line);
                const marked = markedLines?.has(line);
                return (
                  <div
                    key={line}
                    aria-hidden="true"
                    onMouseDown={(e) => {
                      if (!onLineClick) return;
                      e.preventDefault();
                      onLineClick(line);
                    }}
                    title={onLineClick ? `Comment on line ${line}` : undefined}
                    className={cx(
                      'relative pr-[1.25ch]',
                      onLineClick && 'cursor-pointer hover:bg-hover hover:text-fg',
                      line === caretLine && focused && 'text-fg',
                    )}
                    style={{ height: ROW, ...(color ? { color, fontWeight: 700 } : {}) }}
                  >
                    {marked && <span className="absolute left-1 top-[7px] h-1.5 w-1.5 rounded-full bg-brand" />}
                    {line}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="relative flex-1" style={{ minWidth: `${columns + 6}ch` }}>
            {focused && !readOnly && (
              <div
                aria-hidden="true"
                className="absolute inset-x-0 bg-raised"
                style={{ top: PAD + (caretLine - 1) * ROW, height: ROW }}
              />
            )}
            {visibleMatches.map((m) => (
              <div
                key={m.index}
                aria-hidden="true"
                className={cx('absolute rounded-[1px]', m.index === matchIndex ? 'bg-warn/45 ring-1 ring-warn' : 'bg-warn/20')}
                style={{ top: PAD + (m.line - 1) * ROW, height: ROW, left: `calc(12px + ${m.left}ch)`, width: `${find!.query.length}ch` }}
              />
            ))}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-0 whitespace-pre pl-3 text-fg"
              style={{ top: PAD + view.first * ROW, tabSize: TAB_SIZE }}
            >
              {shown.map((line, i) => (
                <LineView key={view.first + i} line={line} />
              ))}
            </div>
            <textarea
              key={path}
              ref={attach}
              aria-label={label}
              readOnly={readOnly}
              wrap="off"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              onChange={(e) => {
                onInput(e.target.value, e.target.selectionStart);
                reportCaret();
              }}
              onSelect={reportCaret}
              onFocus={() => {
                tabLeavesRef.current = false;
                setFocused(true);
              }}
              onBlur={() => {
                setFocused(false);
                onBlur?.();
              }}
              onKeyDown={onKeyDown}
              className="absolute inset-0 block h-full w-full resize-none overflow-hidden whitespace-pre bg-transparent pl-3 text-transparent caret-fg outline-none focus-visible:outline-none"
              style={{ paddingTop: PAD, tabSize: TAB_SIZE, lineHeight: `${ROW}px` }}
            />
            {carets.map((caret) => (
              <div
                key={caret.key}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 h-5 border-l-2 transition-transform duration-150 motion-reduce:transition-none"
                style={{ top: PAD, borderColor: caret.color, transform: `translate(${caret.left}ch, ${(caret.line - 1) * ROW}px)` }}
              >
                <span
                  // A new key replays the fade, so the name shows whenever the caret moves and then gets out of the way.
                  key={`${caret.line}:${caret.left}`}
                  className="caret-name absolute left-0 whitespace-nowrap rounded-sm px-1 font-sans text-[11px] font-semibold leading-[15px] text-white"
                  style={{ background: caret.color, top: caret.line === 1 ? ROW : -15 }}
                >
                  {caret.name}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
