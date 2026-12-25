import React, { useId } from 'react';
import { cx } from './ui.tsx';

/** Octagonal, like the punch a smith uses to sign finished work. */
const PUNCH = 'M9 1h14l8 8v14l-8 8H9l-8-8V9z';
/** Two branches running into one trunk. It also reads as an F. */
const BRANCHES = 'M11 25.5V12.2L15.2 8H24.5M11 20.2L15.2 16H21.5';

/**
 * The FORGE touchmark.
 * `solid` is the everyday mark. `temper` fills it with the temper band, for large, one-off moments.
 */
export const ForgeMark: React.FC<{ size?: number; variant?: 'solid' | 'temper'; className?: string }> = ({
  size = 32,
  variant = 'solid',
  className,
}) => {
  const id = useId();
  const temper = variant === 'temper';
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className={cx('shrink-0', className)}>
      {temper && (
        <linearGradient id={id} x1="4" y1="2" x2="28" y2="30" gradientUnits="userSpaceOnUse">
          <TemperStops />
        </linearGradient>
      )}
      <path d={PUNCH} fill={temper ? `url(#${id})` : 'var(--color-brand)'} />
      <path d={BRANCHES} stroke={temper ? 'var(--color-canvas)' : 'var(--color-on-brand)'} strokeWidth="4.2" strokeLinejoin="round" />
    </svg>
  );
};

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
