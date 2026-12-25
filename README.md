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

## Multiplayer Rooms & Live Hooks

- **Share Room & Mobile Companion (`--lan` / QR `/join`)** — Run `npm start -- --lan` (or set `FORGE_LAN=1`) to expose the room on your local network. Click **Share Room** to generate a revocable invite with a 6-character room code (`FRG-XXX`), LAN/Local URLs, and a zero-dependency scannable QR code SVG. Guests join via `/join` with role-based permissions (`host`, `editor`, `viewer`) — viewers are read-only, editors can collaborate/approve/comment/handoff, and hosts control invites, kicks, and merges.
- **Header Presence Dock & Follow Mode** — Live avatars distinguish humans (circular initials) from AI agents (rounded-square badges with status dots). Click any participant chip to jump to their active view/task.
- **Live Hooks Engine & 5 Built-in Recipes** — Every `PreToolUse`, `PostToolUse`, `Stop`, `Verification`, `Approval`, `Overlap`, and `Handoff` event streams into the **Hooks** rail with filter tabs, expandable JSON payloads, and live policy toggles:
  - `enforce-owned-paths` (`PreToolUse`, `deny`) — segment-aware glob scope guard
  - `approve-shell-commands` (`PreToolUse`, `ask`) — pauses guarded shell commands in **Needs You** until a human clicks Approve/Deny
  - `block-leaked-secrets` (`PostToolUse`, `deny`) — canonical secret detector & redactor (JWT, Bearer, Stripe, GitHub, AWS, OpenAI/Anthropic, DB URLs, private keys)
  - `auto-verify-on-stop` (`Stop`, `allow`) — runs independent verification automatically when an agent finishes
  - `warn-overlapping-edits` (`PreToolUse`, `ask`) — flags edits overlapping active sibling tasks before they collide
- **Claude Code HTTP Hook Integration** — Open **Share Room → Connect Claude Code** (or `GET /api/hooks/claude-config`) for a ready-to-paste `.claude/settings.json` snippet forwarding `PreToolUse`, `PostToolUse`, and `Stop` hooks to `POST /api/hooks/:eventType` using `$FORGE_AGENT_TOKEN`.
- **`@mentions`, Anchored Comments & Pass-the-Baton Handoffs** — Use `@agent` / `@human` / `@task` autocomplete in the room feed and live WS `stdin` bar, pin comments directly on diff lines or hook events (with **Send to @agent**), and pass task ownership cleanly with branch/worktree context and decisions via **Handoff** (`forge handoff`).

## Requirements

- **Node.js 24+** (uses built-in `node:sqlite` and native TypeScript type stripping)
- **Git 2.30+**
- Optional: installed CLI coding agents (`claude`, `codex`, `gemini`, `agy`, `copilot`). Includes a built-in **Local Simulator (Demo)** runner so anyone can run the full workflow offline without API keys.

## Quick Start

For a standalone Windows installer and desktop setup, see [Windows desktop distribution](docs/DESKTOP.md). The installer includes Node.js and requires Git for worktrees.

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

Then create your account in FORGE, paste the printed `.demo-sandbox/forge-demo-app` path when it asks for a project, create a mission, approve the plan, inspect the live agent output, review the verification report & diff, and explicitly merge.

For the exact click-by-click video script, see [docs/DEMO.md](docs/DEMO.md).

## Development & Verification Commands

```bash
npm run dev            # Run Fastify host + Vite client concurrently
npm run typecheck      # Strict TypeScript check across all workspaces
npm test               # Host unit, Git worktree, verification & auth tests, plus client theme tests
npm run build          # Production build of Mission Control client
npm run security:scan  # Zero-dependency secret & forbidden-file check
```

## Themes

Seven built-in themes, plus import for your own or any VS Code colour theme. Open **Appearance** from the sidebar. See [docs/BRAND.md](docs/BRAND.md) for the theme format and brand rules.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for system design, security boundaries, and shared contracts.

- `packages/protocol` — Shared runtime-free TypeScript wire contracts
- `apps/host/src/hooks` — Live `HookEngine`, 5 toggleable recipes, Claude Code HTTP hook adapter
- `apps/host/src/collab` — Multiplayer `RoomManager`, RBAC, zero-dep ISO/IEC 18004 QR SVG generator, `HookEnginePort`
- `apps/host/src/runtime` — Provider discovery, safe executable resolution, canonical secret detection/redaction, session manager
- `apps/host/src/agents` — Scoped `forge` CLI (`hook`, `handoff`, `send`, `inbox --peek`, `done`, `blocked`), brief generator, local demo simulator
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
