import React from 'react';

/** Four lanes run in parallel, turn at 45° and join one trunk: the product in one picture. */
const TRUNK = 196;
const WIDTH = 62;
const BEND = 104;
const LANES = [
  { y: 92, from: 900, color: 'var(--temper-1)' },
  { y: 196, from: 720, color: 'var(--temper-2)' },
  { y: 300, from: 900, color: 'var(--temper-3, var(--temper-1))' },
];

/** Splits signed-out screens: form on the left, the brand on the right (large screens only). */
export const BrandScene: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex h-full bg-canvas">
    <main className="flex min-w-0 flex-1 overflow-y-auto p-6 sm:p-10">{children}</main>
    <aside className="hidden w-[50%] max-w-[860px] shrink-0 flex-col border-l border-line bg-surface lg:flex" aria-hidden="true">
      <svg className="min-h-0 w-full flex-1" viewBox="0 0 800 560" preserveAspectRatio="xMinYMax slice" fill="none">
        {[...LANES].reverse().map((l) => {
          const d = `M${l.from} ${l.y}H${TRUNK + BEND}L${TRUNK} ${l.y + BEND}V${l.y + BEND + 60}`;
          return (
            <g key={l.y} strokeLinejoin="miter">
              <path d={d} stroke="var(--color-surface)" strokeWidth={WIDTH + 16} />
              <path d={d} stroke={l.color} strokeWidth={WIDTH} />
            </g>
          );
        })}
        <path d={`M${TRUNK} ${LANES[2]!.y + BEND + 24}V600`} stroke="var(--color-fg)" strokeWidth={WIDTH} />
      </svg>
      <div className="border-t-2 border-fg px-10 py-9">
        <p className="headline max-w-[16ch] text-balance text-[clamp(40px,4.4vw,64px)] leading-[0.96] text-fg">Parallel agents, verified before they merge.</p>
        <p className="mt-4 text-[15px] text-fg-muted">Nothing reaches your branch until you approve it.</p>
      </div>
    </aside>
  </div>
);
