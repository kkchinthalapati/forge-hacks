const content = document.querySelector('#content');
const error = document.querySelector('#error');
const next = document.querySelector('#next');
const back = document.querySelector('#back');
let step = 0, status, dir = '';
function render() {
  document.querySelectorAll('#steps li').forEach((item, index) => index === step ? item.setAttribute('aria-current', 'step') : item.removeAttribute('aria-current'));
  error.textContent = '';
  back.hidden = step === 0;
  next.textContent = step === 2 ? 'Start FORGE' : 'Continue';
  next.disabled = step === 1 && !status?.git.available;
  if (step === 0) content.innerHTML = '<h1>Welcome to FORGE</h1><p>Set up your local development workspace. Your projects and workspace data stay on this computer.</p><p>The desktop app includes its own Node.js runtime.</p>';
  if (step === 1) {
    content.innerHTML = '<h1>Check requirements</h1><p>FORGE uses Git to create isolated worktrees.</p><div class="check" id="git"></div><button id="recheck" type="button">Check again</button>';
    document.querySelector('#git').textContent = status?.git.available ? `Git detected · ${status.git.version}` : 'Git was not found. Install Git for your operating system, then check again.';
    document.querySelector('#recheck').onclick = refresh;
  }
  if (step === 2) {
    content.innerHTML = '<h1>Choose a data folder</h1><p>FORGE stores its database and local settings here. You can connect repositories after startup.</p><label for="dir">Workspace data folder</label><input id="dir"><p><button id="browse" type="button">Browse folders</button></p>';
    const input = document.querySelector('#dir'); input.value = dir;
    input.oninput = () => { dir = input.value; };
    document.querySelector('#browse').onclick = async () => { const selected = await window.forgeSetup.folder(); if (selected) { dir = selected; input.value = dir; } };
  }
}
async function refresh() {
  try { status = await window.forgeSetup.status(); dir ||= status.dataDir; render(); }
  catch (err) { error.textContent = err.message; }
}
back.onclick = () => { step = Math.max(0, step - 1); render(); };
next.onclick = async () => {
  if (step < 2) { step++; render(); return; }
  next.disabled = true; back.disabled = true; next.textContent = 'Starting…'; error.textContent = '';
  try { await window.forgeSetup.start(dir); }
  catch (err) { error.textContent = err.message; next.disabled = false; back.disabled = false; next.textContent = 'Start FORGE'; }
};
render(); refresh();
window.forgeSetup.onStartupError((message) => { error.textContent = `Startup failed. ${message}`; });
