import React, { useState } from 'react';
import type { Mission, Project } from '@forge/protocol';
import { ChevronRight, FolderPlus, LogOut, Palette, Plus, X } from 'lucide-react';
import { missionStatusMeta, type Tone } from '../../lib/status.ts';
import type { NavView } from '../../lib/workflow.ts';
import { Wordmark } from '../ForgeMark.tsx';
import { Button, Count, Dot, IconButton, RoleBadge, cx } from '../ui.tsx';
import { NAV_GROUPS, shortcutFor } from './nav.ts';

export type Conn = 'connecting' | 'live' | 'offline' | 'kicked';

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  isViewer: boolean;
  projects: Project[];
  activeProject: Project | null;
  onSelectProject: (id: string) => void;
  onOpenProject: () => void;
  missions: Mission[];
  activeMissionId: string | null;
  onSelectMission: (id: string) => void;
  onNewMission: () => void;
  view: NavView;
  onNavigate: (view: NavView) => void;
  badges: Partial<Record<NavView, { value: number; tone: Tone }>>;
  conn: Conn;
  roomCode?: string | null;
  onAppearance: () => void;
  accountName: string | null;
  onLogout: () => void;
  /** Set when onboarding was skipped and an account can still be made. */
  onResumeOnboarding: (() => void) | null;
}

const CONN_TEXT: Record<Conn, string> = {
  connecting: 'Connecting…',
  live: 'Connected to host',
  offline: 'Host offline, retrying',
  kicked: 'Disconnected (4003)',
};

const rowClass = (selected: boolean) =>
  cx(
    'flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-[14px] transition-colors disabled:cursor-not-allowed disabled:opacity-45',
    selected ? 'bg-fg font-semibold text-canvas' : 'text-fg-muted enabled:hover:bg-hover enabled:hover:text-fg',
  );

export const Sidebar: React.FC<SidebarProps> = (p) => {
  const [labsOpen, setLabsOpen] = useState(false);
  const [allMissions, setAllMissions] = useState(false);
  const missions = allMissions ? p.missions : p.missions.slice(0, 5);

  return (
    <aside
      className={cx(
        'fixed inset-y-0 left-0 z-40 flex w-[248px] shrink-0 flex-col border-r border-line bg-canvas transition-transform duration-150 md:static md:visible md:translate-x-0',
        p.open ? 'translate-x-0 shadow-dialog' : 'invisible -translate-x-full',
      )}
      aria-label="Navigation"
    >
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 px-4">
        <Wordmark size="sm" />
        <div className="flex items-center gap-1.5">
          {p.isViewer && <RoleBadge role="viewer" />}
          <IconButton label="Close navigation" className="md:hidden" onClick={p.onClose}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>
      </div>

      <div className="px-4 pb-3">
        {p.projects.length ? (
          <div className="flex items-center gap-1">
            <label htmlFor="project-select" className="sr-only">
              Project
            </label>
            <select id="project-select" value={p.activeProject?.id ?? ''} onChange={(e) => p.onSelectProject(e.target.value)} className="field h-9 py-1 font-medium">
              {p.projects.map((proj) => (
                <option key={proj.id} value={proj.id}>
                  {proj.name}
                </option>
              ))}
            </select>
            {!p.isViewer && (
              <IconButton label="Open another repository" onClick={p.onOpenProject} className="h-9 w-9 shrink-0">
                <FolderPlus className="h-4 w-4" />
              </IconButton>
            )}
          </div>
        ) : (
          !p.isViewer && (
            <Button variant="secondary" className="w-full" icon={<FolderPlus className="h-3.5 w-3.5" />} onClick={p.onOpenProject}>
              Open repository
            </Button>
          )
        )}
        {p.activeProject && (
          <p className="mt-1.5 truncate mono text-[11px] text-fg-faint" title={p.activeProject.rootPath}>
            {p.activeProject.defaultBranch} · {p.activeProject.rootPath}
          </p>
        )}
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-4 pb-4" aria-label="Views and missions">
        {p.activeProject && (
          <>
            {NAV_GROUPS.map((group) => {
              const hasCurrent = group.items.some((i) => i.id === p.view);
              const expanded = !group.experimental || labsOpen || hasCurrent;
              return (
                <div key={group.id} className="border-t border-line pb-2.5 pt-2.5">
                  {group.experimental ? (
                    <button
                      type="button"
                      aria-expanded={expanded}
                      onClick={() => setLabsOpen((o) => !o)}
                      className="flex w-full items-center gap-1.5 rounded-sm py-1 text-[13px] font-semibold text-fg hover:text-brand-light"
                    >
                      {group.label}
                      <span className="font-normal text-fg-faint">experimental</span>
                      <ChevronRight className={cx('ml-auto h-3.5 w-3.5 text-fg-faint transition-transform', expanded && 'rotate-90')} aria-hidden="true" />
                    </button>
                  ) : (
                    <h2 className="py-1 text-[13px] font-semibold text-fg">{group.label}</h2>
                  )}
                  {expanded && (
                    <ul className="-mx-2.5 mt-0.5">
                      {group.items.map((item) => {
                        const selected = p.view === item.id;
                        const badge = p.badges[item.id];
                        const key = shortcutFor(item.id);
                        return (
                          <li key={item.id}>
                            <button
                              type="button"
                              disabled={item.needsMission && !p.activeMissionId}
                              onClick={() => p.onNavigate(item.id)}
                              aria-current={selected ? 'page' : undefined}
                              title={key ? `${item.hint} (press ${key})` : item.hint}
                              className={rowClass(selected)}
                            >
                              <span className="flex-1 truncate">{item.label}</span>
                              {badge && (selected ? <span className="mono text-[11px]">{badge.value}</span> : <Count value={badge.value} tone={badge.tone} />)}
                              {key && !badge && (
                                <span aria-hidden="true" className={cx('w-3 text-right mono text-[11px]', selected ? 'opacity-70' : 'text-fg-faint')}>
                                  {key}
                                </span>
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}

            <div className="border-t border-line pt-2.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-fg">Missions</h2>
                {!p.isViewer && (
                  <IconButton label="New mission" className="-mr-1.5 h-7 w-7" onClick={p.onNewMission}>
                    <Plus className="h-3.5 w-3.5" />
                  </IconButton>
                )}
              </div>
              <ul className="-mx-2.5">
                {missions.map((m) => {
                  const meta = missionStatusMeta(m.status);
                  const selected = p.activeMissionId === m.id;
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        onClick={() => p.onSelectMission(m.id)}
                        aria-current={selected ? 'true' : undefined}
                        title={`${m.title}, ${meta.label}`}
                        className={cx(
                          'flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-[13px] transition-colors hover:bg-hover hover:text-fg',
                          selected ? 'font-semibold text-fg' : 'text-fg-subtle',
                        )}
                      >
                        <Dot tone={meta.tone} live={meta.live} />
                        <span className="truncate">{m.title}</span>
                      </button>
                    </li>
                  );
                })}
                {p.missions.length === 0 && <li className="px-2.5 py-1.5 text-[13px] text-fg-faint">No missions yet</li>}
                {p.missions.length > 5 && (
                  <li>
                    <button type="button" onClick={() => setAllMissions((a) => !a)} className="px-2.5 py-1.5 text-[12px] text-fg-subtle underline underline-offset-2 hover:text-fg">
                      {allMissions ? 'Show fewer' : `Show all ${p.missions.length}`}
                    </button>
                  </li>
                )}
              </ul>
            </div>
          </>
        )}
      </nav>

      <div className="flex items-center gap-2 border-t border-line px-4 py-2 text-[12px] text-fg-subtle">
        <span className="flex min-w-0 items-center gap-2" role="status">
          <Dot tone={p.conn === 'live' ? 'ok' : p.conn === 'connecting' ? 'warn' : 'bad'} live={p.conn === 'connecting'} />
          <span className="truncate">{p.conn === 'live' && p.roomCode ? `Live · ${p.roomCode}` : CONN_TEXT[p.conn]}</span>
        </span>
        <IconButton label="Appearance" className="-my-1 ml-auto shrink-0" onClick={p.onAppearance}>
          <Palette className="h-4 w-4" />
        </IconButton>
        {p.accountName ? (
          <IconButton label={`Log out ${p.accountName}`} className="-my-1 -mr-2 shrink-0" onClick={p.onLogout}>
            <LogOut className="h-4 w-4" />
          </IconButton>
        ) : (
          p.onResumeOnboarding && (
            <button type="button" onClick={p.onResumeOnboarding} className="shrink-0 font-medium underline decoration-line-strong underline-offset-2 hover:text-fg">
              Account
            </button>
          )
        )}
      </div>
    </aside>
  );
};
