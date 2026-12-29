# FORGE brand and themes

## The idea

A smith tempers steel by heat, reads the colour, and strikes a mark only when the
piece is sound. FORGE does the same with code: agents work in parallel, an
independent check judges the result, and a person strikes the merge.

- **Mark** (`ForgeMark.tsx`): an F built from parallel bars on a dark tile, with a
  verification check at the merge point. Its colours are fixed, so it looks the same
  in every theme. Static copies are in `apps/client/public/`.
- **Temper band**: the colours steel passes through as it is heated, from straw to
  blue. Each theme carries its own set. It colours the parallel lanes in the sign-in
  art and the theme previews. It is decoration and never signals a state.
- **Wordmark**: FORGE in Archivo, 125% width, weight 800.

## Type

| Role | Face | Class |
|---|---|---|
| Headings, big numbers | Archivo, 84% width, weight 700 | `headline` |
| Interface | Archivo | default |
| Code, paths, output | Martian Mono, 80% width | `mono` |

Both fonts are open source (OFL) and ship with the app, so nothing loads from a CDN.
Labels are written in sentence case, not capitals.

## Layout

The default look is a light editorial page: paper, ink and one blue.

- Separate sections with a 2px ink rule (`border-t-2 border-fg`) and space. Avoid a box
  around every section, and never put a card inside a card.
- Mark the selected item by inverting it (`bg-fg text-canvas`), not with a tint.
- Let one large condensed headline or numeral lead each screen. Everything else stays small.
- No gradients, glows or decorative icons. Colour on a screen should mean something.

## Colour

Use tokens (`bg-surface`, `text-fg-muted`), never hex values, or a component will break
in other themes.

| Token | Use |
|---|---|
| `canvas`, `surface`, `raised`, `hover` | Backgrounds, back to front |
| `line`, `lineStrong` | Borders |
| `fg`, `fgMuted`, `fgSubtle`, `fgFaint` | Text, strongest to weakest |
| `brand` | Primary buttons. In CSS, `brand-light` is the text-safe version |
| `ok`, `run`, `warn`, `needs`, `bad` | Status only. `needs` is reserved for "a person must act" |

## Themes

Open **Appearance** from the palette icon at the bottom of the sidebar, or press
Ctrl/⌘ K and type "theme". Built in: Broadsheet (default, light),
Temper (dark), Vellum, Blueprint, Verdigris,
Rose Gold, Carbon and Arc (high contrast). The choice is saved per browser.

### Make your own

Download the current theme, edit it, and import it again. The smallest valid theme:

```json
{
  "name": "Harbour",
  "colors": { "canvas": "#101820", "fg": "#f2f2f2", "brand": "#7fd1c7" }
}
```

Every other colour in the table above is optional and derived if missing. You can also set:

- `temper`: 2 to 6 colours for the band
- `radius`: corner size, 0 to 16
- `fonts`: `display`, `sans` and `mono`, each the name of a font installed on your computer
- `description`, `author`

Importing a theme with the same name replaces the old one.

**VS Code colour themes** import directly, comments included. Themes that only
`include` another file have no colours of their own and are refused.

**Safety.** Colours must be hex and fonts must be plain names, so a theme cannot run
code or load anything remote. Unreadable text and status colours are adjusted to at
least 4.5:1 contrast, and the import message says which.

### Add a built-in theme

Add it to `apps/client/src/lib/themes.ts`. The tests fail if any text is hard to read.
If you change Broadsheet, update the matching defaults in `index.css`; a test checks that too.
