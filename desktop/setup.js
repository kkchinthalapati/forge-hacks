const content = document.querySelector('#content');
const errorEl = document.querySelector('#error');
const nextBtn = document.querySelector('#next');
const backBtn = document.querySelector('#back');
const footer = document.querySelector('footer');
const versionEl = document.querySelector('#app-version');

let step = 0;
let status = null;
let dir = '';
let recovery = null;
let busy = false;

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'onClick') node.addEventListener('click', v);
    else if (k === 'htmlFor') node.htmlFor = v;
    else if (v !== undefined && v !== null) node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function parseStartupError(raw) {
  if (raw && typeof raw === 'object') {
    return {
      kind: raw.kind || 'host-failed',
      message: raw.message || 'The local workspace could not start.',
      logTail: raw.logTail || '',
      dataDir: raw.dataDir || dir,
    };
  }
  const text = String(raw || 'The local workspace could not start.');
  // Strip Electron IPC prefix if present
  const cleaned = text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && parsed.message) {
      return {
        kind: parsed.kind || 'host-failed',
        message: parsed.message,
        logTail: parsed.logTail || '',
        dataDir: parsed.dataDir || dir,
      };
    }
  } catch {
    /* plain text fallback */
  }
  return { kind: 'host-failed', message: cleaned, logTail: '', dataDir: dir };
}

function defaultGitHint() {
  const ua = navigator.userAgent || '';
  if (/win/i.test(ua)) return 'winget install --id Git.Git -e --source winget  (or download from https://git-scm.com/download/win)';
  if (/mac/i.test(ua)) return 'xcode-select --install  (or brew install git)';
  return 'sudo apt install git  (or use your distribution package manager)';
}

function renderRecovery() {
  footer.hidden = true;
  errorEl.textContent = '';
  document.querySelectorAll('#steps li').forEach((item) => item.removeAttribute('aria-current'));

  const titleText =
    recovery.kind === 'git-missing'
      ? 'Git is required to start FORGE'
      : recovery.kind === 'dir-unwritable'
        ? 'Data folder is not writable'
        : 'FORGE could not start';

  const body = el('div', { className: 'recovery' }, [
    el('div', { className: 'badge bad', text: 'Startup recovery' }),
    el('h1', { text: titleText }),
    el('p', { text: recovery.message }),
  ]);

  if (recovery.kind === 'git-missing') {
    body.appendChild(
      el('div', { className: 'hint-box' }, [
        el('strong', { text: 'Install Git for your system, then restart or check again:' }),
        el('code', { text: status?.git?.installHint || defaultGitHint() }),
      ]),
    );
  }

  if (recovery.dataDir && recovery.kind !== 'git-missing') {
    body.appendChild(
      el('p', { className: 'meta-line' }, [
        'Folder: ',
        el('code', { text: recovery.dataDir }),
      ]),
    );
  }

  if (recovery.logTail) {
    const details = el('details', { className: 'log-details', open: '' }, [
      el('summary', { text: 'Diagnostic log tail' }),
      el('pre', { className: 'log-tail', text: recovery.logTail }),
    ]);
    body.appendChild(details);
  }

  const retryBtn = el('button', {
    type: 'button',
    className: 'primary',
    text: busy ? 'Retrying…' : 'Retry startup',
    onClick: () => startWorkspace(recovery.dataDir || dir),
  });
  retryBtn.disabled = busy;

  const actions = el('div', { className: 'recovery-actions' }, [
    retryBtn,
    el('button', {
      type: 'button',
      text: 'Change data folder',
      onClick: () => {
        if (recovery.dataDir) dir = recovery.dataDir;
        recovery = null;
        step = 2;
        render();
      },
    }),
    el('button', {
      type: 'button',
      text: 'Check Git',
      onClick: () => {
        recovery = null;
        step = 1;
        refresh();
      },
    }),
    el('button', {
      type: 'button',
      className: 'ghost',
      text: 'Quit',
      onClick: () => window.close(),
    }),
  ]);

  body.appendChild(actions);
  content.replaceChildren(body);
}

function render() {
  if (recovery) {
    renderRecovery();
    return;
  }

  footer.hidden = false;
  document.querySelectorAll('#steps li').forEach((item, index) => {
    if (index === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });

  if (status?.version && versionEl) {
    versionEl.textContent = `· v${status.version}`;
  }

  errorEl.textContent = '';
  backBtn.hidden = step === 0;
  backBtn.disabled = busy;
  nextBtn.textContent = busy && step === 2 ? 'Starting…' : step === 2 ? 'Start FORGE' : 'Continue';
  nextBtn.disabled = busy || (step === 1 && !status?.git?.available);

  if (step === 0) {
    content.replaceChildren(
      el('div', {}, [
        el('h1', { text: 'Welcome to FORGE' }),
        el('p', { text: 'Set up your local-first development workspace. Your repositories, database, and worktrees stay on this computer.' }),
        el('p', { text: 'The desktop app bundles its own Node.js runtime. Git is required for isolated worktrees.' }),
      ]),
    );
  } else if (step === 1) {
    const gitOk = Boolean(status?.git?.available);
    const checkBox = el('div', { className: gitOk ? 'check ok' : 'check bad' }, [
      el('strong', { text: gitOk ? `Git detected · ${status.git.version}` : 'Git was not found on PATH' }),
    ]);

    const nodes = [
      el('h1', { text: 'Check requirements' }),
      el('p', { text: 'FORGE uses Git to create isolated worktrees and verify snapshot digests before merging.' }),
      checkBox,
    ];

    if (!gitOk) {
      nodes.push(
        el('div', { className: 'hint-box' }, [
          el('strong', { text: 'Install Git, then click Check again:' }),
          el('code', { text: status?.git?.installHint || defaultGitHint() }),
        ]),
      );
    }

    const recheck = el('button', {
      type: 'button',
      text: 'Check again',
      className: 'inline-btn',
      onClick: refresh,
    });
    nodes.push(el('p', {}, [recheck]));
    content.replaceChildren(el('div', {}, nodes));
  } else if (step === 2) {
    const input = el('input', { id: 'dir', value: dir, spellcheck: 'false', placeholder: 'Select a writable folder…' });
    input.value = dir;
    input.addEventListener('input', () => {
      dir = input.value;
      errorEl.textContent = '';
    });

    const browse = el('button', {
      type: 'button',
      text: 'Browse folders',
      onClick: async () => {
        try {
          const selected = await window.forgeSetup.folder();
          if (selected) {
            dir = selected;
            input.value = dir;
            errorEl.textContent = '';
          }
        } catch (err) {
          errorEl.textContent = parseStartupError(err).message;
        }
      },
    });

    const nodes = [
      el('h1', { text: 'Choose a data folder' }),
      el('p', { text: 'FORGE stores its SQLite database, tokens, and local settings here. Repositories can be opened after startup.' }),
      el('label', { htmlFor: 'dir', text: 'Workspace data folder' }),
      input,
      el('p', { className: 'btn-row' }, [browse]),
    ];

    if (status && status.dataDirWritable === false && dir === status.dataDir) {
      nodes.push(
        el('div', { className: 'hint-box bad-border' }, [
          el('strong', { text: 'Default folder is not writable' }),
          el('p', { text: status.dataDirError || 'Choose a different folder where your user account has write permission.' }),
        ]),
      );
    }

    content.replaceChildren(el('div', {}, nodes));
  }
}

async function refresh() {
  try {
    status = await window.forgeSetup.status();
    if (!dir && status?.dataDir) dir = status.dataDir;
    render();
  } catch (err) {
    errorEl.textContent = parseStartupError(err).message;
  }
}

async function startWorkspace(targetDir) {
  const chosen = (targetDir || '').trim();
  if (!chosen) {
    errorEl.textContent = 'Choose a valid workspace data folder.';
    return;
  }
  busy = true;
  if (recovery) renderRecovery();
  else render();
  try {
    await window.forgeSetup.start(chosen);
  } catch (err) {
    busy = false;
    recovery = parseStartupError(err);
    renderRecovery();
  }
}

backBtn.addEventListener('click', () => {
  step = Math.max(0, step - 1);
  render();
});

nextBtn.addEventListener('click', async () => {
  if (step < 2) {
    step++;
    render();
    return;
  }
  await startWorkspace(dir);
});

render();
refresh();

window.forgeSetup.onStartupError((payload) => {
  busy = false;
  recovery = parseStartupError(payload);
  if (recovery.dataDir && !dir) dir = recovery.dataDir;
  renderRecovery();
});
