import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, makeReadable, mix, parseTheme, serializeTheme, ThemeError, themeVars, type Theme } from '../src/lib/theme.ts';
import { BUILT_IN_THEMES } from '../src/lib/themes.ts';

const seed = { canvas: '#101820', fg: '#f2f2f2', brand: '#ff66aa' };
const file = (over: Record<string, unknown> = {}) => JSON.stringify({ format: 'forge-theme', name: 'Neon', colors: seed, ...over });

function expectReadable(t: Theme) {
  const c = t.colors;
  for (const bg of [c.canvas, c.surface, c.raised]) {
    expect(contrast(c.fg, bg)).toBeGreaterThanOrEqual(7);
    for (const k of ['fgMuted', 'fgSubtle', 'fgFaint', 'ok', 'run', 'warn', 'needs', 'bad'] as const) {
      expect(contrast(c[k], bg), `${t.name} ${k} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  }
  const vars = themeVars(t);
  for (const k of ['brand', 'ok', 'needs'] as const) {
    expect(contrast(vars[`--color-on-${k}`]!, c[k]), `${t.name} text on ${k}`).toBeGreaterThanOrEqual(4.5);
  }
}

describe('built-in themes', () => {
  it.each(BUILT_IN_THEMES.map((t) => [t.name, t] as const))('%s is readable as authored', (_name, theme) => {
    expect(makeReadable(theme.colors).adjusted).toEqual([]);
    expectReadable(theme);
  });

  it.each(BUILT_IN_THEMES.map((t) => [t.name, t] as const))('%s survives export and import', (_name, theme) => {
    const { theme: back, notes } = parseTheme(serializeTheme(theme));
    expect(notes).toEqual([]);
    expect({ ...back, id: theme.id }).toEqual(theme);
  });

  it('keeps the index.css defaults in step with the default theme', () => {
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
    for (const [name, value] of Object.entries(themeVars(BUILT_IN_THEMES[0]))) expect(css).toContain(`${name}: ${value};`);
  });
});

describe('parseTheme', () => {
  it('derives a complete, readable theme from three colours', () => {
    const { theme } = parseTheme(file());
    expect(theme.id).toBe('custom-neon');
    expectReadable(theme);
  });

  it('derives a light theme from a light canvas', () => {
    expectReadable(parseTheme(file({ colors: { canvas: '#fafafa', fg: '#222222', brand: '#0055cc' } })).theme);
  });

  it('repairs unreadable colours and says so', () => {
    const { theme, notes } = parseTheme(file({ colors: { ...seed, needs: '#141c24', fgMuted: '#18222c' } }));
    expectReadable(theme);
    expect(notes.join()).toMatch(/fgMuted, needs/);
  });

  it('accepts short hex and flattens alpha onto the canvas', () => {
    const { theme } = parseTheme(file({ colors: { ...seed, brand: '#f0a', line: '#ffffff80' } }));
    expect(theme.colors.brand).toBe('#ff00aa');
    expect(theme.colors.line).toBe(mix(seed.canvas, '#ffffff', 128 / 255));
  });

  it.each([
    ['not json', '{nope', /not valid JSON/],
    ['an array', '[]', /JSON object/],
    ['no colours', '{"name":"x"}', /no "colors"/],
    ['missing colours', file({ colors: { canvas: '#000' } }), /fg, brand/],
    ['CSS in a colour', file({ colors: { ...seed, line: 'url(https://evil.test/x)' } }), /"line" must be a hex colour/],
    ['CSS in a font', file({ fonts: { sans: 'x"; background: url(//evil.test)' } }), /fonts\.sans/],
    ['CSS in the temper band', file({ temper: ['#fff', 'red); color: url(x'] }), /temper/],
    ['a silly radius', file({ radius: 900 }), /radius/],
    ['an oversized file', `"${'x'.repeat(600_000)}"`, /too big/],
  ])('rejects %s', (_label, text, message) => {
    expect(() => parseTheme(text)).toThrow(ThemeError);
    expect(() => parseTheme(text)).toThrow(message);
  });

  it('converts a commented VS Code theme', () => {
    const { theme, notes } = parseTheme(
      `{
        // A comment, and a "//" inside a string below
        "name": "Night // Owl",
        "type": "dark",
        "colors": {
          "editor.background": "#011627",
          "editor.foreground": "#d6deeb",
          "button.background": "#7e57c2cc", /* alpha */
          "terminal.ansiGreen": "#22da6e",
        },
      }`,
    );
    expect(theme.name).toBe('Night // Owl');
    expect(theme.colors.canvas).toBe('#011627');
    expect(theme.colors.ok).toBe('#22da6e');
    expect(notes[0]).toMatch(/VS Code/);
    expectReadable(theme);
  });

  it('explains a VS Code theme with no background', () => {
    expect(() => parseTheme('{"colors":{"sideBar.background":"#000"}}')).toThrow(/editor\.background/);
  });
});
