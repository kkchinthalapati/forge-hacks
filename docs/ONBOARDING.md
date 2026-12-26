# Signup & Onboarding — API contract (for the client UI)

Backend by Dev 4 (git / verification / security). The client screens are
Dev 1's (`apps/client/**` was intentionally not touched); build them against
this contract.

## Model

FORGE is local-first with one owner account per host. The host still prints a
token URL on boot; that token gates signup so nobody else can claim the first
account. After signup, email + password can be exchanged for the owner token
at login, so returning users don't need the token URL.

Onboarding steps, in order: `account` → `preferences` → `connect-project` →
`first-mission`. Each step can be completed or skipped (except `account`,
which signup completes). `nextStep` is the first step neither completed nor
skipped, or `null` when onboarding is finished (`completedAt` set).

## Endpoints

All bodies are JSON. Errors are `{ "error": string }` with 400/401/403/409/429.

### `GET /api/onboarding/status` — owner token required

```json
{
  "needsSignup": true,
  "account": null,
  "onboarding": {
    "completedSteps": [],
    "skippedSteps": [],
    "preferences": { "role": null, "providers": [], "experience": null, "goals": [], "stack": [],
        "autonomy": "balanced", "reviewStrictness": "standard", "verbosity": "balanced",
        "density": "comfortable", "reduceMotion": false,
        "notifications": "needs-you", "privacy": { "shareUsageStats": false, "agentMemory": false } },
    "completedAt": null,
    "nextStep": "account"
  }
}
```

After signup, `account` is `{ id, name, email, createdAt }` (never any
password material) and `needsSignup` is `false`. Suggested UI: if
`needsSignup`, show the signup form; else if `nextStep` is non-null, resume
the checklist at that step.

### `POST /api/onboarding/signup` — owner token required

```json
{ "name": "Ada Lovelace", "email": "ada@example.com",
  "password": "at-least-10-chars", "confirmPassword": "at-least-10-chars" }
```

- `201` + status object (same shape as above), `account` step completed.
- `400` validation (name 2–80 chars, valid email, password ≥ 10 chars,
  confirmation match) — show `error` inline.
- `409` an account already exists → route the user to login instead.

### `POST /api/onboarding/login` — no token (origin-checked, rate-limited)

```json
{ "email": "ada@example.com", "password": "…" }
```

- `200` → `{ "token": "<owner token>", "account": {…}, "onboarding": {…} }`.
  Store `token` exactly like the token captured from the boot URL hash.
- `401` generic "Invalid email or password." (same for unknown email).
- `429` after 5 failed attempts for that email/IP within 15 minutes.

### `PATCH /api/onboarding` — owner token required

Any combination of:

```json
{ "completeStep": "preferences",
  "skipStep": "connect-project",
  "preferences": { "role": "team-lead", "providers": ["claude", "simulator"] } }
```

- Roles: `solo-builder` | `team-lead` | `reviewer` | `evaluator` (or `null`).
- Providers: up to 12 provider ids (`^[a-z0-9][a-z0-9-]{0,39}$`), deduped.
- Returns the full status object. Completing a skipped step moves it to
  completed; repeating a step is a no-op. `409` if called before signup.

## Storage

`<dataDir>/onboarding.json` (mode `0600`, atomic writes). Passwords are
scrypt hashes with per-account salts; plaintext is never stored or returned.

## Personalization profile (preferences step)

The preferences step collects a heavily personalized, entirely optional
profile — role, experience, goals, stack, agent autonomy / review
strictness / explanation verbosity, notifications, density, and
reduce-motion. (Themes are handled by the separate theme system.) Privacy choices
(`shareUsageStats`, `agentMemory`) are explicit opt-ins, default `false`.
All values are enum/shape-validated server-side; a rejected update applies
nothing. The profile can be exported as JSON from the onboarding screen.
