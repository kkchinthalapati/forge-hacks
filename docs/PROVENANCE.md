# Provenance — ForgeHacks 2026 Rebuild

This repository (`kkchinthalapati/forge-hacks`) is a fresh, public rebuild created for **ForgeHacks 2026** with a new Git history and a focused product architecture centered on **Verified Parallel Development**.

No `.git` history, credentials, databases, local logs, or private sprint/handoff files were copied from the private repository `kkchinthalapati/forge`.

## Newly Implemented for ForgeHacks 2026

| Component | Path | Notes |
|---|---|---|
| Shared Protocol v2 | `packages/protocol/src/index.ts` | New mission, verification report, conflict resolution, and review DTO contracts |
| Mission Planner | `apps/host/src/orchestration/planner.ts` | Dependency-aware DAG decomposition with disjoint `ownedPaths` scopes |
| Conflict-Aware Coordination Engine | `apps/host/src/orchestration/conflictDetector.ts` | Detects ownership overlaps, duplicate assignments, live diff collisions, and unsatisfied deps |
| Independent Verification Engine | `apps/host/src/verification/verificationEngine.ts` | Separate verification pipeline (diff, scope, secret scan, criteria, typecheck/test/build/regression) |
| Orchestration State Machine | `apps/host/src/orchestration/orchestrationService.ts` | Plan approval, parallel worktree scheduler, automatic repair loop, explicit `--no-ff` merge gate |
| SQLite Persistence (Rebuild) | `apps/host/src/db/database.ts` | Clean schema for missions, tasks, verifications, conflicts, context, sessions, and hashed agent tokens |
| Host REST & WS Server | `apps/host/src/server.ts`, `apps/host/src/main.ts` | Lean Fastify server with owner vs. agent auth separation and strict CSP |
| Local Demo Simulator | `apps/host/src/agents/simulator.mjs` | Deterministic built-in runner for offline demos and CI verification |
| Mission Control Frontend | `apps/client/**` | Entire React 19 UI rebuilt from scratch (DAG view, Conflict center, Verify & Review diff viewer, Fleet, Context) |
| Sandbox & Secret Scanner | `scripts/create-demo-repo.mjs`, `scripts/secret-scan.mjs` | Self-contained demo repo generator and zero-dependency secret scanner |
| Live Shared Editor | `apps/host/src/collab/collabIde*.ts`, `apps/client/src/components/Collab*.tsx`, `apps/client/src/lib/liveDraft.ts` | Room transport, guest join, live merging and conflict choice |
| Mission Replay & Evidence Report | `apps/host/src/record/**`, `apps/client/src/components/MissionReplay.tsx` | One timeline per mission and a self-contained report |
| CI & Integration Suite | `.github/workflows/ci.yml`, `apps/host/test/forge.test.ts` | End-to-end worktree, verification, conflict, and security tests |

## Adapted Concepts & Hardened Utilities from Prior Private FORGE

| Component | Path | What Was Adapted |
|---|---|---|
| Path Guard | `apps/host/src/fs/pathGuard.ts` | Core traversal/NTFS/symlink containment pattern from `kkchinthalapati/forge` |
| Redaction & Env Allow-list | `apps/host/src/runtime/redact.ts` | Secret flag/env allow-list pattern, extended with diff secret scanning |
| Executable Resolver | `apps/host/src/runtime/resolveExecutable.ts` | Windows PATH/PATHEXT + npm `.cmd` shim resolution pattern |
| Provider Registry | `apps/host/src/runtime/providers.ts` | Lean curated subset (`claude`, `codex`, `gemini`, `agy`, `copilot`) plus new `simulator` |
| Safe Git CLI Runner & Parsers | `apps/host/src/git/run.ts`, `apps/host/src/git/parse.ts`, `apps/host/src/git/gitService.ts` | Shell-free Git flags and porcelain v2 parsing, extended with `numstat`, scope checks, and merge-gate safeguards |
| Scoped Agent CLI | `apps/host/src/agents/cli.mjs` | Streamlined `forge` CLI design scoped strictly to `/api/agent/*` |
