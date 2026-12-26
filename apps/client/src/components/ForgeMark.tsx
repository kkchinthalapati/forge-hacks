import React, { useId } from 'react';

/**
 * FORGE logo mark: an F built from parallel bars (parallel agents in
 * disjoint lanes) on a dark rounded-square tile (the local-first room),
 * with a verification-check badge at the merge point.
 * Static copies live in apps/client/public/{favicon,forge-mark}.svg.
 */
export function ForgeMark({ size = 32 }: { size?: number }) {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" fill="none" aria-hidden="true" className="forge-symbol">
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
