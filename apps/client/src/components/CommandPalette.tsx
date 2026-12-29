import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HookPolicy, RoomParticipant, Task } from '@forge/protocol';
import {
  ArrowRightLeft,
  BookOpen,
  Cpu,
  FileDiff,
  FolderPlus,
  LayoutList,
  Network,
  Palette,
  Plus,
  Search,
  Share2,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  UserCheck,
  Zap,
} from 'lucide-react';
import { DEFAULT_HOOK_RECIPES, roleLabel, taskStatusMeta } from '../lib/status.ts';
import { themeVars } from '../lib/theme.ts';
import { BUILT_IN_THEMES } from '../lib/themes.ts';
import { selectTheme, useThemes } from '../lib/themeStore.ts';
import type { NavView } from '../lib/workflow.ts';
import { Badge, Dot, Kbd, ParticipantAvatar, cx } from './ui.tsx';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  hasProject: boolean;
  hasMission: boolean;
  canAddTask: boolean;
  isViewer: boolean;
  activeView: NavView;
  tasks: Task[];
  participants: RoomParticipant[];
  selfParticipantId: string | null;
  followingId: string | null;
  hookPolicies: HookPolicy[];
  onNavigate: (view: NavView, taskId?: string) => void;
  onSelectTask: (taskId: string) => void;
  onFollowParticipant: (p: RoomParticipant) => void;
  onOpenShare: () => void;
  onOpenAppearance: () => void;
  onOpenNewMission: () => void;
  onOpenNewTask: () => void;
  onOpenNewProject: () => void;
  onOpenHandoff: () => void;
  onVerifyAudit: () => void;
  onTestApprovalGate: () => void;
  onTogglePolicy: (ruleKey: string, nextEnabled: boolean) => void;
}

type Category = 'Navigation' | 'Actions' | 'Themes' | 'Hook Recipes' | 'Tasks' | 'Participants';

interface CommandItem {
  id: string;
  category: Category;
  label: string;
  sublabel?: string;
  keywords: string;
  icon: React.ReactNode;
  right?: React.ReactNode;
  disabled?: boolean;
  run: () => void;
}

const CATEGORY_ORDER: Category[] = ['Navigation', 'Actions', 'Tasks', 'Participants', 'Hook Recipes', 'Themes'];

/** Scores a fuzzy match (exact > prefix > word boundary > subsequence). Returns -1 for no match. */
function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = target.toLowerCase();
  const exactIdx = t.indexOf(q);
  if (exactIdx === 0) return 1000 - t.length;
  if (exactIdx > 0) {
    const prev = t[exactIdx - 1]!;
    const isBoundary = prev === ' ' || prev === '-' || prev === '/' || prev === ':' || prev === '_';
    return (isBoundary ? 820 : 650) - exactIdx;
  }
  // Subsequence match
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      const isBoundary = ti === 0 || ' -/_:'.includes(t[ti - 1]!);
      score += 10 + consecutive * 6 + (isBoundary ? 14 : 0);
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : -1;
}

const NAV_ITEMS: Array<{ id: NavView; label: string; hint: string; shortcut: string; icon: React.ReactNode; needsMission: boolean }> = [
  { id: 'mission', label: 'Mission Control', hint: 'Overview, plan & live progress', shortcut: '1', icon: <LayoutList className="h-4 w-4" />, needsMission: true },
  { id: 'graph', label: 'Task Graph', hint: 'Parallel columns & dependencies', shortcut: '2', icon: <Network className="h-4 w-4" />, needsMission: true },
  { id: 'conflicts', label: 'Conflicts', hint: 'Overlapping paths & live diff collisions', shortcut: '3', icon: <ShieldAlert className="h-4 w-4" />, needsMission: true },
  { id: 'review', label: 'Review & Merge', hint: 'Independent checks, diffs & merge', shortcut: '4', icon: <FileDiff className="h-4 w-4" />, needsMission: true },
  { id: 'fleet', label: 'Agent Fleet', hint: 'Live agent terminals & stdin', shortcut: '5', icon: <Cpu className="h-4 w-4" />, needsMission: true },
  { id: 'hooks', label: 'Hooks & Rules', hint: 'Live timeline, SHA-256 replay & guardrails', shortcut: '6', icon: <Shield className="h-4 w-4" />, needsMission: false },
  { id: 'context', label: 'Project Context', hint: 'Shared decisions & conventions', shortcut: '7', icon: <BookOpen className="h-4 w-4" />, needsMission: false },
];

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  hasProject,
  hasMission,
  canAddTask,
  isViewer,
  activeView,
  tasks,
  participants,
  selfParticipantId,
  followingId,
  hookPolicies,
  onNavigate,
  onSelectTask,
  onFollowParticipant,
  onOpenShare,
  onOpenAppearance,
  onOpenNewMission,
  onOpenNewTask,
  onOpenNewProject,
  onOpenHandoff,
  onVerifyAudit,
  onTestApprovalGate,
  onTogglePolicy,
}) => {
  const themes = useThemes();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const listboxId = useId();
  const titleId = useId();

  useLayoutEffect(() => {
    if (!open) return;
    restoreFocusRef.current = true;
    const prev = document.activeElement as HTMLElement | null;
    setQuery('');
    setActiveIndex(0);
    // Focus synchronously on open so immediate typing never drops keystrokes.
    inputRef.current?.focus();
    return () => {
      // Skip restoring focus to the palette trigger after running a command so an
      // in-flight Enter keyup cannot immediately re-click the trigger and reopen it.
      if (restoreFocusRef.current) {
        prev?.focus?.();
      }
    };
  }, [open]);

  const allItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [];

    if (hasProject) {
      for (const n of NAV_ITEMS) {
        const disabled = n.needsMission && !hasMission;
        items.push({
          id: `nav:${n.id}`,
          category: 'Navigation',
          label: n.label,
          sublabel: disabled ? 'Requires an active mission' : n.hint,
          keywords: `${n.label} ${n.hint} ${n.id} view go to`,
          icon: n.icon,
          disabled,
          right: (
            <div className="flex items-center gap-1.5">
              {activeView === n.id && <Badge tone="run" className="h-[18px] text-[10px]">Current</Badge>}
              <Kbd>{n.shortcut}</Kbd>
            </div>
          ),
          run: () => onNavigate(n.id),
        });
      }
    }

    // Quick Actions
    items.push({
      id: 'action:share',
      category: 'Actions',
      label: 'Share Room / QR Invite',
      sublabel: 'Create invite link, QR code, or connect Claude Code',
      keywords: 'share room invite qr link e2ee lan claude code connect',
      icon: <Share2 className="h-4 w-4" />,
      run: onOpenShare,
    });
    items.push({
      id: 'action:appearance',
      category: 'Actions',
      label: 'Appearance',
      sublabel: `Change or import a theme · ${themes.active.name}`,
      keywords: 'appearance theme themes import colours colors dark light mode font vs code',
      icon: <Palette className="h-4 w-4" />,
      run: onOpenAppearance,
    });
    for (const theme of [...BUILT_IN_THEMES, ...themes.custom]) {
      items.push({
        id: `theme:${theme.id}`,
        category: 'Themes',
        label: `Theme: ${theme.name}`,
        sublabel: theme.description,
        keywords: `theme appearance ${theme.name}`,
        icon: <span className="temper h-4 w-4 rounded-sm" style={{ '--temper': themeVars(theme)['--temper'] } as React.CSSProperties} />,
        right: theme.id === themes.active.id ? <Badge className="h-[18px] text-[10px]">Current</Badge> : undefined,
        run: () => selectTheme(theme),
      });
    }

    if (hasProject) {
      items.push({
        id: 'action:verify-audit',
        category: 'Actions',
        label: 'Verify Audit Chain',
        sublabel: 'Recompute SHA-256 chain integrity across hook events',
        keywords: 'verify audit chain sha-256 sha256 tamper integrity hooks replay',
        icon: <Shield className="h-4 w-4 text-ok" />,
        run: onVerifyAudit,
      });

      if (!isViewer) {
        items.push({
          id: 'action:test-gate',
          category: 'Actions',
          label: 'Test Approval Gate',
          sublabel: 'Fire a live PreToolUse probe to trigger Needs You across screens',
          keywords: 'test approval gate probe pretooluse bash needs you banner live demo',
          icon: <Zap className="h-4 w-4 text-needs" />,
          right: <Badge tone="needs" className="h-[18px] text-[10px]">Live</Badge>,
          run: onTestApprovalGate,
        });

        items.push({
          id: 'action:handoff',
          category: 'Actions',
          label: 'Pass the Baton',
          sublabel: 'Hand off task context, branch state, and key decisions',
          keywords: 'pass baton handoff transfer teammate agent',
          icon: <ArrowRightLeft className="h-4 w-4 text-run" />,
          run: onOpenHandoff,
        });

        items.push({
          id: 'action:new-mission',
          category: 'Actions',
          label: 'New Mission',
          sublabel: 'Propose parallel tasks from a goal description',
          keywords: 'new mission create plan goal',
          icon: <Plus className="h-4 w-4" />,
          run: onOpenNewMission,
        });

        if (canAddTask) {
          items.push({
            id: 'action:new-task',
            category: 'Actions',
            label: 'New Task',
            sublabel: 'Add a task to the current mission plan',
            keywords: 'new task add create plan',
            icon: <Plus className="h-4 w-4" />,
            run: onOpenNewTask,
          });
        }
      }
    }

    if (!isViewer) {
      items.push({
        id: 'action:open-repo',
        category: 'Actions',
        label: 'Open Repository',
        sublabel: 'Point FORGE at another local Git repository',
        keywords: 'open repository project git repo',
        icon: <FolderPlus className="h-4 w-4" />,
        run: onOpenNewProject,
      });
    }

    // Hook Policy Recipe Toggles (owner/editor only)
    if (hasProject && !isViewer) {
      const byKey = new Map(hookPolicies.map((p) => [p.ruleKey, p]));
      const merged = DEFAULT_HOOK_RECIPES.map((def) => {
        const live = byKey.get(def.ruleKey);
        return {
          ruleKey: def.ruleKey,
          name: live?.name ?? def.name,
          eventType: live?.eventType ?? def.eventType,
          enabled: live?.enabled ?? false,
        };
      });
      for (const p of hookPolicies) {
        if (!DEFAULT_HOOK_RECIPES.some((d) => d.ruleKey === p.ruleKey)) {
          merged.push({ ruleKey: p.ruleKey, name: p.name, eventType: p.eventType, enabled: p.enabled });
        }
      }
      for (const p of merged) {
        items.push({
          id: `policy:${p.ruleKey}`,
          category: 'Hook Recipes',
          label: `Toggle Hook Recipe: ${p.name}`,
          sublabel: `${p.eventType} · currently ${p.enabled ? 'enabled' : 'disabled'}`,
          keywords: `toggle hook recipe guardrail policy rule ${p.name} ${p.ruleKey} ${p.eventType}`,
          icon: <SlidersHorizontal className="h-4 w-4" />,
          right: (
            <Badge tone={p.enabled ? 'ok' : 'faint'} className="h-[18px] mono text-[10px] uppercase">
              {p.enabled ? 'on' : 'off'}
            </Badge>
          ),
          run: () => onTogglePolicy(p.ruleKey, !p.enabled),
        });
      }
    }

    // Tasks
    for (const task of tasks) {
      const meta = taskStatusMeta(task.status);
      items.push({
        id: `task:${task.id}`,
        category: 'Tasks',
        label: task.title,
        sublabel: task.ownedPaths.length ? task.ownedPaths.slice(0, 2).join(', ') : meta.label,
        keywords: `${task.title} ${task.status} ${meta.label} ${task.ownedPaths.join(' ')} task`,
        icon: <Dot tone={meta.tone} live={meta.live} className="h-2 w-2" />,
        right: (
          <Badge tone={meta.tone} className="h-[18px] text-[10px]">
            {meta.label}
          </Badge>
        ),
        run: () => onSelectTask(task.id),
      });
    }

    // Participants (Follow Mode)
    for (const p of participants) {
      const isSelf = p.id === selfParticipantId;
      if (isSelf) continue;
      const isFollowing = followingId === p.id;
      items.push({
        id: `participant:${p.id}`,
        category: 'Participants',
        label: isFollowing ? `Stop following ${p.displayName}` : `Follow ${p.displayName}`,
        sublabel: `${p.kind === 'agent' ? 'Agent' : roleLabel(p.role)}${p.activeView ? ` · viewing ${p.activeView}` : ''}`,
        keywords: `follow participant teammate agent user ${p.displayName} ${p.role} ${p.activeView ?? ''}`,
        icon: isFollowing ? (
          <UserCheck className="h-4 w-4 text-run" />
        ) : (
          <ParticipantAvatar name={p.displayName} kind={p.kind} color={p.color} status={p.status} size="sm" />
        ),
        right: isFollowing ? (
          <Badge tone="run" className="h-[18px] text-[10px]">Following</Badge>
        ) : (
          <span className="text-[11px] text-fg-faint">Follow</span>
        ),
        run: () => onFollowParticipant(p),
      });
    }

    return items;
  }, [
    hasProject,
    hasMission,
    canAddTask,
    isViewer,
    activeView,
    tasks,
    participants,
    selfParticipantId,
    followingId,
    hookPolicies,
    onNavigate,
    onSelectTask,
    onFollowParticipant,
    themes,
    onOpenShare,
    onOpenAppearance,
    onOpenNewMission,
    onOpenNewTask,
    onOpenNewProject,
    onOpenHandoff,
    onVerifyAudit,
    onTestApprovalGate,
    onTogglePolicy,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim();
    const matched = allItems
      .map((item, idx) => {
        const score = q
          ? Math.max(fuzzyScore(q, item.label) * 1.3, fuzzyScore(q, `${item.category} ${item.keywords}`))
          : 0;
        return { item, score, idx };
      })
      .filter((entry) => entry.score >= 0);

    if (q) {
      matched.sort((a, b) => b.score - a.score || a.idx - b.idx);
      return matched.map((m) => m.item);
    }

    // Group in canonical order when query is empty
    const ordered: CommandItem[] = [];
    for (const cat of CATEGORY_ORDER) {
      for (const item of allItems) {
        if (item.category === cat) ordered.push(item);
      }
    }
    return ordered;
  }, [allItems, query]);

  // Keep activeIndex pointing at a valid non-disabled option.
  const selectableIndices = useMemo(
    () => filtered.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0),
    [filtered],
  );

  useEffect(() => {
    if (selectableIndices.length === 0) {
      setActiveIndex(-1);
    } else if (!selectableIndices.includes(activeIndex)) {
      setActiveIndex(selectableIndices[0]!);
    }
  }, [selectableIndices, activeIndex]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cmd-idx="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  if (!open) return null;

  const moveSelection = (delta: 1 | -1) => {
    if (selectableIndices.length === 0) return;
    const curPos = selectableIndices.indexOf(activeIndex);
    const nextPos = curPos < 0 ? 0 : (curPos + delta + selectableIndices.length) % selectableIndices.length;
    setActiveIndex(selectableIndices[nextPos]!);
  };

  const executeItem = (item: CommandItem | undefined) => {
    if (!item || item.disabled) return;
    restoreFocusRef.current = false;
    setQuery('');
    item.run();
    onCloseRef.current();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      executeItem(filtered[activeIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    }
  };

  // Preserve visual section headings only when query is blank.
  const showGroups = !query.trim();
  const activeOptionId = activeIndex >= 0 && filtered[activeIndex] ? `${listboxId}-${activeIndex}` : undefined;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/65 px-3 pt-[10vh] pb-6 sm:px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[min(78vh,560px)] w-full max-w-[580px] flex-col overflow-hidden rounded-xl border border-line-strong bg-surface shadow-dialog"
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className="sr-only">
          Command palette
        </h2>

        {/* Search input */}
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-fg-faint" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            placeholder="Jump to view, task, teammate, or run an action…"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-fg placeholder:text-fg-faint focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="rounded px-1.5 py-0.5 text-[11px] text-fg-faint hover:bg-hover hover:text-fg"
            >
              Clear
            </button>
          )}
          <Kbd>Esc</Kbd>
        </div>

        {/* Results */}
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="Commands"
          className="min-h-0 flex-1 overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="px-4 py-10 text-center text-[12.5px] text-fg-faint">
              No matches for <span className="text-fg-muted">&ldquo;{query}&rdquo;</span>
            </div>
          ) : (
            filtered.map((item, idx) => {
              const prevCategory = idx > 0 ? filtered[idx - 1]!.category : null;
              const showHeader = showGroups && item.category !== prevCategory;
              const isActive = idx === activeIndex;
              return (
                <React.Fragment key={item.id}>
                  {showHeader && (
                    <div className="px-2.5 pb-1 pt-2.5 text-[10.5px] font-medium text-fg-faint first:pt-1">
                      {item.category}
                    </div>
                  )}
                  <button
                    id={`${listboxId}-${idx}`}
                    data-cmd-idx={idx}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    disabled={item.disabled}
                    onMouseEnter={() => {
                      if (!item.disabled) setActiveIndex(idx);
                    }}
                    onClick={() => executeItem(item)}
                    className={cx(
                      'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                      isActive ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-raised',
                    )}
                  >
                    <span className={cx('flex h-6 w-6 shrink-0 items-center justify-center', isActive ? 'text-fg' : 'text-fg-subtle')}>
                      {item.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-medium">{item.label}</span>
                      {item.sublabel && (
                        <span className="block truncate text-[11px] text-fg-faint">{item.sublabel}</span>
                      )}
                    </span>
                    {item.right && <span className="shrink-0">{item.right}</span>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        {/* Footer hints */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-canvas/60 px-3.5 py-2 text-[11px] text-fg-faint">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>Enter</Kbd> run
            </span>
          </div>
          {isViewer ? (
            <span className="text-fg-subtle">Read-only viewer · mutating actions hidden</span>
          ) : (
            <span className="mono text-[10.5px] text-fg-faint">{filtered.length} commands</span>
          )}
        </div>
      </div>
    </div>
  );
};
