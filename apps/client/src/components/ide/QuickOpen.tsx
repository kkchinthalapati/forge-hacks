import React, { useMemo, useState } from 'react';
import { Modal, cx } from '../ui.tsx';

/** Letters in order, best when they start a name or sit together. Null when they do not all appear. */
export function fuzzyScore(path: string, query: string): number | null {
  const text = path.toLowerCase();
  const wanted = query.toLowerCase().replace(/\s+/g, '');
  const nameStart = path.lastIndexOf('/') + 1;
  let score = 0;
  let from = 0;
  let last = -2;
  const whole = text.indexOf(wanted, nameStart);
  if (whole >= 0) return 1000 - (whole - nameStart) - path.length / 100;
  if (text.includes(wanted)) return 900 - path.length / 100;
  for (const ch of wanted) {
    const at = text.indexOf(ch, from);
    if (at < 0) return null;
    score += (at === last + 1 ? 5 : 0) + (at === 0 || /[/._-]/.test(text[at - 1]!) ? 4 : 0) + (at >= nameStart ? 2 : 0);
    last = at;
    from = at + 1;
  }
  return score - path.length / 100;
}

export const QuickOpen: React.FC<{ paths: readonly string[]; loading?: boolean; onOpen: (path: string) => void; onClose: () => void }> = ({ paths, loading, onOpen, onClose }) => {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const results = useMemo(() => {
    if (!query.trim()) return paths.slice(0, 50);
    return paths
      .map((path) => ({ path, score: fuzzyScore(path, query) }))
      .filter((r): r is { path: string; score: number } => r.score !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map((r) => r.path);
  }, [paths, query]);

  return (
    <Modal title="Go to file" onClose={onClose}>
      <input
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-controls="quick-open-results"
        aria-activedescendant={results.length ? `quick-open-${index}` : undefined}
        aria-label="File name"
        className="field"
        placeholder="Type part of a file name"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = Math.max(0, Math.min(results.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
            setIndex(next);
            document.getElementById(`quick-open-${next}`)?.scrollIntoView({ block: 'nearest' });
          } else if (e.key === 'Enter' && results[index]) {
            e.preventDefault();
            onOpen(results[index]!);
          }
        }}
      />
      <ul id="quick-open-results" role="listbox" aria-label="Files" className="-mx-2 max-h-[46vh] overflow-y-auto">
        {results.map((path, i) => {
          const cut = path.lastIndexOf('/') + 1;
          return (
            <li
              key={path}
              id={`quick-open-${i}`}
              role="option"
              aria-selected={i === index}
              onMouseMove={() => setIndex(i)}
              onClick={() => onOpen(path)}
              className={cx('flex cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5 text-[14px]', i === index ? 'bg-hover text-fg' : 'text-fg-muted')}
            >
              <span className="font-medium text-fg">{path.slice(cut)}</span>
              <span className="truncate text-[12px] text-fg-faint">{path.slice(0, Math.max(0, cut - 1))}</span>
            </li>
          );
        })}
        {results.length === 0 && <li className="px-2 py-3 text-[14px] text-fg-subtle">{loading ? 'Reading the project files' : 'No file matches.'}</li>}
      </ul>
    </Modal>
  );
};
