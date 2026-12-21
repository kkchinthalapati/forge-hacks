import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_PATH = fileURLToPath(new URL('../agents/cli.mjs', import.meta.url));

/** Creates `forge` / `forge.cmd` shims inside `<dataDir>/bin` for agent PATH injection. */
export function ensureForgeShims(dataDir: string): string {
  const binDir = path.join(dataDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const nodeExe = process.execPath;

  const cmdShim = `@echo off\r\n"${nodeExe}" "${CLI_PATH}" %*\r\n`;
  writeFileSync(path.join(binDir, 'forge.cmd'), cmdShim, 'utf8');

  const shShim = `#!/bin/sh\nexec "${nodeExe}" "${CLI_PATH}" "$@"\n`;
  const shPath = path.join(binDir, 'forge');
  writeFileSync(shPath, shShim, 'utf8');
  try {
    chmodSync(shPath, 0o755);
  } catch {
    // chmod is a no-op on Windows
  }
  return binDir;
}
