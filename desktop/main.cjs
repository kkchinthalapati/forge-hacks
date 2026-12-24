const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { spawn, execFile } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');

if (process.platform !== 'win32') {
  process.env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter);
}

let window, host, launching = false, workspaceOrigin = '';
const settingsFile = () => path.join(app.getPath('userData'), 'setup.json');
const bundle = () => app.isPackaged ? path.join(process.resourcesPath, 'forge-bundle') : path.join(__dirname, '../.desktop-build/resources');
const defaultData = () => path.join(app.getPath('userData'), 'workspace-data');
function settings() {
  try { return JSON.parse(readFileSync(settingsFile(), 'utf8')); } catch { return null; }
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
  return new Promise((resolve) => execFile('git', ['--version'], { windowsHide: true, timeout: 5000 }, (error, stdout) =>
    resolve({ available: !error, version: error ? '' : stdout.trim() })));
}
async function launch(dataDir) {
  if (launching || host) throw new Error('The workspace is already starting.');
  launching = true;
  try {
    mkdirSync(dataDir, { recursive: true });
    const savedPort = settings()?.port;
    const port = await freePort(Number.isInteger(savedPort) && savedPort > 1024 && savedPort < 65536 ? savedPort : 0);
    const origin = `http://127.0.0.1:${port}`;
    const root = bundle();
    const child = spawn(path.join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'), [path.join(root, 'forge/apps/host/src/main.ts')], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORGE_TOKEN: '', FORGE_PORT: String(port), FORGE_DATA_DIR: dataDir, FORGE_LAN: '0' },
    });
    host = child;
    let failure = '';
    child.stderr.on('data', (data) => { failure = (failure + data.toString()).slice(-2000); });
    child.stdout.resume();
    child.on('error', (err) => { failure = err.message; });
    child.on('exit', () => { if (host === child) host = null; });
    let ready = false;
    for (let i = 0; i < 150 && host === child && !failure; i++) {
      try {
        const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(500) });
        const body = await response.json();
        if (response.ok && body.service === 'forge-hacks' && existsSync(path.join(dataDir, 'owner.token'))) { ready = true; break; }
      } catch { /* Host is still starting. */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!ready) throw new Error(failure || 'The local workspace could not start. Check the data folder and try again.');
    const token = readFileSync(path.join(dataDir, 'owner.token'), 'utf8').trim();
    workspaceOrigin = origin;
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(settingsFile(), JSON.stringify({ dataDir, port }), 'utf8');
    await window.loadURL(`${origin}/workspace#token=${encodeURIComponent(token)}`);
  } catch (error) {
    if (host) { host.kill(); host = null; }
    throw error;
  } finally { launching = false; }
}
// IPC is restricted to the bundled setup document, including on Windows file URLs.
function requireSetup(event) {
  const { pathToFileURL } = require('node:url');
  if (event.sender !== window?.webContents || event.senderFrame?.url !== pathToFileURL(path.join(__dirname, 'setup.html')).href) throw new Error('Invalid setup request.');
}
ipcMain.handle('setup:status', async (event) => { requireSetup(event); return { git: await gitStatus(), dataDir: settings()?.dataDir || defaultData() }; });
ipcMain.handle('setup:folder', async (event) => {
  requireSetup(event);
  const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('setup:start', async (event, dir) => {
  requireSetup(event);
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.length > 1000) throw new Error('Choose an absolute data folder.');
  const git = await gitStatus();
  if (!git.available) throw new Error('Install Git for your operating system, then check again.');
  await launch(dir);
});

function createWindow() {
  window = new BrowserWindow({ width: 1320, height: 850, minWidth: 760, minHeight: 560, icon: path.join(__dirname, 'icon.png'), backgroundColor: '#10131b',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!workspaceOrigin || new URL(url).origin !== workspaceOrigin) event.preventDefault();
  });
  window.loadFile(path.join(__dirname, 'setup.html')).then(async () => {
    const saved = settings();
    if (saved?.dataDir && path.isAbsolute(saved.dataDir)) {
      try { await launch(saved.dataDir); }
      catch (error) { window.webContents.send('setup:startup-error', error.message); }
    }
  });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { if (host) host.kill(); });
}
