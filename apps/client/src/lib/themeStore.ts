import { useSyncExternalStore } from 'react';
import { isDark, parseTheme, serializeTheme, themeVars, type ParsedTheme, type Theme } from './theme.ts';
import { BUILT_IN_THEMES } from './themes.ts';

const ACTIVE_KEY = 'forge.theme';
const CUSTOM_KEY = 'forge.themes';
const DEFAULT_THEME = BUILT_IN_THEMES[0];

interface ThemeState {
  active: Theme;
  custom: Theme[];
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** False when the browser refuses to store it (private mode, full quota). */
function write(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Stored themes go through the same parser as imports, so edited or stale storage can't break the UI. */
function loadCustom(): Theme[] {
  try {
    const list: unknown = JSON.parse(read(CUSTOM_KEY) ?? '[]');
    if (!Array.isArray(list)) return [];
    return list.flatMap((item) => {
      try {
        return [parseTheme(String(item)).theme];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

function load(): ThemeState {
  const custom = loadCustom();
  const id = read(ACTIVE_KEY);
  return { custom, active: [...BUILT_IN_THEMES, ...custom].find((t) => t.id === id) ?? DEFAULT_THEME };
}

let state = load();
let appliedVars: string[] = [];
const listeners = new Set<() => void>();

function apply(theme: Theme): void {
  const root = document.documentElement;
  for (const name of appliedVars) root.style.removeProperty(name);
  const vars = themeVars(theme);
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  appliedVars = Object.keys(vars);
  const scheme = isDark(theme.colors) ? 'dark' : 'light';
  root.style.colorScheme = scheme;
  root.dataset.theme = theme.id;
  root.classList.toggle('dark', scheme === 'dark');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.colors.surface);
}

function update(next: ThemeState): void {
  state = next;
  apply(next.active);
  listeners.forEach((fn) => fn());
}

/** Call once before the first render. Also follows theme changes made in other tabs. */
export function initTheme(): void {
  apply(state.active);
  window.addEventListener('storage', (e) => {
    if (e.key === ACTIVE_KEY || e.key === CUSTOM_KEY || e.key === null) update(load());
  });
}

export function useThemes(): ThemeState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

export function selectTheme(theme: Theme): boolean {
  update({ ...state, active: theme });
  return write(ACTIVE_KEY, theme.id);
}

const saveCustom = (custom: Theme[]) => write(CUSTOM_KEY, JSON.stringify(custom.map(serializeTheme)));

/** Adds and activates a theme. A theme with the same name is replaced. Throws ThemeError on bad input. */
export function importTheme(text: string, fallbackName?: string): ParsedTheme & { replaced: boolean; saved: boolean } {
  const parsed = parseTheme(text, fallbackName);
  const replaced = state.custom.some((t) => t.id === parsed.theme.id);
  const custom = [...state.custom.filter((t) => t.id !== parsed.theme.id), parsed.theme];
  update({ custom, active: parsed.theme });
  const saved = saveCustom(custom) && write(ACTIVE_KEY, parsed.theme.id);
  return { ...parsed, replaced, saved };
}

export function removeTheme(id: string): void {
  const custom = state.custom.filter((t) => t.id !== id);
  const active = state.active.id === id ? DEFAULT_THEME : state.active;
  update({ custom, active });
  saveCustom(custom);
  write(ACTIVE_KEY, active.id);
}

export function downloadTheme(theme: Theme): void {
  const url = URL.createObjectURL(new Blob([serializeTheme(theme)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${theme.id.replace(/^custom-/, '')}.forge-theme.json`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
