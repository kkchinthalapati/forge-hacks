import type {
  AcceptanceCriterion,
  Mission,
  Task,
  VerificationReport,
} from './index.ts';

export type MissionEventKind =
  | 'mission-created'
  | 'plan-approved'
  | 'agent-started'
  | 'agent-finished'
  | 'approval-requested'
  | 'approval-decided'
  | 'conflict'
  | 'handoff'
  | 'message'
  | 'verification'
  | 'signed-off'
  | 'merged';

export type MissionEventOutcome = 'neutral' | 'running' | 'waiting' | 'good' | 'bad';

/** One moment in a mission, derived from stored records and never from a separate log. */
export interface MissionEvent {
  id: string;
  at: number;
  kind: MissionEventKind;
  taskId: string | null;
  actor: string;
  /** 'agent' is a coding agent, 'forge' the host itself. */
  actorKind: 'human' | 'agent' | 'forge';
  title: string;
  detail: string;
  outcome: MissionEventOutcome;
}

export interface MissionRecordTask
  extends Pick<
    Task,
    'id' | 'title' | 'status' | 'providerId' | 'dependsOn' | 'ownedPaths' | 'attempts' | 'branchName' | 'mergedAt' | 'mergedCommit'
  > {
  acceptanceCriteria: AcceptanceCriterion[];
  simulated: boolean;
  /** Oldest first. */
  reports: VerificationReport[];
}

export interface MissionRecord {
  mission: Mission;
  project: { name: string; defaultBranch: string };
  tasks: MissionRecordTask[];
  events: MissionEvent[];
  generatedAt: number;
}
