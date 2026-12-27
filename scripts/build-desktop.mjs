import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, '.desktop-build/resources');
const host = path.join(stage, 'forge/apps/host');
const artifactsDir = path.join(root, 'artifacts');

const run = (file, args, cwd = root) => {
  const result = spawnSync(file, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' && file.endsWith('.cmd') });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${file} exited with ${result.status}`);
};

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function expectedArtifactsFor(platform, arch) {
  if (platform === 'win32') return ['FORGE-Setup.exe'];
  if (platform === 'darwin') return [`FORGE-mac-${arch}.dmg`];
  if (platform === 'linux') return ['FORGE-linux-x86_64.AppImage', 'FORGE-linux-amd64.deb'];
  return [];
}

if (!['win32', 'darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch) || Number(process.versions.node.split('.')[0]) < 24) {
  throw new Error('Build on Windows, macOS or Linux with Node.js 24+ (x64 or arm64).');
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version || '0.1.0';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

run(npm, ['run', 'build']);
rmSync(stage, { recursive: true, force: true });
mkdirSync(host, { recursive: true });
cpSync(path.join(root, 'apps/host/src'), path.join(host, 'src'), { recursive: true });
cpSync(path.join(root, 'packages/protocol/package.json'), path.join(stage, 'forge/packages/protocol/package.json'));
cpSync(path.join(root, 'packages/protocol/src'), path.join(stage, 'forge/packages/protocol/src'), { recursive: true });
cpSync(path.join(root, 'apps/client/dist'), path.join(stage, 'forge/apps/client/dist'), {
  recursive: true,
  filter: (source) => !source.includes(`${path.sep}downloads`),
});
const { dependencies } = JSON.parse(readFileSync(path.join(root, 'apps/host/package.json'), 'utf8'));
writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: 'forge-desktop-host', private: true, type: 'module', dependencies }));
run(npm, ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock', '--workspaces=false'], host);
mkdirSync(path.join(stage, 'runtime'), { recursive: true });
const runtime = path.join(stage, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
cpSync(process.execPath, runtime);
if (process.platform !== 'win32') chmodSync(runtime, 0o755);
const license = path.join(root, 'desktop/NODE-LICENSE.txt');
if (!existsSync(license)) throw new Error('Missing bundled Node.js license.');
cpSync(license, path.join(stage, 'runtime/NODE-LICENSE.txt'));

if (process.argv.includes('--run')) {
  run(process.execPath, ['node_modules/electron/cli.js', 'desktop'], root);
  process.exit(0);
}

const targets =
  process.platform === 'win32'
    ? ['--win', 'nsis']
    : process.platform === 'darwin'
      ? ['--mac', 'dmg']
      : ['--linux', 'AppImage', 'deb'];
// Strip empty signing env vars so electron-builder cleanly uses ad-hoc/unsigned builds when CI secrets are unset.
const builderEnv = { ...process.env };
for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']) {
  if (!builderEnv[key] || !builderEnv[key].trim()) delete builderEnv[key];
}
const runBuilder = (file, args, cwd = root) => {
  const result = spawnSync(file, args, { cwd, env: builderEnv, stdio: 'inherit', shell: process.platform === 'win32' && file.endsWith('.cmd') });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${file} exited with ${result.status}`);
};
runBuilder(process.execPath, ['node_modules/electron-builder/cli.js', '--config', 'desktop/builder.cjs', ...targets, `--${process.arch}`, '--publish', 'never']);

const expected = expectedArtifactsFor(process.platform, process.arch);
const entries = [];
for (const filename of expected) {
  const fullPath = path.join(artifactsDir, filename);
  if (!existsSync(fullPath)) throw new Error(`Expected artifact was not produced: ${filename}`);
  const sizeBytes = statSync(fullPath).size;
  if (sizeBytes === 0) throw new Error(`Artifact is empty: ${filename}`);
  entries.push({ filename, sizeBytes, sha256: sha256File(fullPath) });
}

const sumsContent = entries.map((e) => `${e.sha256}  ${e.filename}`).join('\n') + '\n';
const sumsFile = path.join(artifactsDir, 'SHA256SUMS.txt');
const platformSumsFile = path.join(artifactsDir, `SHA256SUMS-${process.platform}-${process.arch}.txt`);
writeFileSync(sumsFile, sumsContent, 'utf8');
writeFileSync(platformSumsFile, sumsContent, 'utf8');

console.log(`Generated checksums (${version}):\n${sumsContent.trim()}`);

if (process.platform !== 'win32') {
  console.log('Packages ready in artifacts/.');
  process.exit(0);
}

const installerEntry = entries.find((e) => e.filename === 'FORGE-Setup.exe');
if (!installerEntry) throw new Error('Installer was not produced.');
const installer = path.join(artifactsDir, installerEntry.filename);
const manifest = {
  version,
  platform: 'win32',
  arch: process.arch,
  signed: Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK),
  builtAt: new Date().toISOString(),
  assets: entries.map((e) => ({
    filename: e.filename,
    url: `/downloads/${e.filename}`,
    sizeBytes: e.sizeBytes,
    sha256: e.sha256,
  })),
};

for (const dir of ['apps/client/public/downloads', 'apps/client/dist/downloads']) {
  const targetDir = path.join(root, dir);
  mkdirSync(targetDir, { recursive: true });
  cpSync(installer, path.join(targetDir, 'FORGE-Setup.exe'));
  writeFileSync(path.join(targetDir, 'SHA256SUMS.txt'), sumsContent, 'utf8');
  writeFileSync(path.join(targetDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}
console.log(`Installer ready: ${installer}`);
