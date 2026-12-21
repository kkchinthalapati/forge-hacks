import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';
type Env = Record<string, string | undefined>;

function envGet(env: Env, name: string): string | undefined {
  if (!isWindows) return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

function isRunnable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (!isWindows) accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathExts(env: Env): string[] {
  const raw = envGet(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  return raw.split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
}

function withExtensions(base: string, env: Env): string | null {
  if (!isWindows) return isRunnable(base) ? base : null;
  if (path.extname(base) && isRunnable(base)) return base;
  for (const ext of pathExts(env)) {
    if (isRunnable(base + ext)) return base + ext;
  }
  return null;
}

/** Resolves bare command names on PATH only (never cwd) so repos cannot shadow agent binaries. */
export function resolveExecutable(command: string, env: Env = process.env): string | null {
  const cmd = command.trim();
  if (!cmd || cmd.includes('\0')) return null;
  if (path.isAbsolute(cmd)) return withExtensions(cmd, env);
  const dirs = (envGet(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const hit = withExtensions(path.join(dir.replace(/^"|"$/g, ''), cmd), env);
    if (hit) return hit;
  }
  return null;
}

const NPM_SHIM_TARGET = /"%_prog%"\s+"%dp0%\\([^"%]+\.(?:js|cjs|mjs))"\s+%\*/i;
const NPM_EXE_SHIM_TARGET = /"%dp0%\\([^"%]+\.exe)"\s+%\*/i;

export function npmShimTarget(shimPath: string, env: Env = process.env): { node: string; script: string } | null {
  try {
    if (statSync(shimPath).size > 4096) return null;
    const text = readFileSync(shimPath, 'utf8');
    const match = NPM_SHIM_TARGET.exec(text);
    if (!match?.[1]) return null;
    const dir = path.dirname(shimPath);
    const script = path.resolve(dir, match[1]);
    if (path.relative(dir, script).startsWith('..') || !statSync(script).isFile()) return null;
    const local = path.join(dir, 'node.exe');
    const node = statSync(local, { throwIfNoEntry: false })?.isFile() ? local : resolveExecutable('node', env);
    return node ? { node, script } : null;
  } catch {
    return null;
  }
}

export function npmExeShimTarget(shimPath: string): string | null {
  try {
    if (statSync(shimPath).size > 4096) return null;
    const text = readFileSync(shimPath, 'utf8');
    const match = NPM_EXE_SHIM_TARGET.exec(text);
    if (!match?.[1]) return null;
    const dir = path.dirname(shimPath);
    const exe = path.resolve(dir, match[1]);
    if (path.relative(dir, exe).startsWith('..') || !statSync(exe).isFile()) return null;
    return exe;
  } catch {
    return null;
  }
}

export interface SpawnSpec {
  file: string;
  args: string[];
  shell: boolean;
  via: 'direct' | 'node' | 'cmd.exe' | 'powershell.exe';
}

export function planSpawn(resolvedPath: string, args: string[], env: Env = process.env): SpawnSpec {
  if (!isWindows) return { file: resolvedPath, args, shell: false, via: 'direct' };
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    if (ext === '.cmd') {
      const shim = npmShimTarget(resolvedPath, env);
      if (shim) return { file: shim.node, args: [shim.script, ...args], shell: false, via: 'node' };
      const exe = npmExeShimTarget(resolvedPath);
      if (exe) return { file: exe, args, shell: false, via: 'direct' };
    }
    return { file: resolvedPath, args, shell: true, via: 'cmd.exe' };
  }
  if (ext === '.ps1') {
    return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-File', resolvedPath, ...args], shell: false, via: 'powershell.exe' };
  }
  return { file: resolvedPath, args, shell: false, via: 'direct' };
}
