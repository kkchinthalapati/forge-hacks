import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoomManager } from './collab/roomManager.ts';
import { ForgeDb } from './db/database.ts';
import { GitService } from './git/gitService.ts';
import { OrchestrationService } from './orchestration/orchestrationService.ts';
import { SessionManager } from './runtime/sessionManager.ts';
import { ensureForgeShims } from './runtime/shims.ts';
import { createServer } from './server.ts';
import { VerificationEngine } from './verification/verificationEngine.ts';
import { OnboardingStore } from './verification/onboarding.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.FORGE_PORT ?? 4317);
const devMode = process.argv.includes('--dev');
const lanEnabled = process.argv.includes('--lan') || process.env.FORGE_LAN === '1';
const enableSimulator = process.env.FORGE_ENABLE_SIMULATOR !== '0';

function defaultDataDir(): string {
  if (process.env.FORGE_DATA_DIR) return path.resolve(process.env.FORGE_DATA_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'forge-hacks');
  }
  return path.join(os.homedir(), '.local', 'share', 'forge-hacks');
}

function loadOrCreateToken(dataDir: string): string {
  if (process.env.FORGE_TOKEN?.trim()) return process.env.FORGE_TOKEN.trim();
  const tokenFile = path.join(dataDir, 'owner.token');
  if (existsSync(tokenFile)) {
    const existing = readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  const token = randomBytes(24).toString('base64url');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

async function main() {
  const configuredOrigin = process.env.FORGE_PUBLIC_ORIGIN?.trim();
  const publicUrl = configuredOrigin ? new URL(configuredOrigin) : undefined;
  if (publicUrl && (publicUrl.protocol !== 'https:' || publicUrl.href !== `${publicUrl.origin}/`)) {
    throw new Error('FORGE_PUBLIC_ORIGIN must be an HTTPS origin without a path, credentials, query, or fragment');
  }
  const publicOrigin = publicUrl?.origin;
  const dataDir = defaultDataDir();
  mkdirSync(dataDir, { recursive: true });
  const ownerToken = loadOrCreateToken(dataDir);
  const binDir = ensureForgeShims(dataDir);
  const db = new ForgeDb(path.join(dataDir, 'forge.db'));
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const apiUrl = `http://127.0.0.1:${port}`;
  const clientDistDir = process.env.FORGE_CLIENT_DIST
    ? path.resolve(process.env.FORGE_CLIENT_DIST)
    : path.resolve(__dirname, '../../client/dist');

  const orchestration = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl,
    enableSimulator,
  });
  const roomManager = new RoomManager({ db, port, lanEnabled, publicOrigin });

  await orchestration.refreshProviders();
  const onboarding = new OnboardingStore(path.join(dataDir, 'onboarding.json'));
  const server = await createServer({
    orchestration,
    ownerToken,
    dataDir,
    clientDistDir,
    devMode,
    lanEnabled,
    port,
    allowedOrigins: publicOrigin ? [publicOrigin] : undefined,
    roomManager,
    onboarding,
  });
  const bindHost = lanEnabled ? '0.0.0.0' : '127.0.0.1';
  await server.listen({ host: bindHost, port });

  console.log(`[forge] listening on ${apiUrl} (bind: ${bindHost})`);
  console.log(`[forge] room code: ${roomManager.roomCode}`);
  if (!publicOrigin) console.log(`[forge] open: ${apiUrl}/#token=${ownerToken}`);
  if (lanEnabled) {
    const { lanUrls } = roomManager.buildUrls();
    for (const url of lanUrls) {
      console.log(`[forge] LAN: ${url}/join?code=${roomManager.roomCode}`);
    }
  }
  if (devMode) {
    const clientPort = Number(process.env.FORGE_CLIENT_PORT ?? 5173);
    console.log(`[forge] dev client: http://localhost:${clientPort}/#token=${ownerToken}`);
  }

  // One failed background job must not take down every other running agent.
  process.on('unhandledRejection', (reason) => {
    console.error('[forge] background task failed:', reason);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    orchestration.previews.stopAll();
    roomManager.close();
    await orchestration.closeAndWait(3000);
    await server.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[forge] fatal startup error:', err);
  process.exit(1);
});
