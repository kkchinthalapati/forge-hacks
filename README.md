# FORGE

> **Verified Parallel Development** — A local-first collaborative environment where humans and autonomous coding agents plan, isolate, coordinate, independently verify, and review software changes together.

Built for **ForgeHacks 2026**.

## Core Workflow

1. **Create a Mission** with an objective and acceptance criteria.
2. **Task Graph Proposal** — FORGE decomposes the goal into a dependency-aware DAG with disjoint file ownership (`ownedPaths`) and assigned agent providers.
3. **Human Plan Approval** — Nothing runs until a human reviews and approves the plan.
4. **Parallel Isolated Execution** — Ready tasks launch into isolated Git worktrees (`forge/<slug>-<id>`), never touching your main branch.
5. **Agent Coordination** — Each agent receives a scoped brief and a revocable `fa_` token for the `forge` CLI (`context`, `send`, `inbox`, `decide`, `blocked`, `done`).
6. **Conflict-Aware Scheduling** — Detects duplicate assignments, overlapping `ownedPaths`, live worktree diff collisions, and unsatisfied dependencies with one-click serialization.
7. **Independent Verification** — A separate verifier runs outside the agent process to check git diffs, scope violations, secret leaks, acceptance criteria, typecheck, tests, and build with persisted evidence.
8. **Automatic Repair Loop** — Failed checks route back to the responsible task with failure evidence injected into the next attempt's brief.
9. **Human Diff Review & Explicit Merge** — Review unified diffs, scope badges, and verification evidence before clicking **Confirm Merge** (`--no-ff`). No silent merges, pushes, resets, or destructive actions.

## Requirements

- **Node.js 24+** (uses built-in `node:sqlite` and native TypeScript type stripping)
- **Git 2.30+**
- Optional: installed CLI coding agents (`claude`, `codex`, `gemini`, `agy`, `copilot`). Includes a built-in **Local Simulator (Demo)** runner so anyone can run the full workflow offline without API keys.

## Quick Start

```bash
git clone https://github.com/kkchinthalapati/forge-hacks.git
cd forge-hacks
npm install
npm run build
npm start
```

Open the URL printed in the terminal (`http://127.0.0.1:4317/#token=...`).

### Try the End-to-End Demo Sandbox

Create a disposable local Git repository with real tests:

```bash
npm run demo:sandbox
```

Then click **Open Local Project** in FORGE, paste the printed `.demo-sandbox/forge-demo-app` path, create a mission, approve the plan, inspect the live agent output, review the verification report & diff, and explicitly merge.

## Development & Verification Commands

```bash
npm run dev            # Run Fastify host + Vite client concurrently
npm run typecheck      # Strict TypeScript check across all workspaces
npm test               # Host unit, Git worktree, verification & auth tests
npm run build          # Production build of Mission Control client
npm run security:scan  # Zero-dependency secret & forbidden-file check
```

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for system design, security boundaries, and shared contracts.

- `packages/protocol` — Shared runtime-free TypeScript wire contracts
- `apps/host/src/runtime` — Provider discovery, safe executable resolution, env redaction, session manager
- `apps/host/src/agents` — Scoped `forge` CLI, brief generator, built-in local demo simulator
- `apps/host/src/orchestration` — Task DAG planner, conflict detector, scheduler, orchestration state machine
- `apps/host/src/db` — SQLite persistence (`node:sqlite`), hashed agent tokens, audit log
- `apps/host/src/git` — Safe shell-free Git wrapper, worktree isolation, diff/review, `--no-ff` merge gate
- `apps/host/src/verification` — Independent verification engine (diff, scope, secrets, criteria, pipeline)
- `apps/client` — React 19 + Vite + Tailwind v4 Mission Control interface

## Provenance

See [docs/PROVENANCE.md](docs/PROVENANCE.md) for an explicit record of newly authored ForgeHacks components vs. modules adapted from prior private FORGE work.

## Four-Developer Team Split

See [docs/TEAM_EXECUTION_PLAN.md](docs/TEAM_EXECUTION_PLAN.md) for exact directory ownership, dependencies, and the 6-day delivery schedule.

## License

License pending explicit agreement among all four contributors.
