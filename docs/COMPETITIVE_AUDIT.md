# FORGE competitive gap audit

Audit date 24 December 2026. Scope covers the public Amoeba and Orca websites and documentation, the current FORGE checkout, the Windows desktop walkthrough, and the public GitHub release endpoint. This is a product and engineering gap assessment. No competitor account, paid subscription, remote machine, or macOS/Linux installation was exercised.

## Executive summary

FORGE already has a meaningful workflow for planning, isolated Git work, coordination, verification and explicit human merges. Its strongest differentiator is the combination of task ownership, evidence and approval in one local workspace. Orca covers a much broader daily development environment. Amoeba emphasizes shared agent sessions and collaborative context. FORGE should establish trustworthy verification and a usable real-agent workflow before trying to match every surface.

The highest-impact gaps are:

1. **P0 — Verification can become stale before merge.** A disposable repository test verified one file, added an out-of-scope file afterward, and successfully merged both. The merge gate checked task status and confirmation without binding the merge to the verified content.
2. **P0 — A pass can imply more coverage than occurred.** Missing pipeline commands are skipped, manual criteria and empty diffs produce warnings, and the overall result is passed whenever no check failed. A task may enter review with no automated tests and unmet manual criteria.
3. **P0 — Public downloads are unavailable.** GitHub returned zero releases and the Windows latest-release download returned HTTP 404. CI artifacts and a locally bundled installer exist, but public visitors need a published release or an independently hosted installer.
4. **P1 — Planning is template driven.** The planner creates hard-coded JavaScript paths and chooses the simulator by default when available. This limits real repositories and makes the initial experience look more intelligent than the implementation.
5. **P1 — Collaboration is primarily host-local or LAN.** Rooms, approvals and handoffs exist. Internet-ready shared sessions, durable cloud delivery and simultaneous editor collaboration are incomplete or unverified.
6. **P1 — FORGE lacks an integrated coding workbench.** It has agent output and diff review, but no general editor, full terminal, browser design mode or flexible split panes. Orca has these as central workflows.
7. **P1 — Dependencies can start before their code is available.** Source marks both review and done as dependency-satisfying states, while new worktrees start from the project default branch. A child can therefore start before its parent has merged. This finding is source-derived and needs a focused end-to-end regression test.

## Evidence and interpretation

| Evidence | What it establishes | Limits |
| --- | --- | --- |
| Public competitor pages and docs | Publicly advertised capabilities and documented workflows | Marketing claims and docs are not hands-on verification |
| FORGE source and tests | Implemented code paths and test coverage in this checkout | Presence of code does not establish production readiness |
| Local Windows desktop walkthrough | Setup, Git check, data folder, workspace launch, mission creation and restart | Uses a prebuilt Windows package; no real paid agent was exercised |
| Disposable Git reproduction | A post-verification file was included in an explicitly confirmed merge | One controlled scenario, not an external security penetration test |
| GitHub release API and download request | Zero published releases and HTTP 404 for the Windows latest-release URL at audit time | Does not establish whether a separately hosted website has a local installer |

The working branch is `codex/desktop-cross-platform`. PR 16 was confirmed merged at commit `963a285`. The checked-out branch had no tracked content difference from the fetched main branch at audit time. Local build artifacts are ignored by Git.

Status terms used below

- **Present** means source supports the feature, with verification limits noted.
- **Partial** means a narrower workflow or incomplete production path exists.
- **Missing** means no implementation was identified in the reviewed source.
- **Unverified** means the evidence does not establish working end-to-end behavior.
- **P0** blocks a trustworthy public launch, **P1** materially limits adoption, **P2** improves competitiveness, and **P3** is optional expansion. Priorities reflect FORGE's current positioning.

## Competitor positioning

| Area | Amoeba | Orca | FORGE |
| --- | --- | --- | --- |
| Main promise | Local multiplayer for coding agents and shared context | Desktop workspace for parallel agents and development tools | Coordinated missions with scoped worktrees and independent verification |
| Primary unit | Workspace, session and lane | Project, worktree and agent session | Project, mission, task and session |
| Collaboration | Shared sessions, files, cursors and approvals | Remote environments, mobile control and messaging integrations | Local room, guest roles, comments and approvals |
| Best public evidence | [Website](https://useamoeba.com/) and [docs](https://useamoeba.com/docs) | [Website](https://orca.dev/) and [documentation](https://orca.dev/docs) | [Architecture](ARCHITECTURE.md), [desktop distribution](DESKTOP.md), source and local walkthrough |
| Availability | Website advertises macOS Apple silicon early access | Website advertises a desktop app with multiple development surfaces | Windows local package exercised; native macOS and Linux packages configured in CI; public release absent |

## 1. Acquisition, installation and onboarding

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Landing page | Both sites explain their core workflow | Present, focused headline, workflow and install section | P2 add concrete real-world outcomes and clear limitations |
| Product preview | Amoeba advertises a live demo | Partial, clickable scripted Plan/Execute/Review example | P1 label example clearly and add a real disposable sandbox experience |
| Desktop download | Both promote installable desktop software | Partial, links to local Windows installer or GitHub latest release | P0 publish versioned assets and verify every link |
| Windows setup | Desktop distribution is part of the comparison | Present, NSIS package, Git check and data-folder wizard | P1 trusted signing and clean-machine installation test |
| macOS setup | Amoeba specifies Apple silicon and macOS 13+ | Partial, CI builds arm64 and Intel DMGs | P1 notarize and verify install, launch, permissions and upgrade on hardware |
| Linux setup | Orca documents Linux-related workflows | Partial, x64 AppImage and Debian packages in CI | P1 test supported distributions, FUSE fallback and desktop integration |
| Architecture detection | Platform-specific distribution | Partial, Windows is the primary CTA and other packages are manual links | P2 detect platform and offer an explicit chooser |
| Prerequisite handling | Documented platform requirements | Partial, Git detection and bundled Node runtime | P1 guided recovery for missing Git, PATH and permission issues |
| First launch | Desktop onboarding and provider setup | Present, welcome, requirements and workspace folder | P1 validate writable storage, report errors and allow changing the folder |
| Account onboarding | Amoeba docs describe GitHub sign-in and invitations | Partial, local account and role onboarding | P1 distinguish local identity from verified team identity |
| First project | Both center projects/workspaces | Present, connect an absolute Git path | P1 add native folder picking, clone and clear repository diagnostics |
| Updates | Desktop distribution needs a reliable upgrade path | Missing identified automatic updater and rollback | P1 signed releases, update checks and migration tests |
| Distribution trust | Public installers need a trust story | Partial, unsigned Windows and ad hoc macOS builds | P1 signing, notarization, checksums and release notes |
| License | Public adoption needs clear terms | Partial, README says license pending contributor agreement | P0 settle license and publish it before inviting public use |

## 2. Planning and orchestration

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Objective capture | Both accept agent work requests | Present, mission title, objective and criteria | P2 support richer attachments and source links |
| Repository awareness | Orca agents operate in selected worktrees | Partial, planner uses title and keyword templates | P1 inspect repository structure, language and existing tests before planning |
| Plan generation | Amoeba organizes agent work into lanes | Partial, deterministic three-task proposals with editable scopes | P1 use a real planning provider with schema validation and deterministic fallback |
| Dependency graph | Parallel workspaces need coordination | Present, dependency-aware task graph and cycle checks | P2 display critical path and impact of changing dependencies |
| Dependency artifacts | Orca worktrees start from selected refs | Partial, review counts as satisfied but new worktrees start from the default branch | P1 wait for merge or explicitly include prerequisite commits, then test the child against parent code |
| Human approval | Amoeba documents approval gates | Present, plan approval before execution | P2 show cost, scope and provider implications in approval |
| File ownership | FORGE has an explicit task-level model | Present, path scopes and overlap checks | P1 validate against actual repository paths and recheck at merge |
| Scheduling | Orca supports parallel worktrees | Present, ready tasks and conflict-aware scheduling | P1 resource limits, fair queues and scheduling observability |
| Conflicts | Git and worktree workflows are central to Orca | Present, overlap detection and serialization | P1 distinguish predicted overlap from actual merge conflict |
| Changes to plan | Both organize ongoing work | Partial, editable tasks before execution and state restrictions | P2 safe replanning with explicit invalidation of prior approvals |
| Multi-agent handoffs | Amoeba emphasizes shared context | Present, handoff records, comments and agent inbox | P1 verify real provider uptake and carry evidence across restarts |
| Background execution | Orca supports sessions and automation | Partial, host-managed child processes | P1 durable job recovery and explicit interruption handling |
| Scheduled work | Orca documents automation schedules and prechecks | Missing identified scheduler for recurring missions | P2 add local schedules with time zones, missed-run policy and approval limits |
| Declarative orchestration | Orca documents structured CLI orchestration | Partial, mission DAG and CLI coordination | P2 expose versioned import/export and reproducible run definitions |
| Budget controls | Amoeba advertises routing and usage pricing | Missing identified enforceable per-run budget | P1 record provider usage where available and require approval at limits |
| Multi-repository tasks | Orca documents multi-repo projects and task folders | Missing identified cross-repository mission coordination | P2 define repository ownership, atomicity limits and per-repo review |

## 3. Agents and sessions

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Provider support | Orca documents a broad CLI catalog | Partial, Claude, Codex, Gemini, Antigravity, Copilot and simulator definitions | P1 verify each installed CLI with real authentication and task completion |
| Discovery | Orca documents supported agents | Present, executable and version probes | P1 distinguish installed, authenticated, compatible and usable |
| Provider selection | Amoeba advertises a model router | Partial, planner favors simulator when enabled | P0 make simulation opt-in for production and show the selected provider |
| Model selection | Both discuss agent/model choices | Missing identified per-session model and reasoning controls | P1 expose supported options per provider with capability discovery |
| Terminal interaction | Orca documents terminal and chat surfaces | Partial, piped stdout and stdin with bounded output tail | P1 support proper interactive terminals, resize, input and process signals |
| Native chat | Orca offers chat and terminal workflows | Partial, mission briefs and output feed | P1 add structured messages, tool events, turn state and attachments |
| Session restore | [Orca session restore](https://orca.dev/docs/model/session-restore) | Partial, persisted records; running sessions become stopped on host restart | P1 resume supported provider sessions or clearly offer a new run |
| Session history | Orca documents agent sessions | Partial, local session metadata and a 24,000-character in-memory tail | P1 durable searchable transcripts with retention controls |
| Stop and retry | Parallel agents need lifecycle controls | Present, stop, repair and retry state paths | P1 test child process trees, timeouts and provider-specific cancellation |
| Agent permissions | Amoeba advertises approval gates | Partial, hook policies and scoped tokens | P0 show which provider actions are actually intercepted |
| MCP servers | [Orca MCP documentation](https://orca.dev/docs/agents/mcp-servers) | Missing identified general MCP configuration UI | P2 add scoped server configuration, trust prompts and health checks |
| Custom providers | Orca has an extensible provider catalog | Partial, static provider definitions | P2 add capability-based adapters and user-managed CLI definitions |
| Usage and limits | Orca documents usage and rate-limit tracking | Missing identified provider usage dashboard | P1 show available usage, rate-limit errors and unknown values accurately |
| Account switching | Orca documents account switching for some providers | Missing identified account selection | P2 support provider-native account profiles without collecting raw credentials |
| Session hibernation | Orca documents agent hibernation | Missing identified resource-saving session suspension | P2 evaluate provider-native resume and explain unsupported cases |
| Context files | Amoeba pins context to files | Partial, generated briefs and project context panel | P1 support explicit file references, freshness, size limits and provenance |
| Voice input | Orca advertises dictation | Missing identified dictation | P3 optional after core workbench and accessibility |

## 4. Git, review and verification

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Worktree creation | [Orca worktrees](https://orca.dev/docs/model/worktrees) | Present, isolated branches and worktrees | P1 add branch/base selection and clear cleanup controls |
| Existing branch workflows | Orca documents creating from refs | Partial, worktrees based on project default branch | P1 support existing local/remote refs and show base freshness |
| Shared ignored files | Orca documents worktree includes | Missing identified equivalent to .worktreeinclude | P2 opt-in setup for dependencies and ignored local config |
| Worktree setup | Orca documents worktree lifecycle | Partial, Git worktree creation | P1 add trusted setup scripts, progress, cancellation and failure recovery |
| Dirty workspace protection | Safe Git workflows | Present, merge checks dirty workspace and current branch | P1 test ignored files, rename cases and concurrent changes |
| Diff review | [Orca review](https://orca.dev/docs/review/github) | Present, per-file unified diff, scope and comments | P1 add side-by-side view, navigation and binary/large-file handling |
| Verification | FORGE emphasizes independent checks | Present, diff, scope, secret patterns, criteria and configured commands | P0 bind results to exact tree and base revision |
| Check completeness | Reliable review requires explicit evidence | Partial, skipped and warning checks do not fail overall status | P0 separate passed, incomplete and failed, require explicit waivers |
| Test discovery | Real repositories use many ecosystems | Partial, package.json scripts detected | P1 detect supported ecosystems and allow safe explicit configuration |
| Acceptance criteria | FORGE supports commands, files and manual criteria | Partial, file existence or text alone does not prove behavior | P0 require evidence or signed-off manual review |
| Secret detection | FORGE scans added patch lines and hooks | Partial, regex patterns and bounded untracked reads | P1 explain limits and add robust scanning for large/binary files and failures |
| Merge approval | FORGE requires explicit confirmation | Partial, confirmed merge can include changes after verification | P0 reject stale evidence and reverify exact commit before merging |
| Repair | FORGE routes failed checks to repair | Present, bounded attempts and failure evidence | P1 verify real-provider repair and preserve all attempts |
| PR integration | Orca documents GitHub review workflows | Missing identified full PR creation, checks, review and merge integration | P1 support authenticated GitHub PR status and explicit remote actions |
| Issue tracking | Orca advertises GitHub, Linear and Jira tasks | Missing identified issue import and synchronization | P2 start with GitHub issues, then prioritize other trackers |
| Branch synchronization | Remote collaboration needs current refs | Partial, local merge only | P1 fetch, compare, rebase or merge with explicit approval and conflict recovery |
| Audit trail | FORGE exposes audit and hook history | Partial, local audit records and cloud hash-chain code | P1 define threat model and verify chains independently with durable anchors |

## 5. Collaboration and remote work

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Presence | Amoeba advertises live multiplayer presence | Present, room avatars, agent state and follow mode | P1 test reconnects, stale presence and multiple devices |
| Invitations | Amoeba documents GitHub username invitations | Partial, revocable LAN invite links and QR codes | P1 authenticated internet invitations with expiration and role management |
| Roles | Both discuss team access | Present, host, editor and viewer enforcement | P1 audit all API and WebSocket permissions under multiple identities |
| Approvals | Amoeba documents permission gates | Present, room members can approve requests | P1 record identity assurance, escalation and timeouts |
| Shared editing | Amoeba advertises live files and cursors | Missing identified collaborative text editing and cursors | P2 add only if positioning includes a shared editor |
| Shared context | Amoeba advertises a shared Brain | Partial, project context and handoff metadata | P1 durable team memory with access controls and freshness |
| Anchored comments | Shared review benefits from precise context | Present, diff and hook comments with agent mentions | P1 anchor to revision and handle moved lines |
| Internet access | Orca documents SSH and remote environments | Missing identified supported SSH workspace | P1 add authenticated remote execution or a secure relay |
| LAN access | FORGE supports explicit LAN mode | Present in host mode, guest join and QR | P1 desktop forces LAN off; provide a controlled desktop setting |
| Mobile | Orca documents iOS and Android companion apps | Partial, responsive web join and room controls | P2 assess native app need after secure remote access |
| Cloud synchronization | Amoeba offers shared sessions | Partial, optional Supabase schema and sync client | P1 default background flush is off; test durable delivery, retries and deduplication |
| Cross-device continuity | Orca documents session restoration and mobile | Partial, room state on host; no proven cross-host recovery | P1 test host loss, reconnect, event replay and device revocation |
| Notifications | Orca documents notifications | Partial, in-app needs-you banner | P2 opt-in desktop and mobile notifications with quiet hours |
| Bots | Orca documents messaging and email bots | Partial, webhook trigger source exists | P2 build authorized two-way integrations if demand warrants |
| Automation triggers | Orca documents scheduled runs and prechecks | Partial, webhook trigger source exists | P2 add authenticated triggers, deduplication and approval rules |
| Remote environments | Orca documents SSH and remote development | Missing identified managed remote environment lifecycle | P2 consider only after secure connection, secrets and recovery design |

## 6. Workbench and interface

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Workspace navigation | Orca presents agent sessions and worktrees | Present, mission, graph, conflicts, review, fleet and hooks views | P2 simplify navigation around current task and next action |
| Code editor | Orca supports code-oriented workspace surfaces | Missing identified general file editor and explorer | P1 add read-only browsing first, then safe editing and save conflicts |
| Terminal panes | Orca advertises split panes and terminal workflows | Missing full terminal emulator | P1 add PTY-backed terminal with safe lifecycle and permission boundaries |
| Layout management | Orca advertises split panes | Missing user-configurable split layout | P2 save layouts per project and session |
| File navigation | Orca documents quick open and file explorer | Missing identified general file tree and quick-open search | P1 add scoped file search with ignored-file handling |
| Browser preview | [Orca browser](https://orca.dev/docs/browser/overview) | Missing integrated browser for running local apps | P1 add guarded localhost preview and process controls |
| Browser design mode | Orca advertises browser design mode | Missing identified element inspection and feedback | P2 capture selected element context and screenshots with consent |
| Rich previews | Orca advertises file previews | Partial, code diffs and structured hook payloads | P2 add Markdown, image and structured-data previews |
| Document previews | Orca documents Markdown, HTML, Mermaid, PDF and image viewers | Missing identified general document viewer | P2 prioritize safe read-only previews and sanitize active content |
| Command palette | Desktop workflows benefit from shortcuts | Present, command palette and keyboard shortcuts | P2 audit shortcut conflicts, focus and discoverability |
| Visual design | Website and app have consistent blue branding | Present, local Windows screenshots show clear hierarchy | P2 reduce dense low-contrast secondary labels and expose empty states |
| Responsive web | Mobile companion and marketing | Present, 390px landing check had no horizontal overflow | P1 test full guest workflows across real mobile browsers |
| Accessibility | Public software needs accessible controls | Partial, semantic labels and some live regions present | P1 test keyboard-only, screen readers, contrast, zoom and reduced motion |
| Localization | Public global audience | Missing identified localization | P3 externalize strings after core flows stabilize |
| Themes | Desktop workbench customization | Missing identified theme selection | P3 offer system theme and accessible contrast options |

## 7. Security, privacy and operations

| Specification | Competitive reference | FORGE assessment | Gap and priority |
| --- | --- | --- | --- |
| Local-first data | Both emphasize local development | Present, SQLite and local worktrees | P1 document exactly what stays local and what providers receive |
| Privacy claims | Amoeba advertises zero retention | Partial, optional cloud metadata filtering and optional encryption for selected bodies | P0 avoid absolute zero-retention claims without data-flow evidence |
| Agent isolation | Worktrees isolate Git changes | Partial, worktrees are not OS sandboxes | P0 disclose filesystem/process access and add enforceable isolation options |
| Tool controls | Amoeba advertises permissions | Partial, hook decisions require provider integration; other actions can bypass hooks | P0 document coverage by provider and test denied actions |
| Credentials | Local apps handle provider and host secrets | Present, scoped agent tokens, environment allowlist and redaction | P1 audit inherited user config, filesystem access and log retention |
| Transport | Remote access needs encryption | Partial, LAN can use local HTTP; cloud URL validation supports HTTPS | P0 do not expose LAN service to the public internet without authenticated TLS |
| Access control | Team products require strong identity | Partial, role checks and token-based rooms | P1 test token expiry, revocation, replay and least privilege |
| WebSocket visibility | Shared rooms send state to connected clients | Partial, authenticated sockets receive common broadcast events | P1 verify event payloads for every role and project boundary |
| Secrets at rest | Local data can contain sensitive context | Partial, SQLite and token files on disk | P1 assess OS keychain storage, file permissions, backup and deletion |
| Audit integrity | Hook and cloud audit mechanisms exist | Partial, local audit table and separate hash-chain logic | P1 test tamper detection across restart, deletion and independent anchoring |
| Cloud authorization | Supabase migrations define RLS and functions | Partial, schema and RLS tests exist | P1 run deployed cross-tenant tests, key rotation and revocation tests |
| Cloud delivery | Optional sync client supports manual flush | Partial, queue is memory bounded and can drop oldest entries | P1 durable outbox, idempotency, backoff and visible delivery status |
| Telemetry | [Orca telemetry](https://orca.dev/docs/telemetry) documents collection controls | Missing identified product telemetry controls | P2 decide opt-in diagnostics, retention and deletion policies |
| Observability | Production support needs diagnostics | Partial, local status, hooks and verification evidence | P1 structured redacted logs, health checks and exportable diagnostics |
| Packaging security | Public installers require provenance | Partial, unsigned Windows and non-notarized macOS | P1 signed artifacts, checksums, dependency scanning and update verification |
| Extension ecosystem | Orca documents plugin catalogs and authoring | Missing identified plugin system | P3 defer until a stable extension API and permission model exist |
| Recovery | Local data and worktrees can outlive a process | Partial, SQLite persistence and stopped sessions on restart | P1 backups, migrations, interrupted merge recovery and safe cleanup |
| Administrative controls | Amoeba documents team administration | Partial, room host and invite management | P2 organization ownership, offboarding and retention controls |

## 8. Public evidence and limitations

### What ran

| Check | Result |
| --- | --- |
| TypeScript typecheck | Passed across workspaces |
| Host tests | 57 passed across 6 files |
| Production client build | Passed |
| Security scan | Failed on two generated copies of a regex definition in ignored desktop build directories. These were source-pattern false positives, not verified leaked keys. The scanner currently walks those directories. |
| Windows desktop walkthrough | Passed using the local unpacked app, including setup, Git check, project creation, mission proposal and automatic restart |
| Website walkthrough | Passed for scripted preview tabs, local installer HEAD request and 390px overflow check |
| Merge-integrity reproduction | Failed the expected safety property. A file added after verification was included in the confirmed merge. |
| Public release lookup | Zero releases; Windows latest-download URL returned HTTP 404 |
| Native macOS/Linux install | Not run; native build workflow exists, but packaging alone does not verify installation |
| Real provider sessions | Not run with authenticated external agents |
| Live hosted cloud | Not verified against a deployed project or multiple real users |
| Competitor hands-on use | Not performed; comparison uses public documentation |

### Visual review

The desktop landing page has a clear headline, download button and legible product example. The mobile capture fits the viewport and preserves the main action. The preview changes between preset states and does not execute an actual mission. The setup wizard presents three steps with a clear primary action. The workspace shows the proposed plan and next action prominently. Dense secondary text in the workspace deserves contrast and zoom testing. The screenshot walkthrough does not establish full accessibility or usability.

### Verification integrity

The verification engine records changed files and checks, and the merge method requires review status and confirmation. The merge method then commits the current worktree without verifying it matches the reviewed snapshot. In the disposable reproduction, verification saw only `app.js`; a later `outside.js` was included in the merge. Store a tree or commit identity plus the base revision and check configuration, show it in review, and reject any mismatch immediately before merge. Include concurrent changes and base movement in regression tests.

The engine treats warnings and skipped checks as non-failures. Missing commands and manual criteria can therefore coexist with an overall passed result. Introduce an incomplete state and explicit human sign-off for waivers. Ensure any verification commands that mutate the tree invalidate the result. Test empty diffs, skipped tests, failed commands, manual criteria and changed criteria.

### Dependency integrity

The scheduler treats a task in review as a satisfied dependency. A new task worktree is created from the default branch, which may not yet contain the parent. Decide whether dependencies require a merged parent or a recorded prerequisite commit. Test both the pre-merge and post-merge cases with a child that imports the parent's output.

### Distribution integrity

The desktop workflow builds Windows x64, macOS arm64 and x64, and Linux x64 packages on native runners. Tagged releases attach artifacts. The public page points to GitHub latest-release assets when a local installer is absent. CI artifacts are not equivalent to public release assets. Publish a deliberate versioned release after signing decisions and test the actual public URLs and filenames from a clean browser. Local Windows success does not prove macOS or Linux installation.

### Cloud and privacy boundaries

The optional sync client queues selected metadata and redacts recognized patterns. Background flushing defaults to disabled, and the in-memory queue can drop older entries. Optional encryption covers selected comment and handoff bodies. Review exact fields, device keys, logs, retention and provider requests before making privacy promises. Do not assume that a worktree, a redactor or a hook intercepts arbitrary process activity.

## Delivery sequence

| Stage | Deliverables | Acceptance evidence |
| --- | --- | --- |
| 1. Trust | Snapshot-bound verification, incomplete status, explicit waivers, simulator labeling, clear license | Regression tests reject post-verification edits and moved bases; no unreviewed content can merge |
| 2. Public distribution | Versioned release, public installer links, platform signing plan and native smoke tests | Fresh Windows, macOS and Linux installs complete setup and restart; every published link returns the intended artifact |
| 3. Real agents | Repository-aware planning, provider capability checks, model selection, durable history and recovery | At least two authenticated providers complete a non-demo task in different repository types |
| 4. Collaboration | Secure remote access, durable sync, authorization tests and shared context | Two independent devices join, approve and reconnect without data loss or cross-room access |
| 5. Workbench | File browsing, terminal, localhost preview and better diff review | A user can edit, run, preview and review a change without leaving the app |
| 6. Expansion | Issue integrations, scheduled runs, MCP and notifications | Each integration has permission boundaries, failure states and end-to-end tests |

## Source register

### Amoeba

- [Product website](https://useamoeba.com/) — public claims about multiplayer, context, permissions, privacy, router and demo.
- [Documentation](https://useamoeba.com/docs) — workspace, session, lane, shared context, collaboration and administration topics.
- [Demo page](https://useamoeba.com/assets/amoeba-demo.html) — JavaScript application, not interactively verified during this audit.

### Orca

- [Product website](https://orca.dev/) and [source repository](https://github.com/stablyai/orca) — public product positioning.
- [Worktrees](https://orca.dev/docs/model/worktrees), [agent sessions](https://orca.dev/docs/model/agents-sessions) and [session restore](https://orca.dev/docs/model/session-restore).
- [Orca documentation index](https://orca.dev/docs) also lists multi-repo projects, layouts, editors, usage tracking, account switching, hibernation and plugins.
- [Supported agents](https://orca.dev/docs/agents/supported) and [MCP servers](https://orca.dev/docs/agents/mcp-servers).
- [GitHub review](https://orca.dev/docs/review/github), [browser](https://orca.dev/docs/browser/overview) and [SSH](https://orca.dev/docs/ssh).
- [CLI orchestration](https://orca.dev/docs/cli/orchestration), [automations](https://orca.dev/docs/cli/automations) and [computer use](https://orca.dev/docs/cli/computer-use). The orchestration documentation describes experimental UI limitations.
- [Mobile](https://orca.dev/docs/mobile), [notifications](https://orca.dev/docs/notifications), [bots](https://orca.dev/docs/bots) and [telemetry](https://orca.dev/docs/telemetry).

### FORGE source

- [Planner](../apps/host/src/orchestration/planner.ts), [orchestration](../apps/host/src/orchestration/orchestrationService.ts) and [conflict detector](../apps/host/src/orchestration/conflictDetector.ts).
- [Verification](../apps/host/src/verification/verificationEngine.ts), [Git service](../apps/host/src/git/gitService.ts) and [security tests](../apps/host/test/git-verify-security.test.ts).
- [Providers](../apps/host/src/runtime/providers.ts), [sessions](../apps/host/src/runtime/sessionManager.ts) and [redaction](../apps/host/src/runtime/redact.ts).
- [Server](../apps/host/src/server.ts), [room manager](../apps/host/src/collab/roomManager.ts), [cloud sync](../apps/host/src/cloud/cloudSyncClient.ts) and [cloud design](CLOUD_BRAIN.md).
- [Landing page](../apps/client/src/components/LandingPage.tsx), [workspace](../apps/client/src/App.tsx), [desktop shell](../desktop/main.cjs) and [desktop workflow](../.github/workflows/windows-installer.yml).
- [Desktop walkthrough](../scripts/verify-desktop.mjs), [secret scanner](../scripts/secret-scan.mjs) and [distribution notes](DESKTOP.md).
