# Desktop distribution

Build on the target operating system with Node.js 24 or newer and Git installed:

- **Windows x64** produces `artifacts/FORGE-Setup.exe` (NSIS installer).
- **macOS** produces `artifacts/FORGE-mac-arm64.dmg` (Apple silicon) or `artifacts/FORGE-mac-x64.dmg` (Intel).
- **Linux x64** produces `artifacts/FORGE-linux-x86_64.AppImage` and `artifacts/FORGE-linux-amd64.deb`.

Every build also emits `artifacts/SHA256SUMS.txt` and a platform-scoped `artifacts/SHA256SUMS-<platform>-<arch>.txt`.

```sh
npm ci
node node_modules/electron/install.js
npm run desktop:build
```

On Windows, `scripts/build-desktop.mjs` also copies `FORGE-Setup.exe`, `SHA256SUMS.txt`, and `release-manifest.json` (version, size, SHA-256, signing flag) into `apps/client/public/downloads/` and `apps/client/dist/downloads/`. Deploy `apps/client/dist/` to serve the website and local Windows installer together. When no local installer is present, the landing page displays an explicit platform chooser with pre-release/unverified status and source-setup commands instead of presenting an unverified remote URL as ready.

## Runtime prerequisites and startup recovery

Packages bundle their own Node.js 24+ runtime (`runtime/node` or `runtime/node.exe`). Git remains a host prerequisite for worktrees and snapshot-bound verification.

On first launch, FORGE runs a three-step setup wizard:
1. Welcome
2. Requirements (checks `git --version`, shows OS-specific install commands and a **Check again** button if missing)
3. Workspace folder (validates that the chosen directory is absolute and writable by writing/removing a probe file)

Subsequent launches start the local host automatically on `127.0.0.1` (`FORGE_LAN=0`). If startup fails (missing Git, unwritable data folder, or host startup crash), FORGE shows a startup recovery screen with the captured diagnostic log tail and **Retry startup**, **Change data folder**, **Check Git**, and **Quit** actions. Closing the app stops the local host.

## Signing and notarization status

- **Windows**: unsigned by default (may trigger SmartScreen). Configure `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` (or `CSC_LINK` / `CSC_KEY_PASSWORD`) in GitHub Actions secrets to enable signing.
- **macOS**: ad-hoc signed (`identity: '-'`) and **not notarized** by default. Configure `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID` before public distribution.
- **Linux**: AppImages may require `chmod +x` and FUSE (`libfuse2`). Test `.deb` installation on target Ubuntu/Debian versions.

## CI workflow and release checklist

`.github/workflows/windows-installer.yml` builds all four platform targets on native runners, verifies non-empty artifacts against `SHA256SUMS-*.txt`, runs non-GUI package smoke checks (`hdiutil verify`, `dpkg-deb --info`, PE `MZ` header), and uploads packages plus checksums. Pushing a `v*` tag merges all checksums into `SHA256SUMS.txt` and attaches them to the GitHub Release.

See [RELEASE_CHECKLIST.md](RELEASE_CHECKLIST.md) for the full list of verified vs unverified targets and required pre-launch gates.

## Local verification

To run the desktop shell from source:

```sh
npm run desktop:dev
```

To verify the website, mobile layout (390px), and unpacked Windows desktop app after building:

```sh
node scripts/verify-desktop.mjs
```
