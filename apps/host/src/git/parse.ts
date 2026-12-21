export interface ParsedStatusFile {
  path: string;
  from: string | null;
  status: string;
  untracked: boolean;
  conflicted: boolean;
}

export interface ParsedStatus {
  branch: string | null;
  head: string | null;
  files: ParsedStatusFile[];
}

export function parseStatus(output: string): ParsedStatus {
  const result: ParsedStatus = { branch: null, head: null, files: [] };
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i]!;
    if (!record) continue;
    if (record.startsWith('# ')) {
      const [, key, ...rest] = record.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') result.head = value === '(initial)' ? null : value.slice(0, 12);
      else if (key === 'branch.head') result.branch = value === '(detached)' ? null : value;
      continue;
    }
    const kind = record[0];
    if (kind === '?') {
      result.files.push({ path: record.slice(2), from: null, status: 'A', untracked: true, conflicted: false });
    } else if (kind === '1') {
      const parts = record.split(' ');
      const xy = parts[1] ?? '..';
      const status = xy[0] !== '.' ? xy[0]! : xy[1]!;
      result.files.push({ path: parts.slice(8).join(' '), from: null, status, untracked: false, conflicted: false });
    } else if (kind === '2') {
      const parts = record.split(' ');
      const from = fields[++i] ?? null;
      result.files.push({ path: parts.slice(9).join(' '), from, status: 'R', untracked: false, conflicted: false });
    } else if (kind === 'u') {
      const parts = record.split(' ');
      result.files.push({ path: parts.slice(10).join(' '), from: null, status: 'U', untracked: false, conflicted: true });
    }
  }
  return result;
}

export function parseNumstat(output: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const file = parts.slice(2).join('\t');
    map.set(file, { insertions: ins, deletions: del });
  }
  return map;
}

export function parseNameStatus(output: string): Array<{ path: string; from: string | null; status: string }> {
  const fields = output.split('\0');
  const files: Array<{ path: string; from: string | null; status: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i]!;
    if (!status) continue;
    const letter = status[0]!;
    if (letter === 'R' || letter === 'C') {
      const from = fields[++i] ?? '';
      const to = fields[++i] ?? '';
      files.push({ path: to, from, status: letter });
    } else {
      const file = fields[++i] ?? '';
      files.push({ path: file, from: null, status: letter });
    }
  }
  return files;
}
