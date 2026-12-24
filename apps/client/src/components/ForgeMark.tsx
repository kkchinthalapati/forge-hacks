import React from 'react';

export function ForgeMark({ size = 32 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="forge-symbol">
    <rect width="32" height="32" rx="7" fill="#4668e8" />
    <path d="M7 7h19l-4 5H12v4h10l-4 5h-6v5H7V7Z" fill="white" />
  </svg>;
}
