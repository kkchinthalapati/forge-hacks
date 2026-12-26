import React, { useId } from 'react';
import { cx } from './ui.tsx';

/**
 * FORGE logo mark: an F built from parallel bars (parallel agents in
 * disjoint lanes) on a dark rounded-square tile (the local-first room),
 * with a verification-check badge at the merge point.
 * Static copies live in apps/client/public/{favicon,forge-mark}.svg.
 */
export function ForgeMark({ size = 32, className }: { size?: number; className?: string }) {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" fill="none" aria-hidden="true" className={cx('forge-symbol shrink-0', className)}>
      <defs>
        <linearGradient id={gradientId} x1="96" y1="416" x2="416" y2="96" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FF5A1F" />
          <stop offset="0.55" stopColor="#FF8A00" />
          <stop offset="1" stopColor="#FFC24B" />
        </linearGradient>
      </defs>
      <rect x="32" y="32" width="448" height="448" rx="104" fill="#101418" />
      <rect x="32" y="32" width="448" height="448" rx="104" fill="none" stroke="#2A3138" strokeWidth="4" />
      <g fill={`url(#${gradientId})`}>
        <rect x="150" y="128" width="64" height="256" rx="18" />
        <rect x="150" y="128" width="212" height="64" rx="18" />
        <rect x="150" y="232" width="156" height="56" rx="16" />
      </g>
      <circle cx="362" cy="330" r="34" fill="#FFC24B" />
      <path d="M344 330l13 13 24-27" fill="none" stroke="#101418" strokeWidth="13" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Gradient stops for the active theme. Later stops fall back to the one before, as themes have 2 to 6. */
export const TemperStops: React.FC = () => {
  const stop = (n: number): string => (n === 1 ? 'var(--temper-1)' : `var(--temper-${n}, ${stop(n - 1)})`);
  return (
    <>
      {[1, 2, 3, 4, 5].map((n) => (
        <stop key={n} offset={(n - 1) / 4} stopColor={stop(n)} />
      ))}
    </>
  );
};

export const Wordmark: React.FC<{ size?: 'sm' | 'md'; suffix?: string }> = ({ size = 'md', suffix }) => (
  <span className="flex items-center gap-2.5 text-fg">
    <ForgeMark size={size === 'sm' ? 24 : 30} />
    <span className={cx('headline leading-none', size === 'sm' ? 'text-[15px]' : 'text-[19px]')} style={{ fontStretch: '125%', fontWeight: 800 }}>
      FORGE
      {suffix && <span className="font-normal text-fg-subtle"> {suffix}</span>}
    </span>
  </span>
);
