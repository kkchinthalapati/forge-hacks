/**
 * Theme format, parsing and derivation. Pure: no DOM, so it can be unit tested.
 *
 * A theme file only has to name three colours (canvas, fg, brand). Everything
 * else is derived, and text colours are nudged until they are readable, so an
 * imported theme can't hide an approval request or a failed check.
 */

export const COLOR_KEYS = [
  'canvas',
  'surface',
  'raised',
  'hover',
  'line',
  'lineStrong',
  'fg',
  'fgMuted',
  'fgSubtle',
  'fgFaint',
  'brand',
  'ok',
  'run',
  'warn',
  'needs',
  'bad',
] as const;

export type ColorKey = (typeof COLOR_KEYS)[number];
export type ThemeColors = Record<ColorKey, string>;
export type ThemeFonts = Partial<Record<'display' | 'sans' | 'mono', string>>;

export interface Theme {
  id: string;
  name: string;
  description?: string;
  author?: string;
  colors: ThemeColors;
  /** 2–6 colours for the temper band: the gradient on the mark, progress and dialogs. */
  temper: string[];
  /** Corner radius of cards in px. Controls and dialogs scale from it. */
  radius: number;
  fonts: ThemeFonts;
}

export interface ParsedTheme {
  theme: Theme;
  /** Plain-English remarks about what was changed or ignored. */
  notes: string[];
}

export class ThemeError extends Error {}

export const THEME_FORMAT = 'forge-theme';
export const MAX_THEME_BYTES = 512 * 1024;
const DEFAULT_RADIUS = 8;
const MAX_RADIUS = 16;

/* ---------- Colour maths ---------- */

type Rgb = [number, number, number];

const toRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const toHex = (rgb: number[]): string => `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`;

/** `amount` of `b` over `a`: 0 is all `a`, 1 is all `b`. */
export function mix(a: string, b: string, amount: number): string {
  const [x, y] = [toRgb(a), toRgb(b)];
  return toHex(x.map((c, i) => c + (y[i]! - c) * amount));
}

function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1–21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export const isDark = (colors: Pick<ThemeColors, 'canvas'>): boolean =>
  contrast(colors.canvas, '#ffffff') > contrast(colors.canvas, '#000000');

/** Text colour that reads on a solid fill. */
export const onColor = (fill: string): string => (contrast(fill, '#0b1114') >= contrast(fill, '#ffffff') ? '#0b1114' : '#ffffff');

const worst = (color: string, backgrounds: string[]) => Math.min(...backgrounds.map((bg) => contrast(color, bg)));

/** Moves a colour towards white or black until it meets `ratio` on every background. */
function readable(color: string, backgrounds: string[], ratio: number): string {
  if (worst(color, backgrounds) >= ratio) return color;
  const pole = worst('#ffffff', backgrounds) > worst('#000000', backgrounds) ? '#ffffff' : '#000000';
  for (let step = 0.04; step < 1; step += 0.04) {
    const next = mix(color, pole, step);
    if (worst(next, backgrounds) >= ratio) return next;
  }
  return pole;
}

/* ---------- Derivation ---------- */

const STATUS = {
  dark: { ok: '#5cc48b', run: '#6fb2f2', warn: '#e0ab4a', needs: '#f2894a', bad: '#f27b78' },
  light: { ok: '#17693f', run: '#1c5aa8', warn: '#7a5200', needs: '#a3420c', bad: '#b3262d' },
};

type SeedColors = Partial<ThemeColors> & Pick<ThemeColors, 'canvas' | 'fg' | 'brand'>;

export function deriveColors(seed: SeedColors): ThemeColors {
  const { canvas, fg } = seed;
  const dark = isDark(seed);
  return {
    surface: dark ? mix(canvas, fg, 0.04) : mix(canvas, '#ffffff', 0.65),
    raised: mix(canvas, fg, dark ? 0.09 : 0.03),
    hover: mix(canvas, fg, dark ? 0.14 : 0.08),
    line: mix(canvas, fg, 0.15),
    lineStrong: mix(canvas, fg, 0.28),
    fgMuted: mix(fg, canvas, 0.18),
    fgSubtle: mix(fg, canvas, 0.32),
    fgFaint: mix(fg, canvas, 0.4),
    ...STATUS[dark ? 'dark' : 'light'],
    ...seed,
  };
}

const TEXT_RATIO: Partial<Record<ColorKey, number>> = {
  fg: 7,
  fgMuted: 4.5,
  fgSubtle: 4.5,
  fgFaint: 4.5,
  ok: 4.5,
  run: 4.5,
  warn: 4.5,
  needs: 4.5,
  bad: 4.5,
};

/** Backgrounds a text colour appears on. Status text also sits on a tint of itself. */
function backgroundsFor(key: ColorKey, c: ThemeColors): string[] {
  const base = [c.canvas, c.surface, c.raised];
  return key.startsWith('fg') ? base : [...base, mix(c.surface, c[key], 0.12)];
}

export function makeReadable(colors: ThemeColors): { colors: ThemeColors; adjusted: ColorKey[] } {
  const next = { ...colors };
  const adjusted: ColorKey[] = [];
  for (const [key, ratio] of Object.entries(TEXT_RATIO) as Array<[ColorKey, number]>) {
    next[key] = readable(colors[key], backgroundsFor(key, colors), ratio);
    if (next[key] !== colors[key]) adjusted.push(key);
  }
  return { colors: next, adjusted };
}

/** CSS custom properties for a theme. Names match the tokens in index.css. */
export function themeVars(theme: Theme): Record<string, string> {
  const c = theme.colors;
  const vars: Record<string, string> = {};
  for (const key of COLOR_KEYS) vars[`--color-${kebab(key)}`] = c[key];
  vars['--color-brand-hover'] = mix(c.brand, '#ffffff', 0.18);
  vars['--color-brand-light'] = readable(c.brand, [c.canvas, c.surface, c.raised, c.hover], 4.5);
  for (const key of ['brand', 'ok', 'needs'] as const) vars[`--color-on-${key}`] = onColor(c[key]);
  vars['--color-line-hover'] = mix(c.lineStrong, c.fg, 0.25);
  vars['--color-code-add'] = mix(c.fg, c.ok, 0.4);
  vars['--color-code-del'] = mix(c.fg, c.bad, 0.4);
  vars['--temper'] = `linear-gradient(90deg, ${theme.temper.join(', ')})`;
  theme.temper.forEach((color, i) => (vars[`--temper-${i + 1}`] = color));
  vars['--radius-sm'] = `${theme.radius * 0.5}px`;
  vars['--radius-md'] = `${theme.radius * 0.75}px`;
  vars['--radius-lg'] = `${theme.radius}px`;
  vars['--radius-xl'] = `${theme.radius * 1.5}px`;
  for (const [slot, family] of Object.entries(theme.fonts)) {
    vars[`--font-${slot}`] = `"${family}", var(--font-${slot}-default)`;
  }
  return vars;
}

const kebab = (key: string) => key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);

/* ---------- Parsing ---------- */

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const HEX_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Normalises to #rrggbb, flattening any alpha onto `under`. Null when it isn't a hex colour. */
function parseHex(value: unknown, under = '#000000'): string | null {
  if (typeof value !== 'string' || !HEX_RE.test(value.trim())) return null;
  let hex = value.trim().toLowerCase();
  if (hex.length <= 5) hex = `#${[...hex.slice(1)].map((ch) => ch + ch).join('')}`;
  const solid = hex.slice(0, 7);
  return hex.length === 9 ? mix(under, solid, parseInt(hex.slice(7), 16) / 255) : solid;
}

/** JSON, plus the comments and trailing commas VS Code allows. String contents are left alone. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const noComments = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str?: string) => str ?? '');
    const clean = noComments.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, str?: string) => str ?? '');
    try {
      return JSON.parse(clean);
    } catch {
      throw new ThemeError('That is not valid JSON. Check for a missing quote, comma or bracket.');
    }
  }
}

const cleanText = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : undefined;

export const themeId = (name: string): string =>
  `custom-${
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '') || 'theme'
  }`;

export function parseTheme(text: string, fallbackName = 'Imported theme'): ParsedTheme {
  if (text.length > MAX_THEME_BYTES) throw new ThemeError('That file is too big to be a theme (over 512 KB).');
  const raw = parseJson(text);
  if (!isRecord(raw)) throw new ThemeError('A theme file must be a JSON object.');
  if (!isRecord(raw.colors)) throw new ThemeError('This file has no "colors" section, so there is nothing to import.');
  const isVsCode = raw.format !== THEME_FORMAT && Object.keys(raw.colors).some((k) => k.includes('.') || k === 'foreground');
  return isVsCode ? fromVsCode(raw, raw.colors, fallbackName) : fromForge(raw, raw.colors, fallbackName);
}

function fromForge(raw: Record<string, unknown>, rawColors: Record<string, unknown>, fallbackName: string): ParsedTheme {
  const notes: string[] = [];
  const seed: Partial<ThemeColors> = {};
  const canvas = parseHex(rawColors.canvas) ?? undefined;
  for (const key of COLOR_KEYS) {
    if (rawColors[key] === undefined) continue;
    const hex = parseHex(rawColors[key], canvas);
    if (!hex) throw new ThemeError(`"${key}" must be a hex colour such as #1c2b33.`);
    seed[key] = hex;
  }
  const missing = (['canvas', 'fg', 'brand'] as const).filter((k) => !seed[k]);
  if (missing.length) throw new ThemeError(`Missing required ${missing.length === 1 ? 'colour' : 'colours'}: ${missing.join(', ')}.`);

  const unknown = Object.keys(rawColors).filter((k) => !(COLOR_KEYS as readonly string[]).includes(k));
  if (unknown.length) notes.push(`Ignored unknown colours: ${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? '…' : ''}.`);

  let temper: string[] | undefined;
  if (raw.temper !== undefined) {
    const stops = Array.isArray(raw.temper) ? raw.temper.map((c) => parseHex(c, canvas)) : [];
    if (stops.length < 2 || stops.length > 6 || stops.includes(null)) throw new ThemeError('"temper" must be a list of 2 to 6 hex colours.');
    temper = stops as string[];
  }

  let radius = DEFAULT_RADIUS;
  if (raw.radius !== undefined) {
    if (typeof raw.radius !== 'number' || !(raw.radius >= 0 && raw.radius <= MAX_RADIUS)) {
      throw new ThemeError(`"radius" must be a number from 0 to ${MAX_RADIUS}.`);
    }
    radius = raw.radius;
  }

  const fonts: ThemeFonts = {};
  if (isRecord(raw.fonts)) {
    for (const slot of ['display', 'sans', 'mono'] as const) {
      const family = raw.fonts[slot];
      if (family === undefined) continue;
      // Names only. No URLs or CSS, so a theme can never load something remote.
      if (typeof family !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,59}$/u.test(family)) {
        throw new ThemeError(`"fonts.${slot}" must be the name of an installed font, such as "Fira Code".`);
      }
      fonts[slot] = family;
    }
  }

  return finish(raw, seed as SeedColors, { temper, radius, fonts }, notes, fallbackName);
}

function fromVsCode(raw: Record<string, unknown>, rawColors: Record<string, unknown>, fallbackName: string): ParsedTheme {
  const canvas = parseHex(rawColors['editor.background']);
  if (!canvas) throw new ThemeError('This VS Code theme does not set "editor.background", so it can\'t be converted.');
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const hex = parseHex(rawColors[key], canvas);
      if (hex) return hex;
    }
    return undefined;
  };
  const fg = pick('editor.foreground', 'foreground') ?? (isDark({ canvas }) ? '#e6e6e6' : '#1f1f1f');
  const seed: SeedColors = {
    canvas,
    fg,
    brand: pick('button.background', 'activityBarBadge.background', 'focusBorder', 'terminal.ansiBlue') ?? fg,
  };
  const optional: Partial<Record<ColorKey, string | undefined>> = {
    ok: pick('terminal.ansiGreen', 'gitDecoration.addedResourceForeground'),
    run: pick('terminal.ansiBlue'),
    warn: pick('terminal.ansiYellow', 'editorWarning.foreground'),
    bad: pick('terminal.ansiRed', 'editorError.foreground', 'errorForeground'),
  };
  for (const [key, hex] of Object.entries(optional)) if (hex) seed[key as ColorKey] = hex;
  const temper = [pick('terminal.ansiYellow'), pick('terminal.ansiRed'), pick('terminal.ansiMagenta'), pick('terminal.ansiBlue'), pick('terminal.ansiCyan')].filter(
    (c): c is string => Boolean(c),
  );
  return finish(raw, seed, { temper: temper.length >= 2 ? temper : undefined }, ['Converted from a VS Code theme.'], fallbackName);
}

function finish(
  raw: Record<string, unknown>,
  seed: SeedColors,
  extra: { temper?: string[]; radius?: number; fonts?: ThemeFonts },
  notes: string[],
  fallbackName: string,
): ParsedTheme {
  const { colors, adjusted } = makeReadable(deriveColors(seed));
  const changed = adjusted.filter((k) => seed[k]);
  if (changed.length) notes.push(`Adjusted ${changed.join(', ')} so text stays readable.`);
  const name = cleanText(raw.name, 40) ?? cleanText(fallbackName, 40) ?? 'Imported theme';
  const description = cleanText(raw.description, 120);
  const author = cleanText(raw.author, 60);
  return {
    theme: {
      id: themeId(name),
      name,
      ...(description ? { description } : {}),
      ...(author ? { author } : {}),
      colors,
      temper: extra.temper ?? [colors.brand, mix(colors.brand, colors.run, 0.5), colors.run],
      radius: extra.radius ?? DEFAULT_RADIUS,
      fonts: extra.fonts ?? {},
    },
    notes,
  };
}

/** The file a user downloads, edits and imports again. */
export function serializeTheme(theme: Theme): string {
  const { id: _id, ...rest } = theme;
  return `${JSON.stringify({ format: THEME_FORMAT, version: 1, ...rest }, null, 2)}\n`;
}
