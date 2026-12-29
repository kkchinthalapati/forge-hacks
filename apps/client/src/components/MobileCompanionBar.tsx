import React, { useEffect, useId, useRef, useState } from 'react';
import {
  BellRing,
  Bot,
  Code2,
  Eye,
  GitPullRequest,
  LayoutList,
  Menu,
  Plug,
  Server,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { cx } from './ui.tsx';

export type MobileCompanionTab =
  | 'mission'
  | 'review'
  | 'collab'
  | 'workbench'
  | 'agents'
  | 'preview'
  | 'plugins'
  | 'ssh';

export interface MobileCompanionBarProps {
  /** Null when the open view has no tab here. */
  activeTab: MobileCompanionTab | null;
  onSelectTab: (tab: MobileCompanionTab) => void;
  /** Live count of pending approvals / Needs You items. */
  needsYouCount?: number;
  /** Called when tapping the Mission Review / Needs You quick jump button. */
  onJumpToReview?: () => void;
  /** Connection status for explicit offline/reconnecting indicator. */
  connectionStatus?: 'connected' | 'reconnecting' | 'offline';
  /** Authenticated user display name shown inside the drawer header. */
  currentUserName?: string | null;
  /** Current role badge text (e.g. host, editor, viewer). */
  role?: 'host' | 'editor' | 'viewer' | 'owner' | 'member';
  /** Optional class override (defaults to visible only below md / 768px). */
  className?: string;
}

interface NavItem {
  id: MobileCompanionTab;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: readonly NavItem[] = [
  { id: 'mission', label: 'Mission', description: 'Live board and next step', icon: LayoutList },
  { id: 'review', label: 'Review', description: 'Mission review, diffs & approvals', icon: GitPullRequest },
  { id: 'collab', label: 'Collab', description: 'Shared IDE, comments & team', icon: Users },
  { id: 'workbench', label: 'Workbench', description: 'Editor, terminal & Git workflows', icon: Code2 },
  { id: 'agents', label: 'Agents', description: 'Fleet sessions & orchestration', icon: Bot },
  { id: 'preview', label: 'Preview', description: 'App preview & design feedback', icon: Eye },
  { id: 'plugins', label: 'Plugins', description: 'Labs: sandboxed extensions', icon: Plug },
  { id: 'ssh', label: 'SSH', description: 'Labs: remote workspaces', icon: Server },
];

const PRIMARY_IDS: readonly MobileCompanionTab[] = ['mission', 'review', 'collab', 'agents'];

export const MobileCompanionBar: React.FC<MobileCompanionBarProps> = ({
  activeTab,
  onSelectTab,
  needsYouCount = 0,
  onJumpToReview,
  connectionStatus = 'connected',
  currentUserName = null,
  role,
  className,
}) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const titleId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const safeNeedsCount = Math.max(0, Math.floor(needsYouCount));
  const isOffline = connectionStatus === 'offline';
  const isReconnecting = connectionStatus === 'reconnecting';

  useEffect(() => {
    if (!drawerOpen) return;
    const firstBtn = drawerRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])');
    firstBtn?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDrawerOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  const handleSelect = (tab: MobileCompanionTab) => {
    onSelectTab(tab);
    setDrawerOpen(false);
    triggerRef.current?.focus();
  };

  const handleQuickReviewJump = () => {
    if (onJumpToReview) {
      onJumpToReview();
    } else {
      onSelectTab('review');
    }
    setDrawerOpen(false);
  };

  return (
    <div className={cx('md:hidden', className)}>
      {/* Fixed bottom navigation + optional offline/reconnecting banner */}
      <div className="fixed inset-x-0 bottom-0 z-40">
        {(isOffline || isReconnecting) && (
          <div
            role="status"
            aria-live="polite"
            className={cx(
              'flex items-center justify-center gap-2 border-t px-3 py-1.5 text-[13px] font-medium',
              isOffline
                ? 'border-bad/40 bg-bad/15 text-bad'
                : 'border-warn/40 bg-warn/15 text-warn',
            )}
          >
            <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              {isOffline
                ? 'Offline. Changes may not sync until connection resumes'
                : 'Reconnecting to FORGE host…'}
            </span>
          </div>
        )}

        <nav
          aria-label="Mobile companion navigation"
          className="flex items-stretch justify-between border-t border-line-strong bg-surface/95 px-1 pb-[env(safe-area-inset-bottom)] backdrop-blur"
        >
          {PRIMARY_IDS.map((id) => {
            const item = NAV_ITEMS.find((n) => n.id === id)!;
            const Icon = item.icon;
            const active = activeTab === id;
            const showBadge = id === 'review' && safeNeedsCount > 0;
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? 'page' : undefined}
                aria-label={showBadge ? `${item.label} (${safeNeedsCount} awaiting review)` : item.label}
                onClick={() => (id === 'review' ? handleQuickReviewJump() : onSelectTab(id))}
                className={cx(
                  'relative flex min-h-[52px] min-w-[44px] flex-1 flex-col items-center justify-center gap-1 rounded-md px-1 py-1.5 text-[12px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-run',
                  active ? 'text-fg' : 'text-fg-subtle hover:bg-hover/60 hover:text-fg-muted',
                )}
              >
                <span className="relative inline-flex">
                  <Icon className={cx('h-5 w-5', active ? 'text-brand-light' : 'text-current')} aria-hidden="true" />
                  {showBadge && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-2.5 -top-1.5 min-w-[18px] rounded-full bg-needs px-1 text-center mono text-[11px] font-semibold leading-[16px] text-on-needs"
                    >
                      {safeNeedsCount > 99 ? '99+' : safeNeedsCount}
                    </span>
                  )}
                </span>
                <span className="truncate">{item.label}</span>
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-3 top-0 h-0.5 rounded-full bg-brand-light"
                  />
                )}
              </button>
            );
          })}

          <button
            ref={triggerRef}
            type="button"
            aria-expanded={drawerOpen}
            aria-controls="forge-mobile-drawer"
            aria-label="Open all views menu"
            onClick={() => setDrawerOpen(true)}
            className={cx(
              'relative flex min-h-[52px] min-w-[44px] flex-1 flex-col items-center justify-center gap-1 rounded-md px-1 py-1.5 text-[12px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-run',
              !(activeTab && PRIMARY_IDS.includes(activeTab))
                ? 'text-fg'
                : 'text-fg-subtle hover:bg-hover/60 hover:text-fg-muted',
            )}
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
            <span>More</span>
          </button>
        </nav>
      </div>

      {/* Bottom Sheet Drawer */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/45"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setDrawerOpen(false);
              triggerRef.current?.focus();
            }
          }}
        >
          <div
            ref={drawerRef}
            id="forge-mobile-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="max-h-[82vh] overflow-y-auto rounded-t-lg border-t border-line-strong bg-surface pb-[calc(16px+env(safe-area-inset-bottom))] shadow-dialog"
          >
            {/* Header */}
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="min-w-0">
                <h2 id={titleId} className="text-[15px] font-semibold text-fg">
                  Switch workspace view
                </h2>
                {(currentUserName || role) && (
                  <p className="mt-0.5 truncate text-[13px] text-fg-subtle">
                    {currentUserName ?? 'Signed in'}
                    {role ? ` · ${role}` : ''}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Close workspace menu"
                onClick={() => {
                  setDrawerOpen(false);
                  triggerRef.current?.focus();
                }}
                className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-fg-subtle hover:bg-hover hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-run"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            {/* Needs You Quick Jump */}
            <div className="border-b border-line px-4 py-3">
              <button
                type="button"
                onClick={handleQuickReviewJump}
                className={cx(
                  'flex min-h-[48px] w-full items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-run',
                  safeNeedsCount > 0
                    ? 'border-needs/45 bg-needs/12 text-fg hover:bg-needs/18'
                    : 'border-line bg-raised text-fg-muted hover:bg-hover',
                )}
              >
                <span className="flex items-center gap-2.5">
                  <BellRing
                    className={cx('h-4 w-4 shrink-0', safeNeedsCount > 0 ? 'text-needs' : 'text-fg-subtle')}
                    aria-hidden="true"
                  />
                  <span className="text-[14px] font-medium">
                    {safeNeedsCount > 0
                      ? `Needs you: ${safeNeedsCount} pending item${safeNeedsCount === 1 ? '' : 's'}`
                      : 'Open Mission Review'}
                  </span>
                </span>
                <span className="mono text-[12px] font-medium text-fg-subtle">Jump</span>
              </button>
            </div>

            {/* All Tabs */}
            <div className="grid grid-cols-1 gap-1 p-2" role="menu" aria-label="FORGE views">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => handleSelect(item.id)}
                    className={cx(
                      'flex min-h-[52px] w-full items-center gap-3 rounded-lg border px-3.5 py-2 text-left transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-run',
                      active
                        ? 'border-brand/50 bg-brand/15 text-fg'
                        : 'border-transparent text-fg-muted hover:bg-hover hover:text-fg',
                    )}
                  >
                    <Icon
                      className={cx('h-5 w-5 shrink-0', active ? 'text-brand-light' : 'text-fg-subtle')}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[14px] font-medium">{item.label}</span>
                      <span className="block truncate text-[12px] text-fg-faint">{item.description}</span>
                    </span>
                    {item.id === 'review' && safeNeedsCount > 0 && (
                      <span className="rounded-full bg-needs px-2 py-0.5 mono text-[11px] font-semibold text-on-needs">
                        {safeNeedsCount > 99 ? '99+' : safeNeedsCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
