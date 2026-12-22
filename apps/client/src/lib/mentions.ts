import type { AgentSession, RoomParticipant, Task } from '@forge/protocol';

export interface MentionItem {
  id: string;
  kind: 'agent' | 'human' | 'task';
  handle: string;
  label: string;
  detail: string;
  color?: string;
}

function slugifyHandle(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

export function buildMentionItems(
  sessions: AgentSession[],
  participants: RoomParticipant[],
  tasks: Task[],
): MentionItem[] {
  const items: MentionItem[] = [];
  const seen = new Set<string>();

  for (const s of sessions) {
    const handle = slugifyHandle(s.name || s.id.slice(0, 6));
    const key = `agent:${handle}`;
    if (!handle || seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: s.id,
      kind: 'agent',
      handle,
      label: s.name,
      detail: `${s.providerId} · ${s.state}`,
    });
  }

  for (const p of participants) {
    const handle = slugifyHandle(p.displayName);
    const kind = p.kind === 'agent' ? 'agent' : 'human';
    const key = `${kind}:${handle}`;
    if (!handle || seen.has(key)) continue;
    seen.add(key);
    items.push({
      id: p.id,
      kind,
      handle,
      label: p.displayName,
      detail: p.kind === 'agent' ? 'agent' : p.role,
      color: p.color,
    });
  }

  for (const t of tasks) {
    const handle = `task-${t.id.slice(0, 6)}`;
    if (seen.has(handle)) continue;
    seen.add(handle);
    items.push({
      id: t.id,
      kind: 'task',
      handle,
      label: t.title,
      detail: t.status,
    });
  }

  return items;
}

/**
 * Overlap-aware merge for session outputTail (capped snapshot from host)
 * and liveOutput (streamed WS chunks). Avoids naive string-length comparison
 * when both buffers have been trimmed from the front.
 */
export function mergeSessionOutput(outputTail: string, liveOutput?: string): string {
  if (!liveOutput) return outputTail;
  if (!outputTail) return liveOutput;
  if (liveOutput.includes(outputTail)) return liveOutput;
  if (outputTail.includes(liveOutput)) return outputTail;

  // Find longest suffix of outputTail matching a prefix of liveOutput.
  const maxCheck = Math.min(outputTail.length, liveOutput.length, 4096);
  for (let len = maxCheck; len >= 16; len--) {
    const suffix = outputTail.slice(-len);
    if (liveOutput.startsWith(suffix)) {
      return outputTail + liveOutput.slice(len);
    }
  }

  // Fallback: liveOutput may have rolled past outputTail's snapshot boundary.
  // Check if outputTail's tail appears anywhere inside liveOutput.
  const anchorLen = Math.min(128, outputTail.length);
  const anchor = outputTail.slice(-anchorLen);
  const idx = liveOutput.indexOf(anchor);
  if (idx !== -1) {
    return outputTail.slice(0, outputTail.length - anchorLen) + liveOutput.slice(idx);
  }

  // Prefer the streamed buffer when it already contains recent chunks,
  // or keep outputTail if liveOutput is just a tiny trailing fragment.
  return liveOutput.length >= 200 ? liveOutput : outputTail + liveOutput;
}

/** Extract initials from a human display name (max 2 chars, stripping punctuation/parens). */
export function initials(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}
