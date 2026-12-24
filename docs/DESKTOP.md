# Desktop distribution

Build on the target operating system with Node.js 24 or newer and Git installed. Windows x64 produces an NSIS installer, macOS produces a DMG for the current architecture, and Linux produces an AppImage and Debian package.

```sh
npm ci
node node_modules/electron/install.js
npm run desktop:build
```

Packages are written to `artifacts/`. The Windows build also copies `FORGE-Setup.exe` to the client `dist/downloads` and public directories. Deploy the client `dist` directory to a static web host to serve the website and Windows installer together. The website links to the latest GitHub release for other platforms and for Windows when no local installer exists.

Packages include the Node runtime. Git remains a prerequisite for worktrees. On first launch, FORGE checks Git and asks where to store workspace data. Subsequent launches start the local host automatically. Closing the app stops the host. Linux AppImages may require executable permission and FUSE.

Windows builds are unsigned and may trigger SmartScreen. macOS builds use ad hoc signing and are not notarized. Configure trusted signing and macOS notarization before distributing widely.

The desktop GitHub Actions workflow builds Windows, macOS Apple silicon, macOS Intel and Linux x64 packages on native runners. Manual runs upload artifacts. Pushing a `v*` tag also attaches packages to a GitHub release. Publishing requires repository access and a deliberate release action.

To run the desktop shell from source, use `npm run desktop:dev`. To verify the website and unpacked desktop app after a build, run `node scripts/verify-desktop.mjs`. The verification script uses Microsoft Edge and writes screenshots under `artifacts/screenshots`.
