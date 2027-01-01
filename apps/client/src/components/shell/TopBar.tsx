import React from 'react';
import type { RoomParticipant } from '@forge/protocol';
import { Menu, Plus, Search, Share2 } from 'lucide-react';
import type { StatusMeta } from '../../lib/status.ts';
import { Button, Dot, IconButton, ParticipantAvatar, cx } from '../ui.tsx';

interface TopBarProps {
  title: string;
  /** Mission title and state, when the view belongs to a mission. */
  mission: { title: string; meta: StatusMeta } | null;
  participants: RoomParticipant[];
  selfId: string | null;
  followingId: string | null;
  onFollow: (p: RoomParticipant) => void;
  canStartMission: boolean;
  onOpenNav: () => void;
  onOpenPalette: () => void;
  onShare: (() => void) | null;
  onNewMission: () => void;
}

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
const KBD = isMac ? '⌘K' : 'Ctrl K';

export const TopBar: React.FC<TopBarProps> = (p) => {
  const shown = p.participants.slice(0, 5);
  const extra = p.participants.length - shown.length;
  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-canvas px-3 sm:px-6">
      <div className="flex min-w-0 items-center gap-2">
        <IconButton label="Open navigation" className="-ml-1 shrink-0 md:hidden" onClick={p.onOpenNav}>
          <Menu className="h-5 w-5" />
        </IconButton>
        <h1 className="shrink-0 text-[15px] font-semibold text-fg max-sm:truncate max-sm:shrink">{p.title}</h1>
        {p.mission && (
          <p className="hidden min-w-0 items-center gap-2 border-l border-line-strong pl-3 text-[13px] text-fg-subtle sm:flex">
            <span className="truncate" title={p.mission.title}>
              {p.mission.title}
            </span>
            <span className="hidden shrink-0 items-center gap-1.5 lg:flex" title={p.mission.meta.hint}>
              <Dot tone={p.mission.meta.tone} live={p.mission.meta.live} />
              {p.mission.meta.label}
            </span>
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        {shown.length > 0 && (
          <div className="mr-1 hidden items-center gap-0.5 lg:flex" role="group" aria-label="Room presence">
            {shown.map((person) => {
              const following = p.followingId === person.id;
              const self = person.id === p.selfId;
              return (
                <button
                  key={person.id}
                  type="button"
                  onClick={() => p.onFollow(person)}
                  disabled={self}
                  title={`${person.displayName} (${person.kind === 'agent' ? 'agent' : person.role})${person.activeView ? ` · ${person.activeView}` : ''}${self ? ' · you' : ' · click to follow'}`}
                  className={cx(
                    'flex items-center gap-1.5 rounded-md p-1 transition-colors disabled:cursor-default',
                    following ? 'bg-fg pr-2 text-canvas' : 'enabled:hover:bg-hover',
                  )}
                >
                  <ParticipantAvatar name={person.displayName} kind={person.kind} color={person.color} status={person.status} size="sm" />
                  {following && <span className="text-[12px] font-medium">Following</span>}
                </button>
              );
            })}
            {extra > 0 && <span className="px-1 mono text-[11px] text-fg-subtle">+{extra}</span>}
          </div>
        )}

        <button
          type="button"
          onClick={p.onOpenPalette}
          aria-label="Open command palette"
          title={`Command palette (${KBD})`}
          className="inline-flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[13px] text-fg-subtle transition-colors hover:bg-hover hover:text-fg"
        >
          <Search className="h-4 w-4 shrink-0" />
          <kbd className="hidden mono text-[11px] sm:inline">{KBD}</kbd>
        </button>

        {p.onShare && (
          <Button size="sm" variant="secondary" aria-label="Share room" icon={<Share2 className="h-3.5 w-3.5" />} onClick={p.onShare}>
            <span className="hidden sm:inline">Share room</span>
          </Button>
        )}
        {p.canStartMission && (
          <Button size="sm" variant="primary" aria-label="New mission" icon={<Plus className="h-3.5 w-3.5" />} onClick={p.onNewMission}>
            <span className="hidden sm:inline">New mission</span>
          </Button>
        )}
      </div>
    </header>
  );
};
