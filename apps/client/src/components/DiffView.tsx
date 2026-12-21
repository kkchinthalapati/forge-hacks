import React, { useMemo } from 'react';
import { cx } from './ui.tsx';

type Row =
  | { kind: 'hunk'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'ctx' | 'add' | 'del'; text: string; oldNo: number | null; newNo: number | null };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parsePatch(patch: string): Row[] {
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    const h = HUNK_RE.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', text: line });
      continue;
    }
    if (!inHunk) {
      // File headers (diff --git, index, ---/+++) are shown once above the viewer, not inline.
      if (/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to))/.test(line)) continue;
      if (line.trim()) rows.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('diff --git')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', text: line });
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else {
      rows.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  // Drop a trailing empty context line produced by the final newline.
  const last = rows[rows.length - 1];
  if (last && last.kind === 'ctx' && last.text === '') rows.pop();
  return rows;
}

export const DiffView: React.FC<{ patch: string }> = ({ patch }) => {
  const rows = useMemo(() => parsePatch(patch), [patch]);
  return (
    <table className="w-full border-collapse mono text-[12px] leading-[20px]">
      <tbody>
        {rows.map((r, i) => {
          if (r.kind === 'hunk') {
            return (
              <tr key={i} className="bg-run/[0.06]">
                <td colSpan={3} className="select-none px-3 py-0.5 text-[11px] text-run/80">
                  {r.text}
                </td>
              </tr>
            );
          }
          if (r.kind === 'meta') {
            return (
              <tr key={i}>
                <td colSpan={3} className="px-3 text-[11px] italic text-fg-faint">
                  {r.text}
                </td>
              </tr>
            );
          }
          return (
            <tr
              key={i}
              className={cx(r.kind === 'add' && 'bg-ok/[0.09]', r.kind === 'del' && 'bg-bad/[0.09]')}
            >
              <td className="w-[1%] select-none whitespace-nowrap border-r border-line px-2 text-right tabular-nums text-fg-faint">
                {r.oldNo ?? ''}
              </td>
              <td className="w-[1%] select-none whitespace-nowrap border-r border-line px-2 text-right tabular-nums text-fg-faint">
                {r.newNo ?? ''}
              </td>
              <td
                className={cx(
                  'whitespace-pre pl-2 pr-4',
                  r.kind === 'add' ? 'text-[#a6e3c3]' : r.kind === 'del' ? 'text-[#f2b3b6]' : 'text-fg-muted',
                )}
              >
                <span className="inline-block w-3 select-none text-fg-faint">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</span>
                {r.text || ' '}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
};
