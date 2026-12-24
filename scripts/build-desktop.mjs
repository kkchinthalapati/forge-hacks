import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, '.desktop-build/resources');
const host = path.join(stage, 'forge/apps/host');
const run = (file, args, cwd = root) => {
  const result = spawnSync(file, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' && file.endsWith('.cmd') });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${file} exited with ${result.status}`);
};
if (!['win32', 'darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch) || Number(process.versions.node.split('.')[0]) < 24) {
  throw new Error('Build on Windows, macOS or Linux with Node.js 24+ (x64 or arm64).');
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
run(npm, ['run', 'build']);
rmSync(stage, { recursive: true, force: true });
mkdirSync(host, { recursive: true });
cpSync(path.join(root, 'apps/host/src'), path.join(host, 'src'), { recursive: true });
cpSync(path.join(root, 'apps/client/dist'), path.join(stage, 'forge/apps/client/dist'), {
  recursive: true, filter: (source) => !source.includes(`${path.sep}downloads`),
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
} else {
  const targets = process.platform === 'win32' ? ['--win', 'nsis'] : process.platform === 'darwin' ? ['--mac', 'dmg'] : ['--linux', 'AppImage', 'deb'];
  run(process.execPath, ['node_modules/electron-builder/cli.js', '--config', 'desktop/builder.cjs', ...targets, `--${process.arch}`, '--publish', 'never']);
  if (process.platform !== 'win32') {
    console.log('Packages ready in artifacts/.');
    process.exit(0);
  }
  const installer = path.join(root, 'artifacts/FORGE-Setup.exe');
  if (!existsSync(installer)) throw new Error('Installer was not produced.');
  for (const dir of ['apps/client/public/downloads', 'apps/client/dist/downloads']) {
    mkdirSync(path.join(root, dir), { recursive: true });
    cpSync(installer, path.join(root, dir, 'FORGE-Setup.exe'));
  }
  console.log(`Installer ready: ${installer}`);
}
