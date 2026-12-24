const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { spawn, execFile } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');

if (process.platform !== 'win32') {
  process.env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter);
}

let window, host, launching = false, workspaceOrigin = '';
const settingsFile = () => path.join(app.getPath('userData'), 'setup.json');
const bundle = () => (app.isPackaged ? path.join(process.resourcesPath, 'forge-bundle') : path.join(__dirname, '../.desktop-build/resources'));
const defaultData = () => path.join(app.getPath('userData'), 'workspace-data');

function settings() {
  try {
    return JSON.parse(readFileSync(settingsFile(), 'utf8'));
  } catch {
    return null;
  }
}

function gitInstallHint() {
  if (process.platform === 'win32') return 'winget install --id Git.Git -e --source winget  (or download from https://git-scm.com/download/win)';
  if (process.platform === 'darwin') return 'xcode-select --install  (or brew install git)';
  return 'sudo apt install git  (or use your distribution package manager)';
}

function checkDataDirWritable(dir) {
  if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir) || dir.length > 1000) {
    return { writable: false, error: 'Choose a valid absolute directory path.' };
  }
  const probe = path.join(dir, `.forge-write-test-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, 'ok', 'utf8');
    unlinkSync(probe);
    return { writable: true, error: '' };
  } catch (err) {
    try {
      if (existsSync(probe)) unlinkSync(probe);
    } catch {
      /* ignore cleanup error */
    }
    return { writable: false, error: err && err.message ? err.message : 'Folder is not writable.' };
  }
}

function freePort(preferred = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => {
      if (preferred && error.code === 'EADDRINUSE') resolve(freePort());
      else reject(error);
    });
    server.listen(preferred, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function gitStatus() {
  return new Promise((resolve) =>
    execFile('git', ['--version'], { windowsHide: true, timeout: 5000 }, (error, stdout) =>
      resolve({
        available: !error,
        version: error ? '' : stdout.trim(),
        installHint: gitInstallHint(),
        platform: process.platform,
      }),
    ),
  );
}

class StartupError extends Error {
  constructor(kind, message, { logTail = '', dataDir = '' } = {}) {
    super(message);
    this.kind = kind;
    this.logTail = logTail;
    this.dataDir = dataDir;
  }
}

async function launch(dataDir) {
  if (launching || host) throw new StartupError('host-failed', 'The workspace is already starting.', { dataDir });
  const writeCheck = checkDataDirWritable(dataDir);
  if (!writeCheck.writable) {
    throw new StartupError('dir-unwritable', `Cannot write to "${dataDir}": ${writeCheck.error}`, { dataDir });
  }
  launching = true;
  let logTail = '';
  const appendLog = (chunk) => {
    logTail = (logTail + String(chunk)).slice(-4000);
  };
  try {
    const savedPort = settings()?.port;
    const port = await freePort(Number.isInteger(savedPort) && savedPort > 1024 && savedPort < 65536 ? savedPort : 0);
    const origin = `http://127.0.0.1:${port}`;
    const root = bundle();
    const runtimeBin = path.join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const hostEntry = path.join(root, 'forge/apps/host/src/main.ts');
    if (!existsSync(runtimeBin)) {
      throw new StartupError('host-failed', `Bundled Node.js runtime not found at ${runtimeBin}.`, { dataDir });
    }
    if (!existsSync(hostEntry)) {
      throw new StartupError('host-failed', `Bundled host entry not found at ${hostEntry}.`, { dataDir });
    }

    const child = spawn(runtimeBin, [hostEntry], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORGE_TOKEN: '', FORGE_PORT: String(port), FORGE_DATA_DIR: dataDir, FORGE_LAN: '0' },
    });
    host = child;
    let spawnErr = '';
    child.stderr.on('data', appendLog);
    child.stdout.on('data', appendLog);
    child.on('error', (err) => {
      spawnErr = err.message;
      appendLog(`\n[spawn error] ${err.message}\n`);
    });
    child.on('exit', (code, signal) => {
      appendLog(`\n[host exited] code=${code ?? 'null'} signal=${signal ?? 'null'}\n`);
      if (host === child) host = null;
    });

    let ready = false;
    for (let i = 0; i < 150 && host === child && !spawnErr; i++) {
      try {
        const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(500) });
        const body = await response.json();
        if (response.ok && body.service === 'forge-hacks' && existsSync(path.join(dataDir, 'owner.token'))) {
          ready = true;
          break;
        }
      } catch {
        /* Host is still starting. */
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!ready) {
      throw new StartupError(
        'host-failed',
        spawnErr || 'The local FORGE host did not become ready in time. Inspect the diagnostic log below, then retry or pick another data folder.',
        { logTail, dataDir },
      );
    }

    const token = readFileSync(path.join(dataDir, 'owner.token'), 'utf8').trim();
    workspaceOrigin = origin;
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(settingsFile(), JSON.stringify({ dataDir, port }), 'utf8');
    await window.loadURL(`${origin}/workspace#token=${encodeURIComponent(token)}`);
  } catch (error) {
    if (host) {
      host.kill();
      host = null;
    }
    if (error instanceof StartupError) throw error;
    throw new StartupError('host-failed', error?.message || 'Unexpected startup failure.', { logTail, dataDir });
  } finally {
    launching = false;
  }
}

function serializeError(error) {
  if (error instanceof StartupError) {
    return { kind: error.kind, message: error.message, logTail: error.logTail, dataDir: error.dataDir };
  }
  return { kind: 'host-failed', message: error?.message || String(error), logTail: '', dataDir: '' };
}

// IPC is restricted to the bundled setup document, including on Windows file URLs.
function requireSetup(event) {
  const { pathToFileURL } = require('node:url');
  if (event.sender !== window?.webContents || event.senderFrame?.url !== pathToFileURL(path.join(__dirname, 'setup.html')).href) {
    throw new Error('Invalid setup request.');
  }
}

ipcMain.handle('setup:status', async (event) => {
  requireSetup(event);
  const dataDir = settings()?.dataDir || defaultData();
  const dirCheck = checkDataDirWritable(dataDir);
  return {
    git: await gitStatus(),
    dataDir,
    dataDirWritable: dirCheck.writable,
    dataDirError: dirCheck.error,
    platform: process.platform,
    version: app.getVersion(),
  };
});

ipcMain.handle('setup:folder', async (event) => {
  requireSetup(event);
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('setup:start', async (event, dir) => {
  requireSetup(event);
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.length > 1000) {
    throw new Error(JSON.stringify({ kind: 'dir-unwritable', message: 'Choose an absolute data folder path.', logTail: '', dataDir: String(dir || '') }));
  }
  const git = await gitStatus();
  if (!git.available) {
    throw new Error(
      JSON.stringify({
        kind: 'git-missing',
        message: `Git was not found. Install Git (${git.installHint}), then check again.`,
        logTail: '',
        dataDir: dir,
      }),
    );
  }
  try {
    await launch(dir);
  } catch (err) {
    throw new Error(JSON.stringify(serializeError(err)));
  }
});

function createWindow() {
  window = new BrowserWindow({
    width: 1320,
    height: 850,
    minWidth: 760,
    minHeight: 560,
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#10131b',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!workspaceOrigin || new URL(url).origin !== workspaceOrigin) event.preventDefault();
  });
  window.loadFile(path.join(__dirname, 'setup.html')).then(async () => {
    const saved = settings();
    if (saved?.dataDir && path.isAbsolute(saved.dataDir)) {
      try {
        await launch(saved.dataDir);
      } catch (error) {
        window.webContents.send('setup:startup-error', serializeError(error));
      }
    }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    if (host) host.kill();
  });
}
