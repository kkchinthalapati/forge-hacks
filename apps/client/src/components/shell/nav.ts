import type { NavView } from '../../lib/workflow.ts';

export interface NavItem {
  id: NavView;
  label: string;
  hint: string;
  /** Hidden behind an active mission. */
  needsMission: boolean;
  /** Lays itself out inside the viewport instead of scrolling the page. */
  fullHeight?: boolean;
  /** Fills the main area edge to edge, like an editor window. */
  bleed?: boolean;
}

export interface NavGroup {
  id: 'mission' | 'team' | 'workspace' | 'labs';
  label: string;
  /** Collapsed until opened, and labelled experimental. */
  experimental?: boolean;
  items: NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'mission',
    label: 'Mission',
    items: [
      { id: 'mission', label: 'Mission Control', hint: 'Live board, plan and next step', needsMission: true },
      { id: 'graph', label: 'Task Graph', hint: 'Parallel columns and dependencies', needsMission: true },
      { id: 'conflicts', label: 'Conflicts', hint: 'Overlapping paths and live diff collisions', needsMission: true },
      { id: 'review', label: 'Review & Merge', hint: 'Independent checks, diffs and merge', needsMission: true, fullHeight: true },
      { id: 'replay', label: 'Replay', hint: 'Step through what happened in this mission', needsMission: false },
    ],
  },
  {
    id: 'team',
    label: 'Team',
    items: [
      { id: 'collab', label: 'Collab IDE', hint: 'Edit files together', needsMission: false, fullHeight: true, bleed: true },
      { id: 'fleet', label: 'Agent Fleet', hint: 'Live agent terminals and input', needsMission: true, fullHeight: true },
      { id: 'hooks', label: 'Hooks & Rules', hint: 'Every tool call, replay and guardrails', needsMission: false },
      { id: 'context', label: 'Project Context', hint: 'Shared decisions and conventions', needsMission: false },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    items: [
      { id: 'workbench', label: 'Workbench', hint: 'Editor, terminal and Git', needsMission: false, fullHeight: true, bleed: true },
      { id: 'agents-auto', label: 'Agents & Auto', hint: 'Providers, budgets, MCP and schedules', needsMission: false, fullHeight: true },
      { id: 'design-browser', label: 'Design Browser', hint: 'Annotate a running preview', needsMission: false, fullHeight: true },
    ],
  },
  {
    id: 'labs',
    label: 'Labs',
    experimental: true,
    items: [
      { id: 'plugins', label: 'Plugins', hint: 'Experimental: sandboxed extensions', needsMission: false, fullHeight: true },
      { id: 'ssh', label: 'SSH Workspaces', hint: 'Experimental: pinned remote hosts', needsMission: false, fullHeight: true },
    ],
  },
];

/** Sidebar order. Keys 1 to 9 open the first nine. */
export const NAV: readonly NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

export const navItem = (id: NavView): NavItem => NAV.find((n) => n.id === id)!;

export const shortcutFor = (id: NavView): string | null => {
  const i = NAV.findIndex((n) => n.id === id);
  return i >= 0 && i < 9 ? String(i + 1) : null;
};
