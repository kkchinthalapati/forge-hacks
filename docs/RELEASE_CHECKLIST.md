# FORGE Release Checklist

This checklist tracks the exact status of public distribution requirements and separates verified evidence from unverified targets.

## Verified vs unverified platforms (current checkout)

| Platform / Artifact | Exact filename | Build config | Checksum generation | Clean-machine GUI install | Signing / notarization | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Windows x64 (NSIS) | `FORGE-Setup.exe` | Configured (`desktop/builder.cjs`) | Configured (`scripts/build-desktop.mjs` + CI) | Local unpacked app walked through on dev host; fresh NSIS install not verified | **Unsigned** (SmartScreen warning expected) | Partial |
| macOS Apple silicon (DMG) | `FORGE-mac-arm64.dmg` | Configured (`macos-15` runner) | Configured (CI) | **Not verified** | **Ad-hoc signed, not notarized** | Unverified |
| macOS Intel (DMG) | `FORGE-mac-x64.dmg` | Configured (`macos-15-intel` runner) | Configured (CI) | **Not verified** | **Ad-hoc signed, not notarized** | Unverified |
| Linux x64 (AppImage) | `FORGE-linux-x86_64.AppImage` | Configured (`ubuntu-24.04` runner) | Configured (CI) | **Not verified** (FUSE fallback untested) | Unsigned | Unverified |
| Linux x64 (Debian) | `FORGE-linux-amd64.deb` | Configured (`ubuntu-24.04` runner) | Configured (CI) | App launch, Git check, host start and restart verified from the unpacked package under Xvfb (CI run 51692413299); `apt` install not verified | Unsigned | Partial |
| Source setup (`npm run dev`) | Git repo | Working | N/A | Node 24+ and Git required | N/A | Verified locally |

## Pre-release gates (must complete before public launch)

### 1. Legal & license
- [ ] Decide repository license and add `LICENSE` at repo root.
- [ ] Update `README.md` license statement so public users know exact terms.
- [ ] Confirm bundled `desktop/NODE-LICENSE.txt` matches the shipped Node.js 24+ version.

### 2. Code signing & notarization (GitHub Actions secrets)
- [ ] **Windows**: configure `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` (EV or OV Authenticode certificate) and verify SmartScreen / publisher identity on a clean Windows VM.
- [ ] **macOS**: configure `CSC_LINK`, `CSC_KEY_PASSWORD` (Developer ID Application), `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`. Verify `spctl --assess` and Gatekeeper acceptance on both Apple silicon and Intel Macs.
- [ ] Confirm `CSC_IDENTITY_AUTO_DISCOVERY` activates properly only when secrets are present.

### 3. Build, checksums & smoke checks
- [ ] Run `npm run typecheck`, `npm run build`, and `node scripts/secret-scan.mjs`.
- [ ] Run targeted trust and planner regression test suites (`apps/host/test/trust-regression.test.ts`, `apps/host/test/planner-scheduler.test.ts`, etc.).
- [ ] Trigger `.github/workflows/windows-installer.yml` via `workflow_dispatch` and confirm all 4 runners succeed.
- [ ] Confirm `SHA256SUMS.txt` validates every asset (`sha256sum -c SHA256SUMS.txt`).
- [ ] Perform clean-machine install, first-run Git check, writable data-folder test, mission creation, restart recovery, and uninstall on Windows, macOS, and Linux.

### 4. Authorized release publishing (manual action only)
- [ ] Bump `version` in `package.json` (and workspace packages if versioned together).
- [ ] Draft release notes documenting:
  - what changed,
  - signing/notarization status per platform,
  - `SHA256SUMS.txt` verification instructions,
  - known limitations (Git worktrees isolate branches, not OS processes; real provider CLI auth required).
- [ ] Push an authorized version tag (`git tag vX.Y.Z && git push origin vX.Y.Z`).
- [ ] After the `release` workflow attaches all artifacts, send `HEAD` / download verification requests to **every** public URL (`FORGE-Setup.exe`, `FORGE-mac-arm64.dmg`, `FORGE-mac-x64.dmg`, `FORGE-linux-x86_64.AppImage`, `FORGE-linux-amd64.deb`, `SHA256SUMS.txt`) and verify HTTP 200 and matching SHA-256 hashes.
- [ ] Update landing page availability text only after every linked release asset returns HTTP 200 and matches its checksum.
