import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronRight,
  Code2,
  Download,
  GitBranch,
  GitMerge,
  Monitor,
  Network,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { ForgeMark } from './ForgeMark.tsx';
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
    title: 'Plan Preview',
    heading: 'Wave order & conflict check',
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
    title: 'Execute',
    heading: 'Isolated worktree & checks',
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
    title: 'Mission Review',
    heading: 'Stale check caught → Sign off → Merge',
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

const LOCAL_INSTALLER = '/downloads/FORGE-Setup.exe';
const LOCAL_MANIFEST = '/downloads/release-manifest.json';
const LOCAL_SUMS = '/downloads/SHA256SUMS.txt';
const RELEASES_PAGE = 'https://github.com/kkchinthalapati/forge-hacks/releases';
const REPO_PAGE = 'https://github.com/kkchinthalapati/forge-hacks';

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getManifestEntries(manifest: ReleaseManifest | null): ManifestArtifact[] {
  if (!manifest) return [];
  if (Array.isArray(manifest.artifacts)) return manifest.artifacts;
  if (Array.isArray(manifest.assets)) return manifest.assets;
  return [];
}

function WorkflowPreview() {
  const [step, setStep] = useState(0);
  const current = DEMO_STEPS[step]!;

  return (
    <div className="product-preview" aria-label="Scripted, simulated walkthrough of the FORGE mission workflow">
      <div className="preview-title">
        <ForgeMark size={22} />
        <strong>Mission Control</strong>
        <span className="preview-sim-badge">Scripted example · simulated</span>
      </div>
      <div className="preview-body">
        <div className="preview-label">SIMULATED WALKTHROUGH (NOT LIVE AGENT EXECUTION)</div>
        <h3>Search experience</h3>
        <div className="preview-tabs" role="group" aria-label="Simulated workflow stage">
          {DEMO_STEPS.map((item, index) => (
            <button
              key={item.title}
              type="button"
              aria-pressed={step === index}
              onClick={() => setStep(index)}
            >
              <span>0{index + 1}</span> {item.title}
            </button>
          ))}
        </div>

        <div className="preview-stage" aria-live="polite">
          <div className="stage-heading">
            <Network size={15} aria-hidden="true" /> {current.heading}
          </div>
          <p className="stage-caption">{current.caption}</p>

          {current.notice && (
            <div className={`preview-notice preview-notice-${current.notice.tone}`}>
              {current.notice.tone === 'bad' ? (
                <ShieldAlert size={14} aria-hidden="true" />
              ) : current.notice.tone === 'warn' ? (
                <AlertTriangle size={14} aria-hidden="true" />
              ) : (
                <ShieldCheck size={14} aria-hidden="true" />
              )}
              <span>{current.notice.text}</span>
            </div>
          )}

          {current.rows.map((row) => (
            <div className="preview-row" key={row.label}>
              <div className="preview-row-main">
                <Code2 size={14} aria-hidden="true" />
                <div>
                  <span className="preview-row-label">{row.label}</span>
                  <span className="preview-row-detail">{row.detail}</span>
                </div>
              </div>
              <small className={`tone-${row.tone}`}>{row.status}</small>
            </div>
          ))}
        </div>

        <div className="preview-bottom">
          <span>Step {step + 1} of {DEMO_STEPS.length} · Scripted data</span>
          <button type="button" onClick={() => setStep((step + 1) % DEMO_STEPS.length)}>
            {step === DEMO_STEPS.length - 1 ? 'Restart walkthrough' : 'Next step'} <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function LandingPage() {
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformKey>(() => detectPlatform());
  const [localReady, setLocalReady] = useState<'checking' | 'available' | 'unavailable'>('checking');
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);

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

  return (
    <div className="site-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <header className="site-header">
        <div className="site-container header-inner">
          <a href="/" className="site-brand">
            <ForgeMark size={30} /> FORGE
          </a>
          <nav aria-label="Main navigation">
            <a href="#workflow">Workflow</a>
            <a href="#demo">Walkthrough</a>
            <a href="#install">Installation</a>
          </nav>
          <a className="header-workspace" href={activeIsLocal ? LOCAL_INSTALLER : '#install'}>
            {activeIsLocal ? 'Local installer' : 'Setup guide'} <ArrowUpRight size={15} aria-hidden="true" />
          </a>
        </div>
      </header>

      <main id="main-content">
        <section className="hero-section">
          <div className="site-container hero-layout">
            <div className="hero-copy">
              <div className="site-eyebrow">
                <span aria-hidden="true" /> LOCAL-FIRST DEVELOPMENT
              </div>
              <h1>Coordinate your coding agents.</h1>
              <p>
                Plan work with explicit file ownership, run agents in isolated Git worktrees, and review snapshot-bound verification evidence before anything enters your branch.
              </p>

              <div className="hero-actions">
                {activeIsLocal ? (
                  <a className="download-button" href={LOCAL_INSTALLER}>
                    <Download size={17} aria-hidden="true" /> Download for Windows
                  </a>
                ) : (
                  <a className="download-button" href="#install">
                    <Terminal size={17} aria-hidden="true" /> {hasLocalWindows ? 'Platform status & install' : 'Run from source'}
                  </a>
                )}
                <a className="demo-link" href="#demo">
                  Simulated walkthrough <ArrowDown size={16} aria-hidden="true" />
                </a>
              </div>

              <div className="platform-note">
                <Monitor size={15} aria-hidden="true" />
                {localReady === 'checking' ? (
                  <span>Checking local installer availability…</span>
                ) : activeIsLocal ? (
                  <span>
                    Windows x64 local installer served here
                    {manifest ? ` · v${manifest.version}${manifest.signed ? ' · signed' : ' · unsigned'}` : ''}
                    {activeArtifact ? ` · ${formatMb(activeArtifact.sizeBytes)}` : ''}
                  </span>
                ) : (
                  <span>
                    {activePlatform.label}: not published as a verified download yet — inspect release status or run from source below.
                  </span>
                )}
              </div>
            </div>

            <div id="demo" className="hero-demo">
              <WorkflowPreview />
            </div>
          </div>
        </section>

        <section className="workflow-section site-container" id="workflow">
          <div className="section-intro">
            <div className="site-eyebrow">
              <span aria-hidden="true" /> THE WORKFLOW
            </div>
            <h2>From mission to merge.</h2>
            <p>Every stage answers what changed, what proved it, and what still needs your decision.</p>
          </div>
          <div className="workflow-list">
            {[
              {
                icon: Network,
                title: 'Plan Preview',
                text: 'Inspect deterministic execution waves, ownership overlaps, and unconfigured checks before execution.',
              },
              {
                icon: GitBranch,
                title: 'Execute',
                text: 'Run tasks in separate Git worktrees. Worktrees isolate branches, not OS processes or external paths.',
              },
              {
                icon: ShieldCheck,
                title: 'Verify',
                text: 'Separate Passed, Failed, Incomplete, Skipped, and Warning checks bound to an exact contentDigest.',
              },
              {
                icon: GitMerge,
                title: 'Merge',
                text: 'Stale evidence blocks merge automatically. Sign off incomplete checks explicitly, then approve.',
              },
            ].map(({ icon: Icon, title, text }, i) => (
              <article key={title}>
                <div className="workflow-number">
                  0{i + 1} <Icon size={19} aria-hidden="true" />
                </div>
                <h3>{title}</h3>
                <p>{text}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="install-section" id="install">
          <div className="site-container install-layout">
            <div className="install-copy">
              <div className="site-eyebrow">
                <span aria-hidden="true" /> INSTALLATION &amp; AVAILABILITY
              </div>
              <h2>Set up FORGE locally.</h2>
              <p>
                FORGE runs on your machine with local SQLite state and Git worktrees.
                {hasLocalWindows
                  ? ' A local Windows installer is served with this site; macOS and Linux installers remain unverified until published with checksums.'
                  : ' No verified public installer release is published yet — run from source below or monitor GitHub Releases.'}
              </p>

              <pre className="source-block" aria-label="Run FORGE from source">
                <code>{`git clone ${REPO_PAGE}.git\ncd forge-hacks\nnpm install\nnpm run demo:sandbox\nnpm run dev`}</code>
              </pre>
            </div>

            <div className="install-actions">
              <div className="availability-box" role="region" aria-label="Platform availability">
                <h3>Choose your platform</h3>
                <div className="platform-pills" role="group" aria-label="Operating system">
                  {PLATFORMS.map((p) => {
                    const active = p.key === selectedPlatform;
                    return (
                      <button
                        key={p.key}
                        type="button"
                        aria-pressed={active}
                        className={active ? 'platform-pill is-active' : 'platform-pill'}
                        onClick={() => setSelectedPlatform(p.key)}
                      >
                        {p.shortLabel}
                      </button>
                    );
                  })}
                </div>

                <p className="platform-detail">
                  <strong>{activePlatform.label}</strong> — <code>{activePlatform.filename}</code>
                  <br />
                  {activePlatform.note}
                </p>

                {activeIsLocal ? (
                  <>
                    <a className="download-button download-button-compact" href={LOCAL_INSTALLER}>
                      <Download size={16} aria-hidden="true" /> Download {activePlatform.filename}
                    </a>
                    {activeArtifact && (
                      <p className="checksum-line">
                        <Check size={13} aria-hidden="true" /> SHA-256: <code>{activeArtifact.sha256}</code>
                      </p>
                    )}
                    <a className="release-link" href={LOCAL_SUMS}>
                      View SHA256SUMS.txt <ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                  </>
                ) : activeIsVerifiedRemote && activeArtifact ? (
                  <>
                    <a className="download-button download-button-compact" href={activeArtifact.url}>
                      <Download size={16} aria-hidden="true" /> Download {activePlatform.filename}
                    </a>
                    <p className="checksum-line">
                      <Check size={13} aria-hidden="true" /> Verified SHA-256: <code>{activeArtifact.sha256}</code>
                    </p>
                  </>
                ) : (
                  <>
                    <p className="platform-status-note">
                      Status: <strong>Not published yet</strong> — no verified HTTP 200 release artifact with matching <code>SHA256SUMS.txt</code> is confirmed for {activePlatform.label}.
                    </p>
                    <a className="release-link" href={RELEASES_PAGE}>
                      Check GitHub Releases <ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                  </>
                )}
              </div>

              <a className="release-link" href={REPO_PAGE}>
                View source repository <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="site-footer site-container">
        <a className="site-brand" href="/">
          <ForgeMark size={24} /> FORGE
        </a>
        <a href="#workflow">
          Back to workflow <ChevronRight size={14} aria-hidden="true" />
        </a>
      </footer>
    </div>
  );
}
