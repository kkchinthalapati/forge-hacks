# FORGE Providers Guide

FORGE supports three execution paths in isolated Git worktrees:

1. **Direct API-Key Providers (`kind: 'api'`)** — Zero vendor CLI installation required. FORGE runs a built-in, worktree-scoped agentic tool loop (`ApiAgentRunner`) directly against provider HTTP APIs.
2. **CLI Coding Harnesses (`kind: 'cli'`)** — Local agent CLIs installed on `PATH`, plus DB-registered custom CLI adapters.
3. **Local Simulator (`simulator`)** — Deterministic offline demo runner. Strictly explicit opt-in; never used as a silent fallback.

---

## Direct API-Key Providers (Zero CLI Required)

Configure API keys in **Agents & Auto → Providers → Configure** (or via `PUT /api/providers/:id/config`). Keys are encrypted at rest in SQLite (`provider_credentials`) using **AES-256-GCM** with a local master key (`FORGE_CREDENTIAL_KEY` or an auto-generated `0600` key in your FORGE data directory). Raw keys are never returned by API endpoints (only masked previews like `••••1234`) and are automatically redacted from session logs.

| Provider ID | Wire Format | Default Base URL | Default Model | Env Var Fallback |
| :--- | :--- | :--- | :--- | :--- |
| `openai-api` | OpenAI Chat Completions | `https://api.openai.com/v1` | `gpt-4.1-mini` | `OPENAI_API_KEY`, `OPENAI_BASE_URL` |
| `anthropic-api` | Anthropic Messages | `https://api.anthropic.com/v1` | `claude-sonnet-4-20250514` | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` |
| `gemini-api` | Gemini `generateContent` | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` | `GEMINI_API_KEY` / `GOOGLE_API_KEY` |
| `openrouter-api` | OpenAI-Compatible | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4` | `OPENROUTER_API_KEY` |
| `ollama-api` | OpenAI-Compatible | `http://127.0.0.1:11434/v1` | `qwen2.5-coder:7b` | `OLLAMA_BASE_URL` / `OLLAMA_HOST` (no key required) |

### Direct API Runner Capabilities & Boundaries
- **Worktree-scoped tools**: `list_files`, `read_file`, `write_file`, `run_command`, `finish_task` — all file paths are enforced through `pathGuard` (rejecting traversal, symlinks, `.git`, `.forge`, and `node_modules`).
- **Environment isolation**: `run_command` executes with an allowlisted environment (`FORGE_*` tokens and host secrets stripped).
- **Cancellation & Usage**: `AbortController` cancels in-flight HTTP calls and child commands immediately on `stopTask()`. Reported token usage is automatically recorded in the mission usage ledger.

---

## CLI Coding Harnesses

CLI providers run in isolated Git worktrees with strict environment allowlisting (only OS defaults + provider-scoped keys + scoped `FORGE_AGENT_TOKEN`).

| Provider ID | Binary | Auth / Login | Headless / Resume Notes |
| :--- | :--- | :--- | :--- |
| `claude` | `claude` | `claude auth login` or saved/env `ANTHROPIC_API_KEY` | Probed via `claude auth status`. Supports native resume (`claude --resume`). |
| `codex` | `codex` | `codex login` or saved/env `OPENAI_API_KEY` | Runs `codex exec --sandbox workspace-write`. Probed via `codex login status`. Supports native resume. |
| `gemini` | `gemini` | CLI login or saved/env `GEMINI_API_KEY` / `GOOGLE_API_KEY` | No non-interactive auth status subcommand; use **Test Connection** or save an API key. |
| `copilot` | `copilot` | `gh auth login` or `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` | Runs headless with `-p ... --allow-all-tools --no-ask-user --no-color`. |
| `agy` | `agy` | Antigravity CLI login | Runs with `-p ... --mode accept-edits`. |
| `opencode` | `opencode` | Saved/env `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY` | Runs headless via `opencode run <prompt>`. |
| `aider` | `aider` | Saved/env `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY` | Runs headless via `aider --yes-always --no-auto-commits --message <prompt>`. |

### Custom CLI Adapters
Register additional local CLIs in **Agents & Auto → Providers → Custom CLI Adapter** (`POST /api/agents-auto/adapters`). Custom adapters support `argsTemplate` placeholders (`{prompt}`, `{briefPath}`, `{model}`, `{effort}`), explicit `allowedEnvKeys` (names only — raw `KEY=value` assignments are rejected), and permission policies.

---

## Provider API Endpoints

- `GET /api/providers/configs` — List masked saved configs (`hasApiKey`, `keyPreview`, `baseUrl`, `defaultModel`).
- `PUT /api/providers/:id/config` — Save/update `{ apiKey?, clearApiKey?, baseUrl?, defaultModel?, extraEnv? }` (host-only).
- `DELETE /api/providers/:id/config` — Remove saved config (host-only).
- `POST /api/providers/:id/test` — Run bounded 8s connectivity/auth check.
- `POST /api/providers/refresh` — Re-probe installed CLIs and API providers live.

## Known Limitations
- **Native session resume**: `claude` and `codex` expose resume hints, but interrupted sessions currently relaunch fresh with preserved recovery context (output tail + worktree state).
- **CLI usage reporting**: Vendor CLIs do not emit structured token/cost telemetry to stdout, so their usage ledger entries are honestly recorded as `unknown` (never fabricated as `0`), whereas Direct API providers record exact reported token counts.
- **Interactive CLI modes**: If a CLI lacks a headless flag or prompts for interactive login, configure a Direct API provider (`openai-api`, `anthropic-api`, `gemini-api`, `openrouter-api`, `ollama-api`) for fully non-interactive execution.
