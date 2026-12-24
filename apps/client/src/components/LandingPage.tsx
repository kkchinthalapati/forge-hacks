import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUpRight, Check, ChevronRight, Code2, Download, GitBranch, GitMerge, Monitor, Network, ShieldCheck } from 'lucide-react';
import { ForgeMark } from './ForgeMark.tsx';
import './landing.css';

const demo = [
  { title: 'Plan', heading: 'Review the task graph', detail: 'Split a mission into tasks with dependencies and file ownership.', rows: [['Define API contract', 'Approved'], ['Build search endpoint', 'Ready'], ['Connect search UI', 'Waiting']] },
  { title: 'Execute', heading: 'Track isolated work', detail: 'Agents work in separate Git worktrees while the room tracks progress.', rows: [['API implementation', 'Running'], ['Search interface', 'Running'], ['Integration checks', 'Queued']] },
  { title: 'Review', heading: 'Inspect the evidence', detail: 'Review verification results and diffs before approving a merge.', rows: [['Typecheck', 'Passed'], ['Tests', 'Passed'], ['Review changes', 'Needs review']] },
];
const release = 'https://github.com/kkchinthalapati/forge-hacks/releases/latest/download/FORGE-Setup.exe';
const releases = 'https://github.com/kkchinthalapati/forge-hacks/releases/latest/download/';

function WorkflowPreview() {
  const [step, setStep] = useState(0);
  const current = demo[step]!;
  return <div className="product-preview" aria-label="Interactive example of the mission workflow">
    <div className="preview-title"><ForgeMark size={22} /><strong>Mission Control</strong><span>Interactive demo</span></div>
    <div className="preview-body">
      <div className="preview-label">EXAMPLE MISSION</div><h3>Search experience</h3>
      <div className="preview-tabs" role="group" aria-label="Demo stage">
        {demo.map((item, index) => <button key={item.title} aria-pressed={step === index} onClick={() => setStep(index)}><span>0{index + 1}</span> {item.title}</button>)}
      </div>
      <div className="preview-stage" aria-live="polite">
        <div className="stage-heading"><Network size={16} /> {current.heading}</div>
        {current.rows.map(([name, status]) => <div className="preview-row" key={name}><span><Code2 size={15} /> {name}</span><small className={status === 'Passed' || status === 'Approved' ? 'positive' : ''}>{status}</small></div>)}
      </div>
      <div className="preview-bottom"><span>Step {step + 1} of {demo.length}</span><button onClick={() => setStep((step + 1) % demo.length)}>{step === 2 ? 'Restart demo' : 'Next step'} <ChevronRight size={15} /></button></div>
    </div>
  </div>;
}

export function LandingPage() {
  const [download, setDownload] = useState(release);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/downloads/FORGE-Setup.exe', { method: 'HEAD', signal: controller.signal }).then((response) => {
      const type = response.headers.get('content-type') ?? '';
      if (response.ok && !type.includes('text/html')) setDownload('/downloads/FORGE-Setup.exe');
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  return <div className="site-shell">
    <header className="site-header"><div className="site-container header-inner">
      <a href="/" className="site-brand"><ForgeMark size={34} /> FORGE</a>
      <nav aria-label="Main navigation"><a href="#workflow">Workflow</a><a href="#demo">Demo</a><a href="#install">Installation</a></nav>
      <a className="header-workspace" href={download}>Get FORGE <ArrowUpRight size={15} /></a>
    </div></header>
    <main>
      <section className="hero-section"><div className="site-container hero-layout">
        <div className="hero-copy"><div className="site-eyebrow"><span /> LOCAL-FIRST DEVELOPMENT</div>
          <h1>Coordinate your coding agents.</h1>
          <p>Plan work, run agents in isolated worktrees, and review verified changes together in one desktop workspace.</p>
          <div className="hero-actions"><a className="download-button" href={download}><Download size={18} /> Download for Windows</a><a className="demo-link" href="#demo">Explore demo <ArrowDown size={16} /></a></div>
          <div className="platform-note"><Monitor size={15} /> Windows x64 <span>·</span> Desktop installer</div>
        </div>
        <div id="demo" className="hero-demo"><WorkflowPreview /></div>
      </div></section>
      <section className="workflow-section site-container" id="workflow">
        <div className="section-intro"><div className="site-eyebrow"><span /> THE WORKFLOW</div><h2>From mission to merge.</h2><p>Keep ownership, execution and review visible at every stage.</p></div>
        <div className="workflow-list">
          {[{ icon: Network, title: 'Plan', text: 'Break an objective into a task graph and approve the plan before execution.' },
            { icon: GitBranch, title: 'Execute', text: 'Run agents in separate Git worktrees with scoped file ownership.' },
            { icon: ShieldCheck, title: 'Verify', text: 'Inspect independent checks and resolve issues before review.' },
            { icon: GitMerge, title: 'Merge', text: 'Review the diff and explicitly approve the merge.' }].map(({ icon: Icon, title, text }, i) =>
              <article key={title}><div className="workflow-number">0{i + 1} <Icon size={20} /></div><h3>{title}</h3><p>{text}</p></article>)}
        </div>
      </section>
      <section className="install-section" id="install"><div className="site-container install-layout"><div><div className="site-eyebrow"><span /> INSTALLATION</div><h2>Set up FORGE on your computer.</h2><p>Run the desktop app, check Git, and choose where to store your workspace data. Node.js is included.</p></div>
        <div className="install-actions"><a className="download-button" href={download}><Download size={18} /> Windows installer</a><a href={`${releases}FORGE-mac-arm64.dmg`}>macOS · Apple silicon</a><a href={`${releases}FORGE-mac-x64.dmg`}>macOS · Intel</a><a href={`${releases}FORGE-linux-x86_64.AppImage`}>Linux · x64 AppImage</a><a href={`${releases}FORGE-linux-amd64.deb`}>Linux · x64 Debian package</a><span><Check size={15} /> First-run setup included</span></div></div></section>
    </main>
    <footer className="site-footer site-container"><a className="site-brand" href="/"><ForgeMark size={26} /> FORGE</a><a href="#workflow">Back to workflow <ChevronRight size={14} /></a></footer>
  </div>;
}
