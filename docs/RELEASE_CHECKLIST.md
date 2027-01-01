# FORGE Release Checklist

This checklist tracks the exact status of public distribution requirements and separates verified evidence from unverified targets. **Never claim an unverified download URL is live.**

## Submission readiness

Fill these in from the final run, on the commit that is submitted. Leave **TO FILL** on anything that was not run.

| Item | Command or action | Result |
| --- | --- | --- |
| Submitted commit | `git rev-parse HEAD` | TO FILL |
| Host integrity and security changes are merged into that commit | Check `apps/host/src/git/gitService.ts` has `integrateBase` and `mergeVerified` | Yes, both present (1 Jan 2027) |
| Type check | `npm run typecheck` | Passed, 1 Jan 2027 |
| Host and client tests | `npm test` | Passed, 1 Jan 2027: 252 host (run in three shards) and 51 client. The collaboration tests were rerun after the last host change; the other host tests were not |
| Production build | `npm run build` | Passed, 1 Jan 2027 |
| Secret scan | `npm run security:scan` | Passed, 1 Jan 2027, 260 files |
| Browser walkthrough of every screen | `npm run test:e2e` | Passed on the final build, 1 Jan 2027 |
| Two-browser walkthrough | `npm run test:e2e:live` | Passed on the final build, 1 Jan 2027 |
| Fresh clone follows the README steps | Manual | TO FILL |
| Full demo rehearsed from [DEMO.md](DEMO.md) | Manual | TO FILL |
| Shared editing between two machines with `--lan` | Manual | TO FILL |
| README screenshots match the current interface | Manual | TO FILL |
| Live site and download links open | Manual | TO FILL |

Known open items:

- [ ] There is no `LICENSE` file. The README says the license is pending.
- [ ] `npm audit --omit=dev` lists 4 moderate advisories through `@fastify/static`. `npm audit fix` offers an update; it has not been applied or tested.
- [ ] Desktop installers are unsigned. See the table below for what was checked on each platform.
- [ ] Published installers may be older than the submitted source. Check their version before pointing people to them.

## Verified vs unverified platforms (current checkout)

| Platform / Artifact | Exact filename | Build config | SHA-256 manifest | Clean-machine GUI install | Signing / notarization | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Windows x64 (NSIS) | `FORGE-Setup.exe` | Configured (`desktop/builder.cjs`) | Configured (`scripts/build-desktop.mjs` + `scripts/generate-release-manifest.mjs`) | Local unpacked app walked through on dev host; fresh NSIS install not verified | **Unsigned** (SmartScreen warning expected) | Partial |
| macOS Apple silicon (DMG) | `FORGE-mac-arm64.dmg` | Configured (`macos-15` runner) | Configured (CI + manifest script) | **Not verified** | **Ad-hoc signed, not notarized** | Unverified |
| macOS Intel (DMG) | `FORGE-mac-x64.dmg` | Configured (`macos-15-intel` runner) | Configured (CI + manifest script) | **Not verified** | **Ad-hoc signed, not notarized** | Unverified |
| Linux x64 (AppImage) | `FORGE-linux-x86_64.AppImage` | Configured (`ubuntu-24.04` runner) | Configured (CI + manifest script) | **Not verified** (FUSE fallback untested) | Unsigned | Unverified |
| Linux x64 (Debian) | `FORGE-linux-amd64.deb` | Configured (`ubuntu-24.04` runner) | Configured (CI + manifest script) | App launch, Git check, host start and restart verified from the unpacked package under Xvfb (CI run 51692413299); `apt` install not verified | Unsigned | Partial |
| Source setup (`npm run dev`) | Git repo | Working | N/A | Node 24+ and Git required | N/A | Verified locally |

## Pre-release gates (must complete before public launch)

### 1. Legal & license
- [ ] Decide repository license and add `LICENSE` at repo root.
- [ ] Update `README.md` license statement so public users know exact terms.
- [ ] Confirm bundled `desktop/NODE-LICENSE.txt` matches the shipped Node.js 24+ version.

### 2. Code signing & notarization environment gates (GitHub Actions secrets)
- [ ] **Windows Authenticode**:
  - `WIN_CSC_LINK` (base64 `.pfx` certificate)
  - `WIN_CSC_KEY_PASSWORD`
  - Confirm publisher identity and SmartScreen behavior on a clean Windows VM.
- [ ] **macOS Developer ID & Notarization**:
  - `CSC_LINK` and `CSC_KEY_PASSWORD` (Developer ID Application)
  - `APPLE_ID`
  - `APPLE_APP_SPECIFIC_PASSWORD`
  - `APPLE_TEAM_ID`
  - Verify `spctl --assess --type exec --verbose` and Gatekeeper acceptance on both Apple silicon and Intel Macs.
- [ ] **CI auto-discovery guard**: confirm `CSC_IDENTITY_AUTO_DISCOVERY` activates only when `CSC_LINK` or `WIN_CSC_LINK` is configured.
- [ ] **Linux packages**: document `chmod +x` and `libfuse2` requirements for AppImage; verify `.deb` install/remove cleanly with `dpkg -i` / `apt remove`.

### 3. Packaging & SHA-256 manifest generation
- [ ] Run `npm run typecheck`, `npm run build`, and `npm run security:scan`.
- [ ] Run host test suites including `npm exec -w @forge/host vitest run test/preview-design.test.ts` and existing trust/planner regression tests.
- [ ] Build platform installers via `npm run desktop:build` on target OS runners (`.github/workflows/windows-installer.yml`).
- [ ] Generate versioned `release-manifest.json`:
  ```sh
  # Preview without writing
  node scripts/generate-release-manifest.mjs --dry-run

  # Write manifest with SHA-256 checksums (defaults all artifacts to published: false)
  node scripts/generate-release-manifest.mjs --artifacts-dir artifacts --version X.Y.Z

  # After uploading to GitHub Releases, verify every URL via HTTP HEAD (200 non-HTML)
  node scripts/generate-release-manifest.mjs \
    --artifacts-dir artifacts \
    --version X.Y.Z \
    --base-url https://github.com/kkchinthalapati/forge-hacks/releases/download/vX.Y.Z \
    --verify-urls
  ```
- [ ] Verify `SHA256SUMS.txt` matches every generated asset (`sha256sum -c SHA256SUMS.txt` or `shasum -a 256 -c SHA256SUMS.txt`).

### 4. Native install, launch, diagnostics & restart recovery smoke checks
Run on each target OS before flipping its status from **Unverified** to **Verified**:
- [ ] Clean-machine install succeeds without dev dependencies.
- [ ] First-run diagnostics (`/api/preview-design/diagnostics` / setup wizard) accurately report:
  - Node.js 24+ runtime version
  - Git CLI availability & version
  - Writable data directory probe result
  - Honest startup recovery status (`clean` / `recovered` / `degraded` / `unknown`)
- [ ] Launch binds strictly to `127.0.0.1` (`FORGE_LAN=0`).
- [ ] Mission creation, isolated worktree execution, preview browser tab persistence, and design feedback annotation work end-to-end.
- [ ] App close stops the local host process cleanly; relaunch recovers SQLite state and reports recovery status accurately.
- [ ] Uninstall removes application binaries cleanly without corrupting user repositories.

### 5. Verified-URL-only publication rule (manual action only)
- [ ] Bump `version` in `package.json` and push an authorized tag (`git tag vX.Y.Z && git push origin vX.Y.Z`).
- [ ] Draft release notes documenting signing/notarization status per platform, `SHA256SUMS.txt` verification steps, and known limitations (Git worktrees isolate branches, not OS processes).
- [ ] **Mandatory gate**: `release-manifest.json` MUST keep `published: false` for every artifact until `--verify-urls` returns HTTP 200 with a non-HTML `content-type` and matching SHA-256 checksums.
- [ ] Update landing page availability text only after every advertised download passes live verification.
