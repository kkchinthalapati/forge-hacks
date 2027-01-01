# FORGE Architecture

## System Overview

FORGE is a two-process local-first architecture:

1. **Workspace Host (`@forge/host`)** — Node.js 24 + Fastify 5 + `node:sqlite` + WebSocket hub, bound to `127.0.0.1` unless you start it with `--lan`. Owns all privileged operations: Git worktrees, agent subprocesses, independent verification, SQLite persistence, and auth enforcement.
2. **Mission Control Client (`@forge/client`)** — React 19 + Vite 6 + Tailwind CSS 4. Holds zero privileged access; communicates over authenticated REST (`/api/*`) and WebSocket (`/ws`, and `/api/collab/rooms/:roomId/live` for shared editing).
3. **Protocol (`@forge/protocol`)** — Shared TypeScript types only. No runtime imports between host and client.

## Security Model

- **Loopback binding by default** (`127.0.0.1`). `--lan` opens the host to your local network over plain HTTP.
- **Two distinct token classes**:
  - Owner bearer token (`Authorization: Bearer <token>`) required for all `/api/*` endpoints and WebSocket first-message auth. Rejected on `/api/agent/*`.
  - Per-session scoped agent token (`x-forge-agent-token: fa_...`), stored as SHA-256 hash in SQLite, automatically revoked when the session ends. Restricted exclusively to `/api/agent/*`, and bound to one project. Naming a task or project outside it is refused.
- **Roles**: only a host can approve a plan or merge. Editors can approve agent commands. Viewers are read-only.
- **Anti-CSRF / anti-clickjacking**: strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Origin` validation.
- **Shell-free Git execution**: `git` is invoked directly via `child_process.spawn` with `--literal-pathspecs`, `core.fsmonitor=false`, `diff.external=`, and `--` before client paths.
- **Path guard**: `resolveInside` rejects absolute paths, `..`, NTFS streams (`:`), reserved device names, and symlink/junction escapes. The project file routes also refuse `.git` and `.forge`, whatever the letter case, and when reached through a link or a Windows short name.
- **Environment minimization & secret redaction**: `FORGE_TOKEN` is stripped from every child environment; simulator runs with an allow-listed safe environment; secret patterns are redacted from captured output and scanned in every verification pass.
- **Explicit human control gates**: Plan approval before execution; explicit `confirm: true` required before any merge. The merge gate never pushes, and never resets or forces a checkout over your edits.

## Independent Verification Pipeline

When an agent finishes, the host first merges the current base into the task branch. This way the checks run on the same files a merge will publish. If that merge conflicts, it is undone, the files are named, and a person resolves it in the task worktree. Files with unresolved conflicts are never committed.

`VerificationEngine.verifyTask()` then runs on the host, outside the agent session:

1. **Git Diff Inspection** — counts changed files and line deltas.
2. **File Ownership Scope** — fails if any modified path falls outside `task.ownedPaths`.
3. **Secret Scan** — scans added diff lines for API keys, private keys, and token patterns.
4. **Acceptance Criteria** — executes optional command assertions or checks expected files.
5. **Project Pipeline** — executes configured `typecheck`, `test`, `build`, and `regression` commands with timeouts and captured stdout/stderr evidence. A failing command is run again on the untouched base commit in a throwaway checkout. If it fails there too, the check is marked incomplete and needs a person's sign-off, so a task is never sent to repair something it did not break.

If another task merges while the checks run, the new base is merged in and they start again (up to three times). A change to the task's own files during the checks always invalidates them.

## Merge Gate

A merge publishes the tree that was verified, and nothing else. The code is in `apps/host/src/git/gitService.ts` and `apps/host/src/orchestration/orchestrationService.ts`.

1. The saved evidence must still match the task branch, commit, files, scope, verification settings and base commit. Incomplete checks need a person's sign-off.
2. The verified commit must already contain the current base, and change only paths the task owns.
3. FORGE builds a merge commit with two parents, the base and the task. Its tree is the verified tree.
4. Everything is compared again. Then one Git ref transaction checks the task branch and moves the base branch. If either branch moved, nothing is published.
5. The main checkout is updated without forcing.

If any check before step 5 fails, the base branch is unchanged and the task must be verified again. Git refs, the checkout and SQLite cannot share one transaction. If step 5 fails, the merge commit is already on the base branch, and the error says to inspect Git status.

## Shared Editing

The Collab IDE keeps one shared copy of each open file on the host, in SQLite, with a version number and its past revisions. It is not a CRDT.

1. **Send.** The browser sends an edit about 250 ms after you pause, and at most 700 ms after the first unsent change while you keep typing. Each edit names the version it was based on.
2. **Merge.** If that version is current, the edit is applied. If not, the host does a three-way line merge between the base version, the shared copy and the edit.
3. **Conflict.** If both sides changed the same lines, the shared copy stays as it is. The browser shows both versions, and the person chooses one.
4. **Broadcast.** Accepted edits go to the room over the WebSocket as numbered events. Each browser replays its unsent typing on top. After a dropped connection, a browser asks for the events after the last one it saw.
5. **Undo.** The host keeps an undo history for each client. Undo is also a three-way merge, so it keeps other people's later edits. If they changed the same lines, it reports a conflict.
6. **Save.** The shared copy reaches the project only when the host chooses **Save to project**. If the file changed on disk in the meantime, the save is refused. CRLF files are edited as LF and saved as CRLF.

Files are private until the host shares them, one at a time. Until then, guests get the name and not the contents. The guests' audit view leaves out invites and private notes and pins. Files over 500 KB and binary files cannot be opened for shared editing.

The Workbench uses the same editor component (`apps/client/src/components/ide/CodeEditor.tsx`) but writes straight to the project, with a check that the file has not changed on disk.
