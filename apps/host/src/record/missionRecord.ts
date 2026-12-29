import { findProvider } from '../runtime/providers.ts';
import type {
  MissionEvent,
  MissionEventOutcome,
  MissionRecord,
} from '../../../../packages/protocol/src/missionRecord.ts';
import type { ForgeDb } from '../db/database.ts';

const SIMULATOR = 'simulator';
/** Far above any real mission, so nothing is silently left out of the record. */
const ALL_ROWS = 20_000;

/** Rebuilds what happened in a mission from the rows the host already keeps. */
export function buildMissionRecord(db: ForgeDb, missionId: string, now = Date.now()): MissionRecord | null {
  const mission = db.getMission(missionId);
  const project = mission && db.getProject(mission.projectId);
  if (!mission || !project) return null;

  const tasks = db.listTasks(mission.projectId).filter((t) => t.missionId === missionId);
  const taskIds = new Set(tasks.map((t) => t.id));
  const inMission = (row: { missionId: string | null; taskId: string | null }) =>
    row.missionId === missionId || (row.taskId !== null && taskIds.has(row.taskId));
  const titleOf = (taskId: string | null) => tasks.find((t) => t.id === taskId)?.title ?? mission.title;

  const reports = db
    .listVerifications(mission.projectId, ALL_ROWS)
    .filter((r) => r.missionId === missionId)
    .sort((a, b) => a.startedAt - b.startedAt);
  const sessions = db.listSessions(ALL_ROWS).filter(inMission);
  const agentNames = new Set(sessions.map((s) => s.name));
  // A session's name repeats its task title, which every event already carries.
  const agentLabels = new Map(sessions.map((s) => [s.name, findProvider(s.providerId)?.name.replace(' (Demo)', '') ?? s.providerId]));
  const who = (name: string) => agentLabels.get(name) ?? name;
  const actorKind = (name: string): MissionEvent['actorKind'] =>
    agentNames.has(name) ? 'agent' : /^forge\b/i.test(name) ? 'forge' : 'human';

  const events: MissionEvent[] = [
    {
      id: `${mission.id}:created`,
      at: mission.createdAt,
      kind: 'mission-created',
      taskId: null,
      actor: 'FORGE',
      actorKind: 'forge',
      title: 'Plan proposed',
      detail: mission.objective,
      outcome: 'neutral',
    },
  ];

  if (mission.approvedAt) {
    const actor = mission.approvedBy ?? 'Host';
    events.push({
      id: `${mission.id}:approved`,
      at: mission.approvedAt,
      kind: 'plan-approved',
      taskId: null,
      actor,
      actorKind: 'human',
      title: 'Plan approved',
      detail: `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} cleared to start`,
      outcome: 'good',
    });
  }

  for (const s of sessions) {
    const base = { taskId: s.taskId, actor: s.name, actorKind: 'agent' as const };
    events.push({
      ...base,
      id: `${s.id}:start`,
      at: s.startedAt,
      kind: 'agent-started',
      title: `${who(s.name)} started`,
      detail: s.branchName ? `Working in its own worktree on ${s.branchName}` : titleOf(s.taskId),
      outcome: 'running',
    });
    if (s.endedAt) {
      const failed = s.exitCode !== null && s.exitCode !== 0;
      events.push({
        ...base,
        id: `${s.id}:end`,
        at: s.endedAt,
        kind: 'agent-finished',
        title: failed ? `${who(s.name)} exited with code ${s.exitCode}` : `${who(s.name)} finished`,
        detail: titleOf(s.taskId),
        outcome: failed ? 'bad' : 'neutral',
      });
    }
  }

  for (const a of db.listApprovals(mission.projectId, ALL_ROWS).filter(inMission)) {
    // The plan approval is already on the timeline as the mission's own decision.
    if (a.kind === 'plan') continue;
    events.push({
      id: `${a.id}:asked`,
      at: a.createdAt,
      kind: 'approval-requested',
      taskId: a.taskId,
      actor: a.requestedBy,
      actorKind: actorKind(a.requestedBy),
      title: a.title,
      detail: a.command ?? a.targetPath ?? a.description,
      outcome: 'waiting',
    });
    if (a.decidedAt && a.status !== 'pending') {
      const actor = a.decidedBy ?? 'Host';
      events.push({
        id: `${a.id}:decided`,
        at: a.decidedAt,
        kind: 'approval-decided',
        taskId: a.taskId,
        actor,
        actorKind: actorKind(actor),
        title: `${a.status === 'approved' ? 'Approved' : 'Denied'}: ${a.title.replace(/^Approve /, '')}`,
        detail: a.decisionNote ?? a.command ?? '',
        outcome: a.status === 'approved' ? 'good' : 'bad',
      });
    }
  }

  for (const c of db.listConflicts(mission.projectId).filter((x) => x.missionId === missionId)) {
    events.push({
      id: `${c.id}:conflict`,
      at: c.createdAt,
      kind: 'conflict',
      taskId: c.taskIds[0] ?? null,
      actor: 'FORGE',
      actorKind: 'forge',
      title: c.summary,
      detail: c.resolution ?? c.suggestion,
      outcome: c.status === 'open' ? 'waiting' : 'neutral',
    });
  }

  for (const h of db.listHandoffs(mission.projectId, ALL_ROWS).filter(inMission)) {
    events.push({
      id: `${h.id}:handoff`,
      at: h.createdAt,
      kind: 'handoff',
      taskId: h.taskId,
      actor: h.fromName,
      actorKind: h.fromKind,
      title: `Handed to ${h.toName}`,
      detail: h.summary,
      outcome: 'neutral',
    });
  }

  for (const m of db.listMessages(mission.projectId, ALL_ROWS).filter(inMission)) {
    if (m.kind === 'handoff' || m.kind === 'verification' || m.kind === 'approval') continue;
    events.push({
      id: `${m.id}:message`,
      at: m.createdAt,
      kind: 'message',
      taskId: m.taskId,
      actor: m.fromName,
      actorKind: m.fromKind,
      title: m.kind === 'message' ? `${who(m.fromName)} wrote` : `${who(m.fromName)}: ${m.kind}`,
      detail: m.body,
      outcome: m.kind === 'blocker' ? 'bad' : 'neutral',
    });
  }

  const reportOutcome: Record<string, MissionEventOutcome> = { passed: 'good', failed: 'bad', incomplete: 'waiting' };
  for (const r of reports) {
    const failed = r.checks.filter((c) => c.status === 'failed').map((c) => c.name);
    const passed = r.checks.filter((c) => c.status === 'passed').length;
    events.push({
      id: `${r.id}:verified`,
      at: r.completedAt,
      kind: 'verification',
      taskId: r.taskId,
      actor: 'FORGE verifier',
      actorKind: 'forge',
      title:
        r.overallStatus === 'passed'
          ? `Attempt ${r.attempt} passed`
          : r.overallStatus === 'failed'
            ? `Attempt ${r.attempt} failed`
            : `Attempt ${r.attempt} needs a person`,
      detail: failed.length > 0 ? `Failed: ${failed.join(', ')}` : `${passed} of ${r.checks.length} checks passed`,
      outcome: reportOutcome[r.overallStatus] ?? 'neutral',
    });
    if (r.manualSignedOffAt) {
      events.push({
        id: `${r.id}:signed`,
        at: r.manualSignedOffAt,
        kind: 'signed-off',
        taskId: r.taskId,
        actor: r.manualSignedOffBy ?? 'Host',
        actorKind: 'human',
        title: 'Signed off by hand',
        detail: r.manualSignOffNote ?? '',
        outcome: 'good',
      });
    }
  }

  const merges = db.listAudit(ALL_ROWS).filter((a) => a.action === 'task.merge' && a.projectId === mission.projectId);
  for (const t of tasks) {
    if (!t.mergedAt) continue;
    const commit = t.mergedCommit;
    const mergedBy = commit ? merges.find((a) => a.detail.includes(`commit=${commit}`))?.actor : undefined;
    events.push({
      id: `${t.id}:merged`,
      at: t.mergedAt,
      kind: 'merged',
      taskId: t.id,
      actor: mergedBy ?? 'Host',
      actorKind: 'human',
      title: `Merged into ${project.defaultBranch}`,
      detail: t.mergedCommit ? `${t.title} (${t.mergedCommit.slice(0, 10)})` : t.title,
      outcome: 'good',
    });
  }

  return {
    mission,
    project: { name: project.name, defaultBranch: project.defaultBranch },
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      providerId: t.providerId,
      dependsOn: t.dependsOn,
      ownedPaths: t.ownedPaths,
      attempts: t.attempts,
      branchName: t.branchName,
      mergedAt: t.mergedAt,
      mergedCommit: t.mergedCommit,
      acceptanceCriteria: t.acceptanceCriteria,
      simulated: t.providerId === SIMULATOR,
      reports: reports.filter((r) => r.taskId === t.id),
    })),
    events: events.sort((a, b) => a.at - b.at),
    generatedAt: now,
  };
}
