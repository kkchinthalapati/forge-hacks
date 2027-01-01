# FORGE

**Many agents. One careful merge.** FORGE runs coding agents side by side on your machine, each in its own Git worktree. It checks their work independently, and nothing reaches your branch until a person says so.

Built for **ForgeHacks 2026**. [Live site](https://forge-blond-omega.vercel.app) · [Downloads](https://github.com/kkchinthalapati/forge-hacks/releases/latest) · [Three-minute demo script](docs/DEMO.md)

![Mission Control during a run: one agent waits for approval, one task is ready to review, one is queued](apps/client/public/screens/mission-control.webp)

## Try it in five minutes

You need Node.js 24+ and Git 2.30+. No account, API key or agent CLI is required: the built-in simulator runs the whole flow and is always labelled as simulated.

```bash
git clone https://github.com/kkchinthalapati/forge-hacks.git
cd forge-hacks
npm install
npm run build
npm run demo:sandbox   # makes a small practice repo and prints its path
npm start              # prints the link to open
```

1. Open the printed link, create a local account, and paste the practice repo's path when asked for a project.
2. Choose **Use demo example**, then **Propose plan**, then **Approve plan & start agents**.
3. Approve the commands the agents ask to run. The first attempt has a planted bug. The verifier catches it and sends it back.
4. Read the checks and the diff in **Review & Merge**, sign off, and merge.
5. Open **Replay** to step through the mission, and **Evidence report** for a single file showing what was checked and who approved it.
6. Open **Collab IDE** and open a file. Choose **Invite**, keep **Also share** ticked, choose **Create link**, then **Join as a guest in a new tab**. You can now edit the file from two places at once.

## What makes it different

| | |
|---|---|
| **Checks the agent can't influence** | A separate verifier runs outside the agent: diff, file scope, secrets, acceptance criteria, types, tests, build. The current base branch is merged into the task branch before the checks run, and the merge publishes exactly the files that were checked. If the files or the base change afterwards, the merge is refused until the checks run again. |
| **Fair verdicts** | If a check fails, FORGE runs it on the untouched base commit too. A suite that was already red goes to a person instead of using up the agent's repair attempts. |
| **Collisions caught before they cost you** | Overlapping file ownership and live diffs that touch each other are flagged, and one click makes one task wait for the other. |
| **Live shared editing** | Two people edit one file in two browsers. Each person has a named caret in their own colour. Edits on different lines merge. Changes to the same line become a visible choice, not a silent overwrite. Guests join by link, and each file stays private until the host shares it. |
| **Mission replay** | Every run, approval, check and merge on one timeline you can play back. |
| **Evidence report** | One self-contained HTML file with checks, diffs, sign-offs and a SHA-256 of its embedded data. It contains no scripts, so it is safe to attach to a pull request. |

![Mission replay with a lane per task and diamonds for human decisions](apps/client/public/screens/replay.webp)

![Two people editing one file, with the guest's named cursor](apps/client/public/screens/shared-editor.webp)

## Core Workflow

1. **Create a Mission** with an objective and acceptance criteria.
2. **Task Graph Proposal** — FORGE decomposes the goal into a dependency-aware DAG with disjoint file ownership (`ownedPaths`) and assigned agent providers.
3. **Human Plan Approval** — Nothing runs until a human reviews and approves the plan.
4. **Parallel Isolated Execution** — Ready tasks launch into isolated Git worktrees (`forge/<slug>-<id>`), never touching your main branch.
5. **Agent Coordination** — Each agent receives a scoped brief and a revocable `fa_` token for the `forge` CLI (`context`, `send`, `inbox`, `decide`, `blocked`, `done`).
6. **Conflict-Aware Scheduling** — Detects duplicate assignments, overlapping `ownedPaths`, live worktree diff collisions, and unsatisfied dependencies with one-click serialization.
7. **Independent Verification** — A separate verifier runs outside the agent process to check git diffs, scope violations, secret leaks, acceptance criteria, typecheck, tests, and build with persisted evidence. It first merges the current base into the task branch. If that conflicts, the merge is undone and a person resolves it.
8. **Automatic Repair Loop** — Failed checks route back to the responsible task with failure evidence injected into the next attempt's brief.
9. **Human Diff Review & Explicit Merge** — Review unified diffs, scope badges, and verification evidence before choosing **Merge into main** and **Confirm merge**. The result is a two-parent merge commit whose tree is the verified tree. FORGE does not push for you during a mission.

## Multiplayer Rooms & Live Hooks

- **Share Room & Mobile Companion (`--lan` / QR `/join`)** — Run `npm start -- --lan` (or set `FORGE_LAN=1`) to expose the room on your local network. Click **Share Room** to generate a revocable invite with a 6-character room code (`FRG-XXX`), LAN/Local URLs, and a zero-dependency scannable QR code SVG. Guests join via `/join` with role-based permissions (`host`, `editor`, `viewer`) — viewers are read-only, editors can comment, hand off and approve agent commands, and only hosts approve plans, merge, and control invites and kicks.
- **Header Presence Dock & Follow Mode** — Live avatars distinguish humans (circular initials) from AI agents (rounded-square badges with status dots). Click any participant chip to jump to their active view/task.
- **Live Hooks Engine & 5 Built-in Recipes** — Every `PreToolUse`, `PostToolUse`, `Stop`, `Verification`, `Approval`, `Overlap`, and `Handoff` event streams into the **Hooks** rail with filter tabs, expandable JSON payloads, and live policy toggles:
  - `enforce-owned-paths` (`PreToolUse`, `deny`) — segment-aware glob scope guard
  - `approve-shell-commands` (`PreToolUse`, `ask`) — pauses guarded shell commands in **Needs You** until a human clicks Approve/Deny
  - `block-leaked-secrets` (`PostToolUse`, `deny`) — canonical secret detector & redactor (JWT, Bearer, Stripe, GitHub, AWS, OpenAI/Anthropic, DB URLs, private keys)
  - `auto-verify-on-stop` (`Stop`, `allow`) — runs independent verification automatically when an agent finishes
  - `warn-overlapping-edits` (`PreToolUse`, `ask`) — flags edits overlapping active sibling tasks before they collide
- **Claude Code HTTP Hook Integration** — Open **Share Room → Connect Claude Code** (or `GET /api/hooks/claude-config`) for a ready-to-paste `.claude/settings.json` snippet forwarding `PreToolUse`, `PostToolUse`, and `Stop` hooks to `POST /api/hooks/:eventType` using `$FORGE_AGENT_TOKEN`.
- **`@mentions`, Anchored Comments & Pass-the-Baton Handoffs** — Use `@agent` / `@human` / `@task` autocomplete in the room feed and live WS `stdin` bar, pin comments directly on diff lines or hook events (with **Send to @agent**), and pass task ownership cleanly with branch/worktree context and decisions via **Handoff** (`forge handoff`).

## Expanded Workspace

Daily tools sit under **Workspace**. **Plugins** and **SSH Workspaces** work but are still experimental, so they sit under **Labs**:

- **Collab IDE** — Edit project files with other people in the browser. Its sections are **Editor**, **Project Context**, **Team & Access** and **Audit & Replay**.
  - File explorer, tabs and syntax highlighting. `Ctrl+P` goes to a file, `Ctrl+F` finds in the file, `Ctrl+/` comments lines.
  - Named carets with a colour per person. Click someone in the room to follow them.
  - Each file has its own sharing switch, off by default. Guests can see a file's name, but not its contents, until the host shares it.
  - Edits are sent about 250 ms after you pause, and at most 700 ms apart while you keep typing. The host merges them line by line.
  - If two people change the same lines, a bar shows both versions and you choose **Use shared version** or **Keep my version**.
  - Undo and redo run on the host and cover only your own edits.
  - Comments, file locks, and **Save to project**. Locks and saving are for the host only.
  - Invites expire and can be revoked. The audit history is hash-chained, and guests do not see entries about private notes.
- **Workbench** — Scoped file tree, quick-open (`Ctrl+P`), the same code editor as the Collab IDE with multiple tabs, unsaved tabs kept when you visit another screen, CRLF line endings kept on save, `pathGuard` and external-change `409` conflict checks, multi-session terminal (`origin: 'human' | 'agent'`, honest `mode: 'pty' | 'shell-pipe'`, consent gate, redaction, cleanup), persistent split layouts, safe rich previews (Markdown, JSON, CSV, image, sandboxed HTML), and guarded Git workflows (never force-pushes; explicit confirmation for writes/PRs).
- **Agents & Auto** — Capability-based provider registry (no silent simulator fallback), native model/reasoning declarations, custom CLI adapters with explicit permissions, capability routing + decision logs + overrides, usage ledger marking unavailable usage as `unknown`, mission budgets & auto-pause, trust-gated MCP servers (env var key names only), searchable session history with retention & handoffs, timezone-aware schedules, HMAC-SHA256 deduplicated webhooks, and honest connector intake.
- **Design Browser** — Worktree-scoped `localhost`/`127.0.0.1` browser tabs, bounded redacted logs, real HTTP readiness probes, stale preview/revision banners, consent-gated screenshot & DOM feedback annotations, repair trigger with verification invalidation, and desktop diagnostics.
- **Plugins** — Versioned API (`1.0.0`), `pending-approval` least-privilege capabilities, isolated `node:worker_threads` + locked `node:vm` execution, mediated `forge.*` bridge, timeout termination, and host-only RBAC.
- **SSH Workspaces** — Authenticated profiles (env/path key refs only, never raw keys/passwords), `strict-pin` SHA-256 host-key verification (`StrictHostKeyChecking=yes`, never `no`), scoped remote exec with `confirmed: true`, redacted bounded output, cancellation/cleanup, and reconnect state machine.
- **Mobile Companion** — Responsive bottom navigation bar and drawer (`<768px`) with ≥44px touch targets for Mission Review, Collab, Workbench, Agents, Design Browser, Plugins, and SSH.

## Requirements

- **Node.js 24+** (uses built-in `node:sqlite` and native TypeScript type stripping)
- **Git 2.30+**
- Optional: installed CLI coding agents (`claude`, `codex`, `gemini`, `agy`, `copilot`, `opencode`, `aider`) **or** Direct API keys (`openai-api`, `anthropic-api`, `gemini-api`, `openrouter-api`, `ollama-api`) with zero CLI install required. See [docs/PROVIDERS.md](docs/PROVIDERS.md) for setup, encrypted local key storage, and limitations. Includes a built-in **Local Simulator (Demo)** runner so anyone can run the full workflow offline without API keys.

## More ways to run it

- **Real agents:** untick **Use the Local Simulator (Demo)** when you create a mission. FORGE never falls back to the simulator silently.
- **With teammates on your network:** `npm start -- --lan`, then **Share room**.
- **A practice repo with a real bug:** `node scripts/create-demo-repo.mjs --with-failing-bug`.
- **Desktop app:** installers are on [GitHub Releases](https://github.com/kkchinthalapati/forge-hacks/releases/latest). They are unsigned, so your system will warn you. See [docs/DESKTOP.md](docs/DESKTOP.md).

For the exact click-by-click video script, see [docs/DEMO.md](docs/DEMO.md).

## Development & Verification Commands

```bash
npm run dev            # Run Fastify host + Vite client concurrently
npm run typecheck      # Strict TypeScript check across all workspaces
npm test               # Full host unit, integration, Git, auth & security tests, plus client tests
npm run build          # Production build of Mission Control client
npm run test:e2e       # Browser walkthrough of every screen against a live host
npm run test:e2e:live  # Two browsers edit one file, a mission merges, replay and evidence open
npm run security:scan  # Zero-dependency secret & forbidden-file check
node scripts/generate-release-manifest.mjs --dry-run
```

## Themes

Eight built-in themes, light by default, plus import for your own or any VS Code colour theme. Open **Appearance** from the sidebar. See [docs/BRAND.md](docs/BRAND.md) for the theme format and brand rules.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for system design, security boundaries, the merge gate, and how shared editing syncs.

- `packages/protocol` — Shared runtime-free TypeScript wire contracts (`collabIde`, `workbench`, `agentsAuto`, `previewDesign`, `plugins`, `sshWorkspaces`)
- `apps/host/src/hooks` — Live `HookEngine`, 5 toggleable recipes, Claude Code HTTP hook adapter
- `apps/host/src/collab` — Multiplayer `RoomManager`, `CollabIdeService`, RBAC, zero-dep QR SVG generator
- `apps/host/src/workbench` — Scoped editor, terminal manager, persistent split layouts, guarded Git workflows
- `apps/host/src/automation` — Capability provider registry, routing/budgets, trust-gated MCP manager, session store, automations
- `apps/host/src/preview` — Localhost preview manager, bounded redacted logs, consent-gated design feedback & diagnostics
- `apps/host/src/plugins` — Versioned `worker_threads` + VM sandboxed plugin manager
- `apps/host/src/ssh` — Strict host-key pinned remote SSH workspace service
- `apps/host/src/runtime` — Provider discovery, safe executable resolution, canonical secret detection/redaction, session manager
- `apps/host/src/agents` — Scoped `forge` CLI (`hook`, `handoff`, `send`, `inbox --peek`, `done`, `blocked`), brief generator, local demo simulator
- `apps/host/src/orchestration` — Task DAG planner, conflict detector, scheduler, orchestration state machine
- `apps/host/src/db` — SQLite persistence (`node:sqlite`), hashed agent tokens, audit log
- `apps/host/src/git` — Safe shell-free Git wrapper, worktree isolation, diff/review, and the merge gate that publishes only the verified tree
- `apps/host/src/verification` — Independent verification engine (diff, scope, secrets, criteria, pipeline, comparison with the base commit)
- `apps/host/src/record` — Mission timeline and the self-contained evidence report
- `apps/client` — React 19 + Vite + Tailwind v4 Mission Control interface & responsive mobile companion

## Known limitations

- **Worktrees are not a sandbox.** They keep branches and files apart. Agents still run as your user on your machine.
- **Shared editing is not a CRDT.** It is a three-way line merge on the host. Two people changing the same line at once get a conflict to resolve.
- **Files over 500 KB and binary files** cannot be edited together in the Collab IDE, and are read-only in the Workbench.
- **Mixed line endings are not preserved.** A file that has any CRLF is saved with CRLF throughout.
- **Unsaved Workbench tabs live in the browser page.** They survive a change of screen, not a reload.
- **Presence can lag.** Someone who disconnects can stay listed for up to about 30 seconds.
- **The simulator is scripted.** It shows the workflow. It does not show how well a real agent codes.
- **Base conflicts need a person.** If a task and the base changed the same lines, resolve it in the task worktree and verify again.
- **Anyone in the room can read the project's files,** viewers included, and that covers files such as `.env`. Invite people you trust with the code. Collab-only guests see just the files you share.
- **`--lan` uses plain HTTP.** Use it only on a network you trust.
- **Desktop installers are unsigned.** The macOS and AppImage builds have not been checked on a clean machine. See [docs/RELEASE_CHECKLIST.md](docs/RELEASE_CHECKLIST.md).
- **Plugins and SSH Workspaces are experimental.**

## Provenance

See [docs/PROVENANCE.md](docs/PROVENANCE.md) for an explicit record of newly authored ForgeHacks components vs. modules adapted from prior private FORGE work.

## License

License pending explicit agreement among all four contributors.
