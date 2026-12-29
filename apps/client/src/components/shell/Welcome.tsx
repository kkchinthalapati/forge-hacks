import React from 'react';
import { FolderPlus } from 'lucide-react';
import { Button } from '../ui.tsx';

const STEPS = [
  ['Open a repository', 'Point FORGE at any local Git repo. Your working branch is never touched.'],
  ['Describe a mission', 'FORGE proposes parallel tasks, each owning specific files. Edit the plan, then approve it.'],
  ['Work together', 'Invite teammates by QR code, watch every tool call, and answer paused agents together.'],
  ['Review and merge', 'A separate verifier checks scope, secrets, tests and build. You read the diff and merge.'],
] as const;

export const Welcome: React.FC<{ isViewer: boolean; onOpen: () => void }> = ({ isViewer, onOpen }) => (
  <div className="mx-auto max-w-3xl pt-[6vh]">
    <h2 className="headline max-w-[14ch] text-[clamp(38px,7vw,68px)] leading-[0.98] text-fg">Parallel agents, verified before they merge.</h2>
    <p className="mt-4 max-w-[60ch] text-[16px] leading-relaxed text-fg-muted">
      FORGE splits a goal into isolated tasks, runs coding agents side by side, and checks every change before it reaches your branch.
    </p>
    {!isViewer && (
      <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2">
        <Button variant="primary" icon={<FolderPlus className="h-4 w-4" />} onClick={onOpen}>
          Open repository
        </Button>
        <span className="text-[13px] text-fg-subtle">
          No repo handy? Run <span className="mono text-fg">npm run demo:sandbox</span> first.
        </span>
      </div>
    )}
    <ol className="mt-10 grid gap-x-10 border-t-2 border-fg sm:grid-cols-2">
      {STEPS.map(([title, body], i) => (
        <li key={title} className="flex gap-4 border-b border-line py-4">
          <span className="headline w-6 text-[24px] leading-none text-fg-faint">{i + 1}</span>
          <div>
            <h3 className="text-[15px] font-semibold text-fg">{title}</h3>
            <p className="mt-1 text-[14px] leading-relaxed text-fg-subtle">{body}</p>
          </div>
        </li>
      ))}
    </ol>
  </div>
);
