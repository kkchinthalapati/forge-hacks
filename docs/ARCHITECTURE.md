# FORGE Architecture

## System Overview

FORGE is a two-process local-first architecture:

1. **Workspace Host (`@forge/host`)** — Node.js 24 + Fastify 5 + `node:sqlite` + WebSocket hub, bound strictly to `127.0.0.1`. Owns all privileged operations: Git worktrees, agent subprocesses, independent verification, SQLite persistence, and auth enforcement.
2. **Mission Control Client (`@forge/client`)** — React 19 + Vite 6 + Tailwind CSS 4. Holds zero privileged access; communicates exclusively over authenticated REST (`/api/*`) and WebSocket (`/ws`).
3. **Protocol (`@forge/protocol`)** — Shared TypeScript types only. No runtime imports between host and client.

## Security Model

- **Loopback-only binding** (`127.0.0.1`).
- **Two distinct token classes**:
  - Owner bearer token (`Authorization: Bearer <token>`) required for all `/api/*` endpoints and WebSocket first-message auth. Rejected on `/api/agent/*`.
  - Per-session scoped agent token (`x-forge-agent-token: fa_...`), stored as SHA-256 hash in SQLite, automatically revoked when the session ends. Restricted exclusively to `/api/agent/*`.
- **Anti-CSRF / anti-clickjacking**: strict CSP (`script-src 'self'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Origin` validation.
- **Shell-free Git execution**: `git` is invoked directly via `child_process.spawn` with `--literal-pathspecs`, `core.fsmonitor=false`, `diff.external=`, and `--` before client paths.
- **Path guard**: `resolveInside` rejects absolute paths, `..`, NTFS streams (`:`), reserved device names, and symlink/junction escapes.
- **Environment minimization & secret redaction**: `FORGE_TOKEN` is stripped from every child environment; simulator runs with an allow-listed safe environment; secret patterns are redacted from captured output and scanned in every verification pass.
- **Explicit human control gates**: Plan approval before execution; explicit `confirm: true` required before any `--no-ff` merge. FORGE never pushes, resets, or force-deletes.

## Independent Verification Pipeline

Every task completion triggers `VerificationEngine.verifyTask()` in a separate process context outside the agent session:

1. **Git Diff Inspection** — counts changed files and line deltas.
2. **File Ownership Scope** — fails if any modified path falls outside `task.ownedPaths`.
3. **Secret Scan** — scans added diff lines for API keys, private keys, and token patterns.
4. **Acceptance Criteria** — executes optional command assertions or checks expected files.
5. **Project Pipeline** — executes configured `typecheck`, `test`, `build`, and `regression` commands with timeouts and captured stdout/stderr evidence. A failing command is run again on the untouched base commit in a throwaway checkout. If it fails there too, the check is marked incomplete and needs a person's sign-off, so a task is never sent to repair something it did not break.

If another task merges while the checks run, they start again on the new base (up to three times). A change to the task's own files during the checks always invalidates them.
