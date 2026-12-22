# FORGE Zero-Code-Retention Cloud Brain

FORGE runs **local-first** by default: your repository, worktrees, terminals, diffs, and secrets stay strictly on your machine. Enabling the optional **Supabase Cloud Brain** adds global 5G phone approvals, cross-machine advisory file locks, webhook triggers, and a tamper-evident audit trail — **without ever uploading a single line of source code**.

## Architecture

```mermaid
flowchart LR
  subgraph Host["Local FORGE Host (Your Machine)"]
    Agents["AI Agents + Git Worktrees"]
    Hooks["HookEngine (PreToolUse / PostToolUse / Stop)"]
    Redact["Redaction Boundary + AuditChain (SHA-256)"]
    E2EE["AES-256-GCM E2EE (`enc:v1:...`)"]
  end

  subgraph Cloud["Supabase Cloud Brain (Zero Code Retention)"]
    EdgeSync["Edge: `forge-sync` (`x-forge-device-key` SHA-256)"]
    RLS["Postgres 17 + Default-Deny RLS (`private.is_room_member`)"]
    Audit["`hook_events` Append-Only Hash Chain"]
    RT["Realtime Private Channels (`room:<uuid>`)"]
    EdgeInv["Edge: `invite-exchange`"]
    EdgeVer["Edge: `audit-verify`"]
    EdgeHook["Edge: `webhook-trigger` (HMAC-SHA256)"]
  end

  subgraph Phone["5G / Remote Collaborator (`/join`)"]
    UI["Mobile Companion / Web UI"]
    Frag["URL `#k=<base64url>` Key Fragment (never sent to server)"]
  end

  subgraph Ext["External Bots (Orca-Bots style)"]
    GH["GitHub / Slack `@forge <prompt>`"]
  end

  Agents --> Hooks --> Redact -->|"Outbound TLS + `x-forge-device-key`"| EdgeSync
  Redact --> Audit
  E2EE -->|"Ciphertext only"| EdgeSync
  EdgeSync -->|"Allow-listed writes + heartbeat"| RLS
  RLS <--> RT
  RT <-->|"JWT + Private channel policy"| UI
  UI -->|"Short-lived code"| EdgeInv
  UI -->|"Verify chain"| EdgeVer
  Frag -.->|"Client-side decrypt only"| UI
  GH -->|"HMAC-SHA256 signed POST"| EdgeHook
  EdgeHook -->|"Queued `WebhookTrigger`"| Audit
```

## Four Strictly Separated Credential Classes

| Class | Where It Lives | Scope / Privileges | Never Exposed To |
|---|---|---|---|
| **1. Local Owner Token** | Host disk (`0600`) | Full local host control, `requireOwner` routes | Cloud DB, browsers over LAN HTTP, agents |
| **2. Scoped Agent Token (`fa_...`)** | Local agent env (hashed in SQLite) | Hook reporting & session comms only | Supabase Cloud, other agents, browser clients |
| **3. Cloud User/Guest Session JWT** | Collaborator browser memory | RLS-scoped `host` / `editor` / `viewer` room access | Local owner endpoints, other rooms |
| **4. Server / Webhook Secrets** (`SUPABASE_SERVICE_ROLE_KEY`, `FORGE_WEBHOOK_SECRET`, hashed `device_key_hash`) | Supabase Edge env / SHA-256 hash in DB | Edge atomic invite redeem, HMAC webhook verification | Any client bundle, repo, or REST response |

## Edge Functions

| Function | `verify_jwt` | Auth Mechanism | Purpose |
|---|---|---|---|
| `forge-sync` | `false` | Per-laptop `x-forge-device-key` (SHA-256 hash lookup in `public.host_devices`, `revoked_at IS NULL`) | Offline-first batch sync (`<= 512 KiB`, `<= 100` items), strict column allow-list, secondary secret check, `enc:v1:` & canonical SHA-256 verification, fail-closed approvals |
| `invite-exchange` | `true` | Supabase user/anonymous JWT | Atomic CAS redemption of SHA-256 hashed invite codes into `public.room_members` |
| `audit-verify` | `true` | Supabase user JWT (RLS-scoped) | Independently recomputes the room's `hook_events` SHA-256 hash chain |
| `webhook-trigger` | `false` | Constant-time HMAC-SHA256 (`FORGE_WEBHOOK_SECRET`) | Accepts GitHub/Slack/generic `@forge <prompt>` commands and appends `WebhookTrigger` events |

## Zero-Code-Retention & Fail-Closed Guarantees

1. **No source code columns:** `supabase/migrations/20261222000001_cloud_brain_schema.sql` enforces `zero_code_retention = true` on `rooms` and stores only bounded coordination metadata (`summary <= 2000`, `command <= 1024`, `path_glob <= 512`). There are no `diff`, `patch`, `stdout`, or `file_content` columns.
2. **Optional client-side E2EE:** When a room key is generated, `#k=<base64url>` lives strictly in the URL fragment (never sent to HTTP servers or CDNs). `anchored_comments.body` and `handoffs.summary` carry `enc:v1:<iv>:<ciphertextAndTag>` with `is_e2ee = true` (DB `CHECK` rejects plaintext when `is_e2ee = true`).
3. **Fail-closed approvals:** Every row in `public.approvals` requires `expires_at > created_at`. RLS `WITH CHECK` blocks transitioning `pending → approved` once `expires_at <= now()`. Unresolved approvals automatically expire/deny rather than silently allowing tool execution.
4. **Hardened Postgres & RLS:**
   - Default-deny RLS enabled on every table in `public`.
   - Zero `SECURITY DEFINER` functions in `public`; `private.is_room_member(uuid, text[])` lives in unexposed `private` schema with `SET search_path = ''` and explicit `(select auth.uid())`.
   - Zero deprecated `auth.role()` calls (`TO authenticated` only) and zero `user_metadata` trust.
   - Every `UPDATE` policy enforces both `USING` and `WITH CHECK`.
   - `public.v_room_audit_summary` uses `WITH (security_invoker = true)`.
   - Zero `anon` table or function privileges.

## Tamper-Evident Audit Chain Specification

Both the local host (`apps/host/src/cloud/auditChain.ts`) and the Supabase Edge Functions (`forge-sync`, `audit-verify`, `webhook-trigger`) compute the exact same lowercase hex SHA-256 hash chain:

- **Genesis `prevHash`:** `'0'.repeat(64)` (64 zero hex characters)
- **Canonical JSON input** (compact `JSON.stringify`, **no whitespace**, fixed key order):

```json
{"seq":1,"prevHash":"0000...0000","eventType":"PreToolUse","taskId":"t1","agentName":"claude","toolName":"Bash","targetPath":null,"command":"npm test","summary":"Allowed command","decision":"allow","approvalId":null,"createdAt":"1766360000000"}
```

| Field | Normalization |
|---|---|
| `seq` | Positive integer (`seq_num`, monotonic `1..N` per room) |
| `prevHash` | 64-char lowercase hex digest (or genesis zeros for `seq = 1`) |
| `eventType` | Non-empty string (`PreToolUse`, `PostToolUse`, `Stop`, `Verification`, `Approval`, `Overlap`, `Handoff`, `WebhookTrigger`) |
| `taskId`, `agentName`, `toolName`, `targetPath`, `command`, `summary`, `approvalId` | Exact string, or `null` (never `""` when missing) |
| `decision` | `'allow' \| 'deny' \| 'ask'` |
| `createdAt` | Stringified truncated epoch milliseconds: `String(Math.trunc(event_created_at_ms))`, or `null` |

Postgres enforces append-only immutability on `public.hook_events`:
- No `UPDATE` or `DELETE` grants or RLS policies exist.
- `BEFORE UPDATE` / `BEFORE DELETE` trigger raises SQLSTATE `P0001`.
- `BEFORE INSERT` trigger takes a per-room transaction advisory lock (`pg_advisory_xact_lock`) and rejects skipped `seq_num` values or mismatched `prev_hash` links.

## Threat Model

| Threat | Mitigation |
|---|---|
| **Cross-room data leak (IDOR / BOLA)** | Every `public` table + `realtime.messages` checks `private.is_room_member(room_id, roles)` |
| **Role escalation (`viewer`/`editor` → `host`)** | `room_members` `UPDATE` `WITH CHECK` locks `role` for self-updates and blocks non-hosts from setting `'host'` |
| **Invite code replay / brute force** | Only SHA-256 `code_hash` stored; `invite-exchange` enforces expiry, revocation, and CAS `use_count < max_uses` |
| **Expired approval hijacked later** | RLS `WITH CHECK` blocks `status = 'approved'` when `expires_at <= now()` |
| **Audit log tampering / fork** | Append-only triggers + per-room advisory lock + independent SHA-256 verification in `audit-verify` |
| **Forged GitHub/Slack webhook** | Constant-time HMAC-SHA256 verification + Slack 5-minute timestamp window + 256 KiB payload cap |
| **Cloud DB breach exposes source code** | Zero source code stored; summaries redacted pre-flight; comments/handoffs optionally AES-256-GCM E2EE |
| **Cross-machine edit race** | `public.advisory_locks` coordinates Amoeba-style expiring path globs across machines |

## 1-Command Free-Tier Deploy Guide

```bash
# 1. Authenticate & link your Supabase project (free tier works out of the box)
npx supabase login
npx supabase link --project-ref <YOUR_PROJECT_REF>

# 2. Push the hardened schema, RLS policies, triggers & Realtime auth policy
npx supabase db push

# 3. Configure runtime secrets (never commit these!)
npx supabase secrets set \
  FORGE_ALLOWED_ORIGINS="https://your-app.example.com" \
  FORGE_WEBHOOK_SECRET="$(openssl rand -hex 32)"

# 4. Deploy all 4 Edge Functions
npx supabase functions deploy forge-sync --no-verify-jwt \
  && npx supabase functions deploy invite-exchange \
  && npx supabase functions deploy audit-verify \
  && npx supabase functions deploy webhook-trigger --no-verify-jwt

# 5. (Local verification) Run SQL security & RLS test suite
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_security.sql
```
