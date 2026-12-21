import React, { useMemo, useRef, useState } from 'react';
import { Bot, Hash, User } from 'lucide-react';
import type { MentionItem } from '../lib/mentions.ts';
import { cx } from './ui.tsx';

interface MentionInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  items: MentionItem[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onSubmitShortcut?: () => void;
  dropDirection?: 'up' | 'down';
}

function activeMentionQuery(value: string, cursor: number): { start: number; query: string } | null {
  const before = value.slice(0, cursor);
  const m = /(^|\s)@([a-zA-Z0-9_-]*)$/.exec(before);
  if (!m) return null;
  const start = before.length - m[2]!.length - 1;
  return { start, query: m[2]!.toLowerCase() };
}

export const MentionInput: React.FC<MentionInputProps> = ({
  id,
  value,
  onChange,
  items,
  placeholder,
  disabled,
  className,
  ariaLabel,
  onSubmitShortcut,
  dropDirection = 'up',
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);

  const mention = useMemo(() => (dismissed ? null : activeMentionQuery(value, cursor)), [value, cursor, dismissed]);

  const matches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query;
    return items
      .filter((item) => !q || item.handle.includes(q) || item.label.toLowerCase().includes(q))
      .slice(0, 7);
  }, [items, mention]);

  const showMenu = Boolean(mention && matches.length > 0 && !disabled);

  const insertMention = (item: MentionItem) => {
    if (!mention) return;
    const before = value.slice(0, mention.start);
    const after = value.slice(cursor);
    const inserted = `@${item.handle} `;
    const next = before + inserted + after;
    onChange(next);
    setDismissed(true);
    setActiveIndex(0);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        const pos = before.length + inserted.length;
        el.focus();
        el.setSelectionRange(pos, pos);
        setCursor(pos);
      }
    });
  };

  return (
    <div className="relative min-w-0 flex-1">
      {showMenu && (
        <ul
          role="listbox"
          aria-label="Mention suggestions"
          className={cx(
            'absolute left-0 right-0 z-40 max-h-52 overflow-y-auto rounded-lg border border-line-strong bg-raised p-1 shadow-[0_12px_32px_-8px_rgba(0,0,0,0.75)]',
            dropDirection === 'up' ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
          )}
        >
          {matches.map((item, idx) => {
            const Icon = item.kind === 'agent' ? Bot : item.kind === 'human' ? User : Hash;
            const selected = idx === activeIndex % matches.length;
            return (
              <li key={`${item.kind}:${item.id}`} role="option" aria-selected={selected}>
                <button
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(item);
                  }}
                  className={cx(
                    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors',
                    selected ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-hover/70',
                  )}
                >
                  <Icon
                    className={cx(
                      'h-3.5 w-3.5 shrink-0',
                      item.kind === 'agent' ? 'text-run' : item.kind === 'human' ? 'text-ok' : 'text-fg-subtle',
                    )}
                  />
                  <span className="mono text-[11.5px] font-medium text-fg">@{item.handle}</span>
                  <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-subtle">{item.label}</span>
                  <span className="shrink-0 text-[10.5px] text-fg-faint">{item.detail}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <input
        ref={inputRef}
        id={id}
        type="text"
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        placeholder={placeholder}
        autoComplete="off"
        className={cx('field h-8 py-1', className)}
        onChange={(e) => {
          onChange(e.target.value);
          setCursor(e.target.selectionStart ?? e.target.value.length);
          setDismissed(false);
          setActiveIndex(0);
        }}
        onClick={(e) => {
          setCursor((e.target as HTMLInputElement).selectionStart ?? value.length);
        }}
        onKeyUp={(e) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
            setCursor((e.target as HTMLInputElement).selectionStart ?? value.length);
          }
        }}
        onKeyDown={(e) => {
          if (showMenu) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIndex((i) => (i + 1) % matches.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIndex((i) => (i - 1 + matches.length) % matches.length);
              return;
            }
            if (e.key === 'Tab' || e.key === 'Enter') {
              const target = matches[activeIndex % matches.length];
              if (target) {
                e.preventDefault();
                insertMention(target);
                return;
              }
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setDismissed(true);
              return;
            }
          } else if (e.key === 'Enter' && onSubmitShortcut) {
            e.preventDefault();
            onSubmitShortcut();
          }
        }}
      />
    </div>
  );
};
