import { createHash } from 'node:crypto';
import type { VerificationReport } from '../../../../packages/protocol/src/index.ts';
import type { MissionEvent, MissionRecord, MissionRecordTask } from '../../../../packages/protocol/src/missionRecord.ts';
import type { OrchestrationService } from '../orchestration/orchestrationService.ts';
import { redactValue } from '../runtime/redact.ts';

const MAX_FILES_PER_TASK = 40;
const MAX_PATCH_CHARS = 60_000;

export interface TaskDiff {
  taskId: string;
  files: Array<{ path: string; insertions: number; deletions: number; patch: string; truncated: boolean }>;
  omittedFiles: number;
  /** Set when the diff could not be read, for example after the worktree was removed. */
  unavailable: string | null;
}

export async function collectTaskDiffs(orchestration: OrchestrationService, record: MissionRecord): Promise<TaskDiff[]> {
  return Promise.all(
    record.tasks.map(async (task): Promise<TaskDiff> => {
      try {
        const review = await orchestration.reviewTask(task.id);
        const files: TaskDiff['files'] = [];
        for (const file of review.files.slice(0, MAX_FILES_PER_TASK)) {
          const diff = await orchestration.diffTaskFile(task.id, file.path);
          files.push({
            path: file.path,
            insertions: file.insertions,
            deletions: file.deletions,
            patch: diff.patch.slice(0, MAX_PATCH_CHARS),
            truncated: diff.truncated || diff.patch.length > MAX_PATCH_CHARS,
          });
        }
        return { taskId: task.id, files, omittedFiles: Math.max(0, review.files.length - files.length), unavailable: null };
      } catch (err) {
        return { taskId: task.id, files: [], omittedFiles: 0, unavailable: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function when(at: number): string {
  return `${new Date(at).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

function span(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function renderPatch(patch: string): string {
  return patch
    .split('\n')
    .map((line) => {
      const kind = /^(\+\+\+|---|diff |index )/.test(line) ? 'meta' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : '';
      return kind ? `<span class="${kind}">${esc(line)}</span>` : esc(line);
    })
    .join('\n');
}

function renderChecks(report: VerificationReport): string {
  const rows = report.checks
    .map(
      (c) => `<tr>
        <td><span class="mark ${esc(c.status)}">${esc(c.status)}</span></td>
        <td>${esc(c.name)}${c.command ? `<br><code>${esc(c.command)}</code>` : ''}</td>
        <td>${esc(c.summary)}${
          c.status === 'failed' && c.output ? `<details><summary>Output</summary><pre>${esc(c.output.slice(-4000))}</pre></details>` : ''
        }</td>
        <td class="num">${span(c.durationMs)}</td>
      </tr>`,
    )
    .join('');
  const waived = (report.waivedChecks ?? []).length;
  const signed = report.manualSignedOffAt
    ? `<p class="signed">Signed off by ${esc(report.manualSignedOffBy ?? 'the host')} on ${when(report.manualSignedOffAt)}${
        report.manualSignOffNote ? `: &#8220;${esc(report.manualSignOffNote)}&#8221;` : '.'
      }</p>`
    : '';
  return `<h4>Attempt ${report.attempt}: <span class="mark ${esc(report.overallStatus)}">${esc(report.overallStatus)}</span></h4>
    ${report.stale ? `<p class="note">Superseded: ${esc(report.staleReason ?? 'the content changed after this check')}</p>` : ''}
    <div class="scroll"><table><thead><tr><th>Result</th><th>Check</th><th>What it found</th><th class="num">Time</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${waived ? `<p class="note">${plural(waived, 'check')} waived by a person.</p>` : ''}
    ${signed}
    <p class="hashes">${[
      report.baseCommit && `base <code>${esc(report.baseCommit.slice(0, 12))}</code>`,
      report.contentDigest && `content <code>${esc(report.contentDigest.slice(0, 16))}</code>`,
    ]
      .filter(Boolean)
      .join(', ')}</p>`;
}

function renderTask(task: MissionRecordTask, diff: TaskDiff | undefined): string {
  const latest = task.reports.at(-1);
  const earlier = task.reports.slice(0, -1).reverse();
  const outcome = task.mergedAt
    ? `Merged ${when(task.mergedAt)}${task.mergedCommit ? ` as <code>${esc(task.mergedCommit.slice(0, 12))}</code>` : ''}`
    : `Not merged. Status: ${esc(task.status)}`;
  const files = (diff?.files ?? [])
    .map(
      (f) => `<details><summary><code>${esc(f.path)}</code> <span class="add">+${f.insertions}</span> <span class="del">-${f.deletions}</span></summary><pre class="patch">${renderPatch(f.patch)}</pre>${
        f.truncated ? '<p class="note">This diff was cut short. See the commit for the rest.</p>' : ''
      }</details>`,
    )
    .join('');
  return `<section class="task" id="task-${esc(task.id)}">
    <h3>${esc(task.title)}</h3>
    <p class="outcome">${outcome}. ${task.simulated ? '<strong>Simulated agent</strong>' : `Agent: ${esc(task.providerId)}`}, ${plural(task.attempts, 'attempt')}.</p>
    <p class="note">Allowed to change: ${task.ownedPaths.map((p) => `<code>${esc(p)}</code>`).join(' ') || 'anything (no scope set)'}</p>
    ${latest ? renderChecks(latest) : '<p class="note">Never verified.</p>'}
    ${earlier.length ? `<details><summary>${plural(earlier.length, 'earlier attempt')}</summary>${earlier.map(renderChecks).join('')}</details>` : ''}
    <h4>Changes</h4>
    ${files || `<p class="note">${esc(diff?.unavailable ?? 'No file changes recorded.')}</p>`}
    ${diff?.omittedFiles ? `<p class="note">${plural(diff.omittedFiles, 'more file')} not shown.</p>` : ''}
  </section>`;
}

function renderTimeline(events: MissionEvent[], startedAt: number): string {
  return events
    .filter((e) => e.kind !== 'message')
    .map(
      (e) => `<li class="${e.outcome}"><time>+${span(e.at - startedAt)}</time><div><strong>${esc(e.title)}</strong>${
        e.actorKind === 'human' ? ` <span class="who">by ${esc(e.actor)}</span>` : ''
      }${e.detail ? `<p>${esc(e.detail.slice(0, 400))}</p>` : ''}</div></li>`,
    )
    .join('');
}

const STYLE = `
:root{color-scheme:light;--ink:#16201d;--soft:#53605b;--rule:#d5dcd8;--paper:#fbfcfb;--ok:#0d6b45;--bad:#b3262d;--wait:#8a5300}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 Archivo,"Segoe UI",system-ui,sans-serif}
main{max-width:860px;margin:0 auto;padding:56px 24px 96px}
h1{font-size:clamp(30px,5vw,44px);line-height:1.1;letter-spacing:-.02em;margin:0 0 12px;text-wrap:balance}
h2{font-size:24px;margin:56px 0 12px;padding-top:20px;border-top:2px solid var(--ink)}
h3{font-size:20px;margin:0 0 4px}h4{font-size:15px;margin:24px 0 8px}
p{margin:0 0 10px;max-width:70ch}.lede{font-size:18px;color:var(--soft)}
.verdict{font-size:20px;font-weight:650;margin:28px 0 4px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 24px;margin:20px 0}dt{color:var(--soft)}dd{margin:0}
.task{padding:28px 0;border-top:1px solid var(--rule)}.task:first-of-type{border-top:0}
.note,.hashes,.who,time{color:var(--soft)}.note,.hashes{font-size:14px}.signed{font-weight:600}
code,pre{font:13px/1.55 "Martian Mono",Consolas,ui-monospace,monospace}
pre{overflow:auto;max-height:480px;background:#f1f4f2;padding:12px;margin:8px 0;white-space:pre}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}
th{text-align:left;color:var(--soft);font-weight:500}th,td{padding:7px 14px 7px 0;border-bottom:1px solid var(--rule);vertical-align:top}.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;padding-right:0}
.mark{font-weight:650}.mark.passed,.add{color:var(--ok)}.mark.failed,.del{color:var(--bad)}.mark.incomplete,.mark.warning{color:var(--wait)}.mark.skipped,.meta,.hunk{color:var(--soft)}
summary{cursor:pointer;padding:5px 0}
ol{list-style:none;margin:0;padding:0}li{display:grid;grid-template-columns:120px 1fr;gap:16px;padding:9px 0;border-bottom:1px solid var(--rule)}li p{margin:2px 0 0;color:var(--soft);font-size:14px;overflow-wrap:anywhere}li.good strong{color:var(--ok)}li.bad strong{color:var(--bad)}li.waiting strong{color:var(--wait)}time{font-variant-numeric:tabular-nums;font-size:14px}
footer{margin-top:56px;padding-top:20px;border-top:2px solid var(--ink);font-size:14px;color:var(--soft)}footer code{overflow-wrap:anywhere}
@media(max-width:560px){li{grid-template-columns:1fr;gap:2px}dl{grid-template-columns:1fr;gap:0}dd{margin-bottom:8px}}
@media print{pre{max-height:none;white-space:pre-wrap}main{padding:0}}
`;

/** A self-contained page: no scripts, no network requests, safe to email or attach to a pull request. */
export function renderEvidenceReport(rawRecord: MissionRecord, rawDiffs: TaskDiff[]): string {
  const record = redactValue(rawRecord);
  const diffs = redactValue(rawDiffs);
  const { mission, tasks, events } = record;

  const merged = tasks.filter((t) => t.mergedAt).length;
  const reports = tasks.flatMap((t) => t.reports);
  const caught = reports.filter((r) => r.overallStatus === 'failed').length;
  const decisions = events.filter((e) => e.actorKind === 'human' && ['plan-approved', 'approval-decided', 'signed-off', 'merged'].includes(e.kind));
  const people = [...new Set(decisions.map((e) => e.actor))];
  const simulated = tasks.filter((t) => t.simulated).length;
  const last = events.at(-1)?.at ?? mission.updatedAt;

  const json = JSON.stringify({ record, diffs });
  const digest = createHash('sha256').update(json).digest('hex');
  const embedded = json.replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Evidence: ${esc(mission.title)}</title><style>${STYLE}</style></head><body><main>
<h1>${esc(mission.title)}</h1>
<p class="lede">${esc(mission.objective)}</p>
<p class="verdict">${merged} of ${plural(tasks.length, 'task')} merged into ${esc(record.project.defaultBranch)}</p>
${simulated ? `<p class="note">${simulated === tasks.length ? 'Every agent' : plural(simulated, 'agent')} in this mission was FORGE&#8217;s built-in simulator, not an AI model. The checks, diffs and merges are real.</p>` : ''}
<dl>
  <dt>Project</dt><dd>${esc(record.project.name)}</dd>
  <dt>Took</dt><dd>${span(last - mission.createdAt)}, from ${when(mission.createdAt)}</dd>
  <dt>Verification runs</dt><dd>${reports.length}, of which ${caught} caught a problem</dd>
  <dt>Human decisions</dt><dd>${decisions.length}${people.length ? `, by ${people.map(esc).join(', ')}` : ''}</dd>
</dl>
<h2>What was checked</h2>
${tasks.map((t) => renderTask(t, diffs.find((d) => d.taskId === t.id))).join('')}
<h2>What happened</h2>
<ol>${renderTimeline(events, mission.createdAt)}</ol>
<footer>
  <p>Generated by FORGE on ${when(record.generatedAt)} from the records on the host machine. Detected credentials are redacted.</p>
  <p>The full record is embedded in this file as JSON. Its SHA-256 is <code>${digest}</code>. It shows whether the data was altered by accident; it is not a signature.</p>
</footer>
</main><script type="application/json" id="forge-record">${embedded}</script></body></html>
`;
}
