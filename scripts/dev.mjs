import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';

const host = spawn(npm, ['run', 'dev:host'], { stdio: 'inherit', shell: isWin });
const client = spawn(npm, ['run', 'dev:client'], { stdio: 'inherit', shell: isWin });

const shutdown = () => {
  try { host.kill(); } catch {}
  try { client.kill(); } catch {}
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
host.on('exit', (code) => { if (code) console.error(`[dev] host exited with code ${code}`); });
client.on('exit', (code) => { if (code) console.error(`[dev] client exited with code ${code}`); });
