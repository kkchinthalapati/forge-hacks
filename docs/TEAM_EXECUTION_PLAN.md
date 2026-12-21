# Four-Developer Team Execution Plan

Team names were not provided in repository metadata, so streams are labeled **Developer 1–4**.

| Stream | Primary Ownership | Core Deliverables | Must NOT Modify Without Coordination |
|---|---|---|---|
| **Developer 1 — Product, Frontend & Design** | `apps/client/**` | Mission Control, Task Graph DAG, Conflicts view, Diff & Verification Review UI, Agent Fleet, Context panel, responsive & accessible polish | `packages/protocol/**`, `apps/host/**` |
| **Developer 2 — Agent Runtime & Providers** | `apps/host/src/runtime/**`, `apps/host/src/agents/**` | Provider discovery, safe CLI startup, session lifecycle, live streaming, cancellation/recovery, brief injection, `forge` CLI | `apps/client/**`, `apps/host/src/db/**`, `apps/host/src/git/**` |
| **Developer 3 — Orchestration & Collaboration Backend** | `apps/host/src/orchestration/**`, `apps/host/src/db/**`, `packages/protocol/**` | Mission & task data model, planner, DAG scheduler, conflict coordination, approvals, messages, persistent context, API contracts | `apps/client/**`, `apps/host/src/git/**`, `apps/host/src/verification/**` |
| **Developer 4 — Git, Verification, Security & Quality** | `apps/host/src/git/**`, `apps/host/src/verification/**`, `tests/**`, `apps/host/test/**`, `.github/**` | Worktree lifecycle, diff inspection, independent verification engine, merge safeguards, security checks, CI, clean-clone verification | `apps/client/**`, `apps/host/src/orchestration/**` |

## Six-Day Execution Plan

- **Day 1 (Complete in baseline):** Repo audit, product definition, shared protocol contracts, clean `forge-hacks` repository, working skeleton across all 4 layers.
- **Day 2:** Polish Mission Control UX, finalize task editing & manual task creation, verify real CLI startup (`claude`, `codex`, `gemini`, `agy`), tighten WebSocket reconnect handling.
- **Day 3:** Stress-test parallel Git worktree execution, live agent messaging & blockers, scheduler concurrency limits, and live conflict detection across active diffs.
- **Day 4:** Harden independent verification evidence, test auto-repair loop on real test failures, polish side-by-side/unified diff viewer and merge conflict abort messaging.
- **Day 5:** Full end-to-end demo rehearsal with real installed CLI agents + Local Simulator fallback; fix integration bugs; verify keyboard accessibility and responsive layouts.
- **Day 6:** Feature freeze, defect fixes, clean-clone verification on a fresh directory, finalize README/docs/provenance, record competition demo video.
