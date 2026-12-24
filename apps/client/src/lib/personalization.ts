import type { OnboardingPreferences } from './api.ts';

/** Personalization: density + motion. (Themes live in BST's theme system.)
 *  Saved on the host via onboarding preferences; cached locally so the
 *  right density/motion applies before login / for guests on this machine. */

const CACHE_KEY = 'forge.personalization.v1';

type LookPrefs = Pick<OnboardingPreferences, 'density' | 'reduceMotion'>;

export function applyPersonalization(prefs: LookPrefs): void {
  const root = document.documentElement;
  root.dataset.density = prefs.density;
  root.dataset.reduceMotion = String(prefs.reduceMotion);
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({
      density: prefs.density, reduceMotion: prefs.reduceMotion,
    }));
  } catch { /* private mode */ }
}

/** Apply the locally cached density/motion immediately (pre-login), if any. */
export function applyCachedPersonalization(): void {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (raw) applyPersonalization(JSON.parse(raw) as LookPrefs);
  } catch { /* corrupt cache: keep defaults */ }
}

export function downloadJson(filename: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}
