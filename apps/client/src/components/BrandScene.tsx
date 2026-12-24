import React from 'react';
import { ForgeMark, TemperStops } from './ForgeMark.tsx';

/** Bars enter from the right, drop at 45° and fuse into the trunk: the mark's geometry at poster size. */
const TRUNK_X = 210;
const BARS = [
  { y: 96, from: 900 },
  { y: 226, from: 900 },
  { y: 356, from: 760 },
  { y: 486, from: 900 },
];
const BAR = 74;
const BEND = 118;

const barPath = ({ y, from }: (typeof BARS)[number], first: boolean) =>
  first ? `M${from} ${y}H${TRUNK_X + BEND}L${TRUNK_X} ${y + BEND}V1000` : `M${from} ${y}H${TRUNK_X + BEND}L${TRUNK_X} ${y + BEND}`;

/** Splits signed-out screens: form on the left, the brand on the right (large screens only). */
export const BrandScene: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex h-full">
    <main className="flex min-w-0 flex-1 overflow-y-auto p-6">{children}</main>
    <aside className="relative hidden w-[52%] max-w-[900px] shrink-0 overflow-hidden border-l border-line bg-surface lg:block" aria-hidden="true">
      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 800 900" preserveAspectRatio="xMinYMin slice" fill="none">
        <defs>
          <linearGradient id="scene-temper" x1="800" y1="60" x2="180" y2="880" gradientUnits="userSpaceOnUse">
            <TemperStops />
          </linearGradient>
        </defs>
        {/* Lowest bar first, so each one tucks under the bar that joins above it. */}
        {[...BARS].reverse().map((bar, i) => {
          const d = barPath(bar, i === BARS.length - 1);
          return (
            <g key={bar.y} strokeLinejoin="round">
              <path d={d} stroke="var(--color-surface)" strokeWidth={BAR + 14} />
              <path d={d} stroke="url(#scene-temper)" strokeWidth={BAR} />
              {/* One light edge, from above. */}
              <path d={`M${bar.from} ${bar.y - BAR / 2 + 1}H${TRUNK_X + BEND}`} stroke="#fff" strokeOpacity="0.3" strokeWidth="2" />
            </g>
          );
        })}
      </svg>
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-surface from-65% to-transparent px-10 pb-10 pt-32">
        <p className="headline max-w-[15ch] text-balance text-[40px] leading-[1.04] text-fg">Parallel agents, verified before they merge.</p>
        <p className="mt-4 flex items-center gap-2.5 text-[13.5px] text-fg-muted">
          <ForgeMark size={18} />
          Nothing reaches your branch until you approve it.
        </p>
      </div>
    </aside>
  </div>
);
