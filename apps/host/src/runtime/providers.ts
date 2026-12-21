import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderInfo } from '@forge/protocol';
import { resolveExecutable } from './resolveExecutable.ts';

export interface ProviderDef {
  id: string;
  name: string;
  command: string;
  kind: 'cli' | 'simulator';
  installHint: string;
  supportsBriefArg: boolean;
  briefArgs?: (prompt: string) => string[];
}

const SIMULATOR_SCRIPT = fileURLToPath(new URL('../agents/simulator.mjs', import.meta.url));

/**
 * Curated, verified provider set. No permission-bypass or auto-approve flags
 * are ever injected into any real CLI provider.
 */
export const PROVIDERS: ProviderDef[] = [
  {
    id: 'simulator',
    name: 'Local Simulator (Demo)',
    command: process.execPath,
    kind: 'simulator',
    installHint: 'Built-in deterministic agent runner for offline demos and CI verification.',
    supportsBriefArg: true,
    briefArgs: (prompt) => [SIMULATOR_SCRIPT, prompt],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    kind: 'cli',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    supportsBriefArg: true,
    briefArgs: (prompt) => [prompt],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    command: 'codex',
    kind: 'cli',
    installHint: 'npm install -g @openai/codex',
    supportsBriefArg: true,
    briefArgs: (prompt) => [prompt],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    kind: 'cli',
    installHint: 'npm install -g @google/gemini-cli',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['--prompt-interactive', prompt],
  },
  {
    id: 'agy',
    name: 'Google Antigravity',
    command: 'agy',
    kind: 'cli',
    installHint: 'Install the Antigravity CLI and ensure `agy` is on PATH.',
    supportsBriefArg: false,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    kind: 'cli',
    installHint: 'npm install -g @github/copilot',
    supportsBriefArg: false,
  },
];

export function findProvider(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function simulatorScriptPath(): string {
  return path.resolve(SIMULATOR_SCRIPT);
}

function probeVersion(resolvedPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const ext = path.extname(resolvedPath).toLowerCase();
    const isWinCmd = process.platform === 'win32' && (ext === '.cmd' || ext === '.bat');
    const file = isWinCmd ? 'cmd.exe' : resolvedPath;
    const args = isWinCmd ? ['/d', '/s', '/c', `"${resolvedPath}" --version`] : ['--version'];
    execFile(file, args, { timeout: 3000, windowsHide: true, windowsVerbatimArguments: isWinCmd }, (err, stdout) => {
      if (err) return resolve(null);
      const first = String(stdout).split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null;
      resolve(first ? first.slice(0, 64) : null);
    });
  });
}

export async function discoverProviders(enableSimulator = true): Promise<ProviderInfo[]> {
  const list = PROVIDERS.filter((p) => p.kind === 'cli' || enableSimulator);
  return Promise.all(
    list.map(async (p): Promise<ProviderInfo> => {
      if (p.kind === 'simulator') {
        return {
          id: p.id,
          name: p.name,
          command: 'node simulator.mjs',
          installed: true,
          resolvedPath: SIMULATOR_SCRIPT,
          version: 'builtin',
          kind: 'simulator',
          installHint: p.installHint,
          supportsBriefArg: true,
        };
      }
      const resolvedPath = resolveExecutable(p.command);
      const version = resolvedPath ? await probeVersion(resolvedPath) : null;
      return {
        id: p.id,
        name: p.name,
        command: p.command,
        installed: Boolean(resolvedPath),
        resolvedPath,
        version,
        kind: p.kind,
        installHint: p.installHint,
        supportsBriefArg: p.supportsBriefArg,
      };
    }),
  );
}
