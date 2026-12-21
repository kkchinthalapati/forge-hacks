import type { AgentState, CheckStatus, TaskStatus } from '@forge/protocol';

export function taskStatusMeta(status: TaskStatus): { label: string; dot: string; badge: string } {
  switch (status) {
    case 'done':
      return { label: 'Merged', dot: 'bg-[#3FB980]', badge: 'bg-[#3FB980]/12 text-[#5FD09B] border-[#3FB980]/30' };
    case 'review':
      return { label: 'Verified · Review', dot: 'bg-[#3FB980]', badge: 'bg-[#3FB980]/12 text-[#5FD09B] border-[#3FB980]/30' };
    case 'running':
      return { label: 'Running', dot: 'bg-[#5AA9E6]', badge: 'bg-[#5AA9E6]/12 text-[#7AC0F2] border-[#5AA9E6]/30' };
    case 'verifying':
      return { label: 'Verifying', dot: 'bg-[#E5A445]', badge: 'bg-[#E5A445]/12 text-[#F0BC6B] border-[#E5A445]/30' };
    case 'repair':
      return { label: 'Repairing', dot: 'bg-[#E5A445]', badge: 'bg-[#E5A445]/12 text-[#F0BC6B] border-[#E5A445]/30' };
    case 'pending-approval':
      return { label: 'Awaiting Plan Approval', dot: 'bg-[#E5A445]', badge: 'bg-[#E5A445]/10 text-[#E5A445] border-[#E5A445]/25' };
    case 'queued':
      return { label: 'Queued', dot: 'bg-[#A1A8B6]', badge: 'bg-[#1E222A] text-[#A1A8B6] border-[#2D333F]' };
    case 'blocked':
      return { label: 'Blocked', dot: 'bg-[#E55C65]', badge: 'bg-[#E55C65]/12 text-[#EE838A] border-[#E55C65]/30' };
    case 'failed':
      return { label: 'Failed', dot: 'bg-[#E55C65]', badge: 'bg-[#E55C65]/12 text-[#EE838A] border-[#E55C65]/30' };
    case 'cancelled':
      return { label: 'Cancelled', dot: 'bg-[#6E7686]', badge: 'bg-[#171A20] text-[#6E7686] border-[#22262F]' };
    default:
      return { label: 'Draft', dot: 'bg-[#6E7686]', badge: 'bg-[#171A20] text-[#A1A8B6] border-[#22262F]' };
  }
}

export function agentStateMeta(state: AgentState): { label: string; color: string } {
  switch (state) {
    case 'running':
      return { label: 'Running', color: 'text-[#5AA9E6]' };
    case 'verifying':
      return { label: 'Verifying', color: 'text-[#E5A445]' };
    case 'completed':
      return { label: 'Completed', color: 'text-[#3FB980]' };
    case 'failed':
      return { label: 'Failed', color: 'text-[#E55C65]' };
    case 'waiting-approval':
    case 'waiting-input':
      return { label: 'Waiting', color: 'text-[#E5A445]' };
    case 'stopped':
      return { label: 'Stopped', color: 'text-[#6E7686]' };
    default:
      return { label: 'Idle', color: 'text-[#A1A8B6]' };
  }
}

export function checkStatusMeta(status: CheckStatus | 'running' | 'pending'): { label: string; color: string } {
  switch (status) {
    case 'passed':
      return { label: 'PASS', color: 'text-[#3FB980] bg-[#3FB980]/12 border-[#3FB980]/30' };
    case 'failed':
      return { label: 'FAIL', color: 'text-[#E55C65] bg-[#E55C65]/12 border-[#E55C65]/30' };
    case 'warning':
      return { label: 'WARN', color: 'text-[#E5A445] bg-[#E5A445]/12 border-[#E5A445]/30' };
    case 'running':
      return { label: 'RUN', color: 'text-[#5AA9E6] bg-[#5AA9E6]/12 border-[#5AA9E6]/30' };
    case 'skipped':
      return { label: 'SKIP', color: 'text-[#6E7686] bg-[#171A20] border-[#22262F]' };
    default:
      return { label: 'PEND', color: 'text-[#6E7686] bg-[#171A20] border-[#22262F]' };
  }
}

export function relativeTime(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}
