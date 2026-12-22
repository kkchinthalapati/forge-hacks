import { useEffect, useMemo, useRef } from 'react';
import type { AgentSession, ApprovalRequest, HookEvent } from '@forge/protocol';

const ENDED_SESSION_STATES: ReadonlySet<AgentSession['state']> = new Set(['completed', 'failed', 'stopped']);

/**
 * The host leaves an approval `pending` after its wait times out, but by then the
 * agent has moved on and clicking Approve would do nothing. A request is only worth
 * showing while something is still waiting on it.
 */
export function isLapsed(approval: ApprovalRequest, hookEvents: HookEvent[], sessions: AgentSession[]): boolean {
  if (approval.kind === 'plan') return false;
  if (approval.sessionId) {
    const session = sessions.find((s) => s.id === approval.sessionId);
    if (session && ENDED_SESSION_STATES.has(session.state)) return true;
  }
  // The host records an `Approval` event with decision `ask` only when a wait timed out.
  return hookEvents.some((e) => e.eventType === 'Approval' && e.decision === 'ask' && e.approvalId === approval.id);
}

/** Pending approvals that can still unblock something. Announces the ones nobody answered in time. */
export function useOpenApprovals(
  approvals: ApprovalRequest[],
  hookEvents: HookEvent[],
  sessions: AgentSession[],
  onLapsed: (approval: ApprovalRequest) => void,
): ApprovalRequest[] {
  const open = useMemo(
    () =>
      approvals
        .filter((a) => a.status === 'pending' && !isLapsed(a, hookEvents, sessions))
        .sort((a, b) => a.createdAt - b.createdAt),
    [approvals, hookEvents, sessions],
  );

  const prevOpenIds = useRef<Set<string>>(new Set());
  const onLapsedRef = useRef(onLapsed);
  onLapsedRef.current = onLapsed;
  useEffect(() => {
    const openIds = new Set(open.map((a) => a.id));
    for (const a of approvals) {
      if (a.status === 'pending' && prevOpenIds.current.has(a.id) && !openIds.has(a.id)) onLapsedRef.current(a);
    }
    prevOpenIds.current = openIds;
  }, [open, approvals]);

  return open;
}

/** Move keyboard focus to the first pending Approve button. Returns false when nothing is waiting. */
export function focusNeedsYou(): boolean {
  const el = document.querySelector<HTMLElement>('[data-needs-approve]:not(:disabled)');
  el?.focus();
  return Boolean(el);
}
