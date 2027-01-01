import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Check, Copy, Download, ShieldAlert, ShieldCheck } from 'lucide-react';
import { copyText } from '../lib/clipboard.ts';
import { ForgeMark, Wordmark } from './ForgeMark.tsx';
import './landing.css';

interface DemoRow {
  label: string;
  detail: string;
  status: string;
  tone: 'ok' | 'warn' | 'bad' | 'run' | 'muted';
}

interface DemoStep {
  title: string;
  heading: string;
  caption: string;
  notice?: { tone: 'warn' | 'bad' | 'ok'; text: string };
  rows: DemoRow[];
}

type PlatformKey = 'win-x64' | 'mac-arm64' | 'mac-x64' | 'linux-appimage' | 'linux-deb';

interface PlatformAsset {
  key: PlatformKey;
  label: string;
  shortLabel: string;
  filename: string;
  note: string;
}

interface ManifestArtifact {
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  published?: boolean;
  status?: 'verified' | 'local-only' | 'unverified' | 'missing';
}

interface ReleaseManifest {
  version: string;
  signed: boolean;
  artifacts?: ManifestArtifact[];
  assets?: ManifestArtifact[];
}

const PLATFORMS: PlatformAsset[] = [
  { key: 'win-x64', label: 'Windows x64', shortLabel: 'Windows', filename: 'FORGE-Setup.exe', note: 'NSIS installer · unsigned unless CI signing is configured' },
  { key: 'mac-arm64', label: 'macOS Apple silicon', shortLabel: 'macOS arm64', filename: 'FORGE-mac-arm64.dmg', note: 'DMG · ad-hoc signed, not notarized unless CI secrets are configured' },
  { key: 'mac-x64', label: 'macOS Intel', shortLabel: 'macOS x64', filename: 'FORGE-mac-x64.dmg', note: 'DMG · ad-hoc signed, not notarized unless CI secrets are configured' },
  { key: 'linux-appimage', label: 'Linux x64 AppImage', shortLabel: 'AppImage', filename: 'FORGE-linux-x86_64.AppImage', note: 'chmod +x required; FUSE may be needed on some distros' },
  { key: 'linux-deb', label: 'Linux x64 Debian', shortLabel: 'Debian (.deb)', filename: 'FORGE-linux-amd64.deb', note: 'Debian/Ubuntu package · x64' },
];

function detectPlatform(): PlatformKey {
  if (typeof navigator === 'undefined') return 'win-x64';
  const ua = (navigator.userAgent || '').toLowerCase();
  const platform = ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '').toLowerCase();
  if (platform.includes('win') || ua.includes('windows')) return 'win-x64';
  if (platform.includes('mac') || ua.includes('mac os')) {
    if (ua.includes('arm64') || ua.includes('aarch64')) return 'mac-arm64';
    return 'mac-x64';
  }
  if (platform.includes('linux') || ua.includes('linux')) return 'linux-appimage';
  return 'win-x64';
}

const DEMO_STEPS: DemoStep[] = [
  {
    title: 'Plan',
    heading: 'Order and conflict check',
    caption: 'Before anything runs, FORGE checks file ownership overlaps, dependency ordering, and missing verify commands.',
    notice: {
      tone: 'warn',
      text: 'Conflict caught: two tasks claim src/api/search.ts. Serialize them so the child waits for the merged parent commit.',
    },
    rows: [
      { label: 'Wave 1 · Define search contract', detail: 'src/api/types.ts', status: 'Ready', tone: 'ok' },
      { label: 'Wave 2 · Build search endpoint', detail: 'src/api/search.ts', status: 'Conflict caught', tone: 'warn' },
      { label: 'Wave 2 · Connect search UI', detail: 'src/ui/SearchBar.tsx', status: 'Waits for merge', tone: 'muted' },
    ],
  },
  {
    title: 'Run',
    heading: 'Separate worktree and checks',
    caption: 'Each task runs on its own Git worktree branch. Worktrees isolate branches, not OS processes or external files.',
    notice: {
      tone: 'ok',
      text: 'Independent verifier snapshots baseCommit + contentDigest before and after checks run.',
    },
    rows: [
      { label: 'Worktree branch', detail: 'forge/search-endpoint', status: 'Isolated', tone: 'run' },
      { label: 'Typecheck & unit tests', detail: 'npm test', status: 'Passed', tone: 'ok' },
      { label: 'Manual acceptance criterion', detail: 'Latency checked locally', status: 'Incomplete', tone: 'warn' },
    ],
  },
  {
    title: 'Merge',
    heading: 'Stale evidence caught, signed off, merged',
    caption: 'Any edit after verification invalidates the snapshot. Merge unlocks only for the exact approved contentDigest.',
    notice: {
      tone: 'bad',
      text: 'Stale evidence caught: outside.js was added after verification. Re-verify or sign off the exact digest before merge.',
    },
    rows: [
      { label: 'Snapshot digest', detail: 'a94c31e2f0b7', status: 'Verified', tone: 'ok' },
      { label: 'Manual sign-off waiver', detail: 'Bound to digest a94c31e2', status: 'Signed off', tone: 'ok' },
      { label: 'Merge into main', detail: '--no-ff local commit', status: 'Unlocked', tone: 'ok' },
    ],
  },
];

const RELEASE_VERSION = '0.1.3';
const RELEASE_BASE = `https://github.com/kkchinthalapati/forge-hacks/releases/download/v${RELEASE_VERSION}`;
const LOCAL_INSTALLER = '/downloads/FORGE-Setup.exe';
const LOCAL_MANIFEST = '/downloads/release-manifest.json';
const LOCAL_SUMS = '/downloads/SHA256SUMS.txt';
const RELEASES_PAGE = `https://github.com/kkchinthalapati/forge-hacks/releases/tag/v${RELEASE_VERSION}`;
const RELEASE_SUMS = `${RELEASE_BASE}/SHA256SUMS.txt`;
const REPO_PAGE = 'https://github.com/kkchinthalapati/forge-hacks';

const HERO_WORDS: Array<{ text: string; highlight?: boolean }> = [
  { text: 'Many' },
  { text: 'agents.' },
  { text: 'One' },
  { text: 'careful' },
  { text: 'merge.', highlight: true },
];

const TICKER = ['Plan', 'Run in worktrees', 'Verify independently', 'Merge with evidence', 'Replay the mission', 'Share a live room', 'Evidence report'];

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getManifestEntries(manifest: ReleaseManifest | null): ManifestArtifact[] {
  if (!manifest) return [];
  if (Array.isArray(manifest.artifacts)) return manifest.artifacts;
  if (Array.isArray(manifest.assets)) return manifest.assets;
  return [];
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Adds the `lp-motion` class and reveals each [data-reveal] block once it scrolls into view. */
function useScrollReveal(rootRef: React.RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || prefersReducedMotion() || !('IntersectionObserver' in window)) return;
    root.classList.add('lp-motion');
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('is-in');
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -8% 0px', threshold: 0.12 },
    );
    root.querySelectorAll<HTMLElement>('[data-reveal]').forEach((element) => observer.observe(element));
    return () => {
      observer.disconnect();
      root.classList.remove('lp-motion');
    };
  }, [rootRef]);
}

/** Pointer-driven 3D tilt for screenshots. Mouse only; touch and reduced motion stay flat. */
function Tilt({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="lp-tilt"
      onPointerMove={(event) => {
        if (event.pointerType !== 'mouse') return;
        const box = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - box.left) / box.width - 0.5;
        const y = (event.clientY - box.top) / box.height - 0.5;
        event.currentTarget.style.setProperty('--rx', `${(-y * 5).toFixed(2)}deg`);
        event.currentTarget.style.setProperty('--ry', `${(x * 7).toFixed(2)}deg`);
      }}
      onPointerLeave={(event) => {
        event.currentTarget.style.setProperty('--rx', '0deg');
        event.currentTarget.style.setProperty('--ry', '0deg');
      }}
    >
      {children}
    </div>
  );
}

/** The four stages. They cycle on their own, and hovering one holds it. */
function Stages() {
  const [active, setActive] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || prefersReducedMotion()) return;
    const id = window.setInterval(() => setActive((current) => (current + 1) % STAGES.length), 4200);
    return () => window.clearInterval(id);
  }, [paused]);

  return (
    <ol className="lp-stages" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}>
      {STAGES.map(([title, text], i) => (
        <li key={title} className={i === active ? 'is-active' : undefined} onMouseEnter={() => setActive(i)}>
          <span aria-hidden="true">{i + 1}</span>
          <h3>{title}</h3>
          <p>{text}</p>
          {i === active && !paused && <i className="lp-stage-bar" aria-hidden="true" />}
        </li>
      ))}
    </ol>
  );
}

function Walkthrough() {
  const [step, setStep] = useState(0);
  const current = DEMO_STEPS[step]!;
  const Icon = current.notice?.tone === 'bad' ? ShieldAlert : current.notice?.tone === 'warn' ? AlertTriangle : ShieldCheck;

  return (
    <div className="lp-demo" role="group" aria-label="Scripted, simulated walkthrough of a FORGE mission">
      <div className="lp-demo-tabs" role="group" aria-label="Walkthrough stage">
        {DEMO_STEPS.map((item, index) => (
          <button key={item.title} type="button" aria-pressed={step === index} onClick={() => setStep(index)}>
            <span aria-hidden="true">{index + 1}</span> {item.title}
          </button>
        ))}
      </div>
      <div className="lp-demo-body" key={step} aria-live="polite">
        <h3>{current.heading}</h3>
        <p>{current.caption}</p>
        <ul>
          {current.rows.map((row) => (
            <li key={row.label}>
              <span>
                <strong>{row.label}</strong>
                <code>{row.detail}</code>
              </span>
              <em className={`tone-${row.tone}`}>{row.status}</em>
            </li>
          ))}
        </ul>
        {current.notice && (
          <p className={`lp-demo-notice tone-${current.notice.tone}`}>
            <Icon size={18} aria-hidden="true" />
            <span>{current.notice.text}</span>
          </p>
        )}
      </div>
      <div className="lp-demo-foot">
        <span>Scripted example with simulated data. No agent is running here.</span>
        <button type="button" onClick={() => setStep((step + 1) % DEMO_STEPS.length)}>
          {step === DEMO_STEPS.length - 1 ? 'Start over' : 'Next step'} <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

const STAGES = [
  ['Plan', 'FORGE turns a goal into tasks. Each one names the files it owns, the tasks it waits for and the agent that will do it. You edit the plan. Nothing runs until you approve it.'],
  ['Run', 'Independent tasks start together, each in its own Git worktree and branch. When an agent wants to run a guarded shell command, it stops and asks.'],
  ['Verify', 'A separate verifier checks the diff, file scope, secrets, acceptance criteria, types, tests and build. A failed check goes back to the agent with the evidence.'],
  ['Merge', 'You read the diff and the evidence, then confirm. If the files or the base branch changed after the checks, FORGE refuses the merge until they run again.'],
] as const;

const FEATURES = [
  ['One room for people and agents', 'Share a room by link or QR code. Editors can approve and comment from a phone on your network, and viewers can only watch.'],
  ['Collisions caught early', 'FORGE flags tasks that claim the same files and live diffs that touch each other. One click makes one task wait for the other.'],
  ['Rules on every tool call', 'Five built-in guardrails cover file scope, shell approval, leaked secrets, overlapping edits and automatic checks. Every decision lands in a hash-chained log.'],
  ['Your own agents', 'Works with Claude Code, Codex, Gemini and other installed agent CLIs, or direct API keys. No key? The built-in simulator runs the whole flow, and says so.'],
] as const;

const RUN_STEPS = [
  { title: 'Get FORGE', body: 'You need Node.js 24 or newer and Git 2.30 or newer.', code: `git clone https://github.com/kkchinthalapati/forge-hacks.git\ncd forge-hacks\nnpm install\nnpm run build` },
  { title: 'Make a practice repo', body: 'A small Git project with real tests, safe to throw away. It prints the path you will need.', code: 'npm run demo:sandbox' },
  { title: 'Start it', body: 'Open the link it prints and create a local account. Connect the practice repo, choose "Use demo example", and approve the plan.', code: 'npm start' },
] as const;

const CopyBlock: React.FC<{ code: string }> = ({ code }) => {
  const [copied, setCopied] = useState(false);
  return (
    <div className="lp-code">
      <pre>
        <code>{code}</code>
      </pre>
      <button
        type="button"
        onClick={async () => {
          try {
            await copyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          } catch {
            // Clipboard blocked. The text stays selectable.
          }
        }}
      >
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
};

export function LandingPage() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformKey>(() => detectPlatform());
  const [localReady, setLocalReady] = useState<'checking' | 'available' | 'unavailable'>('checking');
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);

  useScrollReveal(rootRef);

  useEffect(() => {
    const controller = new AbortController();
    fetch(LOCAL_INSTALLER, { method: 'HEAD', signal: controller.signal })
      .then((response) => {
        const type = response.headers.get('content-type') ?? '';
        if (response.ok && !type.includes('text/html')) {
          setLocalReady('available');
          return fetch(LOCAL_MANIFEST, { signal: controller.signal })
            .then((mRes) => (mRes.ok && (mRes.headers.get('content-type') ?? '').includes('json') ? mRes.json() : null))
            .then((data) => {
              if (data && (Array.isArray(data.artifacts) || Array.isArray(data.assets))) {
                setManifest(data as ReleaseManifest);
              }
            })
            .catch(() => {});
        }
        setLocalReady('unavailable');
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setLocalReady('unavailable');
      });
    return () => controller.abort();
  }, []);

  const hasLocalWindows = localReady === 'available';
  const activePlatform = PLATFORMS.find((p) => p.key === selectedPlatform) ?? PLATFORMS[0]!;
  const manifestEntries = getManifestEntries(manifest);
  const activeArtifact = manifestEntries.find((a) => a.filename === activePlatform.filename) ?? null;
  const activeIsLocal = activePlatform.key === 'win-x64' && hasLocalWindows;
  const activeIsVerifiedRemote = Boolean(activeArtifact?.published === true && activeArtifact.status === 'verified');

  const activeDownloadUrl = activeIsLocal ? LOCAL_INSTALLER : `${RELEASE_BASE}/${activePlatform.filename}`;

  return (
    <div className="lp" ref={rootRef}>
      <a href="#main-content" className="lp-skip">
        Skip to main content
      </a>

      <header className="lp-head lp-wrap">
        <a href="/" aria-label="FORGE home">
          <Wordmark />
        </a>
        <nav aria-label="Main navigation">
          <a href="#workflow">How it works</a>
          <a href="#demo">Walkthrough</a>
          <a href="#install">Downloads</a>
          <a href={REPO_PAGE}>Source</a>
        </nav>
        <a className="lp-btn lp-btn-quiet" href="#run">
          Run it yourself
        </a>
      </header>

      <main id="main-content">
        <section className="lp-hero lp-wrap">
          <h1>
            {HERO_WORDS.map((word, i) => (
              <React.Fragment key={word.text}>
                <span className="lp-word" style={{ '--i': i } as React.CSSProperties}>
                  {word.highlight ? <em className="lp-hl">{word.text}</em> : word.text}
                </span>
                {i < HERO_WORDS.length - 1 ? ' ' : null}
              </React.Fragment>
            ))}
          </h1>
          <div className="lp-hero-side">
            <p>
              FORGE runs coding agents side by side on your machine, each in its own Git worktree. It checks their work independently, and nothing reaches your branch until a person says so.
            </p>
            <div className="lp-actions">
              <a className="lp-btn" href="#run">
                Run it yourself <ArrowRight size={17} aria-hidden="true" />
              </a>
              <a className="lp-link" href={activeDownloadUrl}>
                <Download size={16} aria-hidden="true" /> Download for {activePlatform.shortLabel}
              </a>
            </div>
          </div>
        </section>

        <div className="lp-ticker" aria-hidden="true">
          <div className="lp-ticker-track">
            {[...TICKER, ...TICKER].map((word, i) => (
              <span key={i}>{word}</span>
            ))}
          </div>
        </div>

        <figure className="lp-shot lp-wrap" data-reveal>
          <Tilt>
            <img src="/screens/mission-control.webp" width="1440" height="900" alt="Mission Control: a board listing each agent, its task, the files it owns, its state, elapsed time and latest activity." />
          </Tilt>
          <figcaption>Mission Control during a real run. The agents shown are the built-in simulator, which FORGE always labels.</figcaption>
        </figure>

        <section className="lp-section lp-wrap" id="workflow" data-reveal>
          <h2>From goal to merge, with evidence at each step</h2>
          <Stages />
        </section>

        <section className="lp-section lp-wrap lp-split" data-reveal>
          <div>
            <h2>The checks don&apos;t take the agent&apos;s word for it</h2>
            <p>
              Verification runs outside the agent and is tied to the exact files it looked at. Checks that can&apos;t be automated stay marked incomplete until a person signs them off by name.
            </p>
          </div>
          <figure>
            <Tilt>
              <img src="/screens/review.webp" width="1192" height="900" loading="lazy" alt="Review and merge: verification checks on the left, the diff on the right, and a merge button above." />
            </Tilt>
          </figure>
        </section>

        <section className="lp-section lp-wrap lp-split" data-reveal>
          <div>
            <h2>Afterwards, replay the whole mission</h2>
            <p>Step through every run, approval, check and merge on one timeline. Then open the evidence report, a single file that shows what was checked, what it found and who approved it.</p>
          </div>
          <figure>
            <Tilt>
              <img src="/screens/replay.webp" width="1192" height="820" loading="lazy" alt="Mission replay: a lane for each task with its runs, checks and human decisions, and a scrubber below." />
            </Tilt>
          </figure>
        </section>

        <section className="lp-section lp-wrap lp-split" data-reveal>
          <div>
            <h2>Edit the same file together, live</h2>
            <p>Send a link and a teammate joins from their browser, with no account. You see each other&apos;s cursors, separate edits merge as you type, and when two people change the same line FORGE asks instead of guessing.</p>
          </div>
          <figure>
            <Tilt>
              <img src="/screens/shared-editor.webp" width="1192" height="640" loading="lazy" alt="Collab IDE: project files on the left and src/guard.js open, with a teammate's named cursor at the end of line nine." />
            </Tilt>
          </figure>
        </section>

        <section className="lp-section lp-wrap" data-reveal>
          <h2>Built for a team, not a tab per agent</h2>
          <dl className="lp-features">
            {FEATURES.map(([title, text]) => (
              <div key={title}>
                <dt>{title}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="lp-section lp-wrap lp-split" id="demo" data-reveal>
          <div>
            <h2>What FORGE catches before you merge</h2>
            <p>Three moments from a typical mission: two tasks claiming one file, a check that needs a person, and evidence that went stale.</p>
          </div>
          <Walkthrough />
        </section>

        <section className="lp-run" id="run">
          <div className="lp-wrap" data-reveal>
            <h2>Run it yourself</h2>
            <p>No cloud account and no API key. The practice run uses the simulator, so it behaves the same way every time.</p>
            <ol>
              {RUN_STEPS.map((s) => (
                <li key={s.title}>
                  <h3>{s.title}</h3>
                  <p>{s.body}</p>
                  <CopyBlock code={s.code} />
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="lp-section lp-wrap lp-split" id="install" data-reveal>
          <div>
            <h2>Desktop app</h2>
            <p>
              {hasLocalWindows
                ? 'A Windows installer is served with this site. macOS and Linux builds are listed once they are published with checksums.'
                : 'Installers are listed on GitHub Releases. The builds are unsigned, so your system may warn you. Running from source works everywhere.'}
            </p>
            <p className="lp-fine">
              Worktrees keep branches and files apart. They do not sandbox processes, the network or files outside the repo.
            </p>
          </div>
          <div role="region" aria-label="Platform availability">
            <div className="lp-platforms" role="group" aria-label="Operating system">
              {PLATFORMS.map((p) => (
                <button key={p.key} type="button" aria-pressed={p.key === selectedPlatform} onClick={() => setSelectedPlatform(p.key)}>
                  {p.shortLabel}
                </button>
              ))}
            </div>
            <h3>{activePlatform.label}</h3>
            <p>
              <code>{activePlatform.filename}</code>
              <br />
              {activePlatform.note}
            </p>
            {activeIsLocal ? (
              <>
                <a className="lp-btn" href={LOCAL_INSTALLER}>
                  <Download size={16} aria-hidden="true" /> Download {activePlatform.filename}
                </a>
                {activeArtifact && (
                  <p className="lp-sum">
                    SHA-256 <code>{activeArtifact.sha256}</code>
                  </p>
                )}
                <a className="lp-link" href={LOCAL_SUMS}>
                  SHA256SUMS.txt
                </a>
              </>
            ) : activeIsVerifiedRemote && activeArtifact ? (
              <>
                <a className="lp-btn" href={activeArtifact.url}>
                  <Download size={16} aria-hidden="true" /> Download {activePlatform.filename}
                </a>
                <p className="lp-sum">
                  SHA-256 <code>{activeArtifact.sha256}</code>
                </p>
              </>
            ) : (
              <div className="lp-actions">
                <a className="lp-btn" href={activeDownloadUrl}>
                  <Download size={16} aria-hidden="true" /> Download v{RELEASE_VERSION}
                </a>
                <a className="lp-link" href={RELEASES_PAGE}>
                  Release notes
                </a>
                <a className="lp-link" href={RELEASE_SUMS}>
                  Checksums
                </a>
              </div>
            )}
          </div>
        </section>
      </main>

      <footer className="lp-foot lp-wrap">
        <span>
          <ForgeMark size={22} /> FORGE, built for ForgeHacks 2026
        </span>
        <a href={REPO_PAGE}>Source on GitHub</a>
      </footer>
    </div>
  );
}
