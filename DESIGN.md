# VoxForge Design System — "Forge Instrument"

> Source of truth for the VoxForge studio UI (`ui/`). Every visual decision is
> calibrated against this file. If code and this doc disagree, the doc wins and
> the code gets fixed. Last reviewed: 2026-12-18.

## What we are

VoxForge is a **precision audio instrument**, not a marketing dashboard. The UI
should feel like a piece of studio hardware you trust with a paying client's
deliverable: dense, calm, legible, deliberate. Think Elektron/Rossum hardware,
Ableton, and Linear — never a generic "AI SaaS" admin panel.

## Non-negotiables (the anti-slop rules)

1. **One hero accent.** Forge amber is the only saturated brand color, and it is
   reserved for primary actions, active navigation/tabs, focus rings, live
   progress, and the current selection. Everything else is ink, hairline, or a
   muted functional status color used only for real status.
2. **No emoji in controls, labels, buttons, or headers.** Icons are `lucide-react`,
   always a consistent size/stroke. No `Sparkles` / `Wand2` "magic AI" iconography.
   Emoji only inside user-generated content.
3. **No decorative ALL-CAPS.** Uppercase + wide tracking is reserved for tiny
   overline labels via the single `.vf-label` class. Section headings are sentence
   case in a real type size. If a label needs tracking to read, it is too small.
4. **Type has a scale.** Never `text-[10px]`/`text-[11px]` one-offs. Use the scale:
   `text-2xs`, `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl`, `text-2xl`.
5. **Density with air.** Tight in tables and toolbars, generous between regions.
   4px base grid. Region padding 20–32px, control padding 8–12px.
6. **Flat panels, hairline borders.** Surfaces separate by one deliberate value
   step and a single 1px `--vf-line`. No decorative gradients, glows, or content
   shadows. Shadows belong to overlays (menus, popovers, modals).
7. **Tokens, not hex.** Components use Tailwind tokens (`bg-surface`, `bg-well`,
   `text-content-secondary`, `border-line`, `text-brand`) that resolve to CSS vars.
   Hardcoded hex is a bug. (Literal colors inside SVG/canvas megafunctions are the
   only exception, because they cannot read CSS vars.)
8. **Monospace is for data**, not decoration: IDs, numbers, code, endpoints,
   measurements. Prose is Inter.
9. **Contrast floors.** Body/muted text ≥ 4.5:1 on its surface. The muted token is
   calibrated against the lightest surface it sits on (`#8F8F98` on `#28282C` =
   4.58:1; 5.13:1 on `#1F1F22`; 5.69:1 on `#151516`). Re-measure if you change it.
10. **Status is dot + word.** Functional colors (emerald, caution, rose) mark real
    state only — never decorative fills, pills, or tinted cards. Always pair color
    with an icon or a word.
11. **Motion is quiet.** 120–200ms, ease-out, only for state change. Honor
    `prefers-reduced-motion`.

## Color — graphite console with warm forge amber

Neutrals are a warm-neutral graphite ramp (no slate/indigo/blue cast). Defined in
`ui/src/index.css` `:root` and surfaced to Tailwind in `ui/tailwind.config.js`.

| Token | Hex | Use |
| --- | --- | --- |
| `--vf-ink-1000` | `#070708` | Window/chrome backdrop, deepest wells, modal scrim |
| `--vf-app` | `#0B0B0C` | App background |
| `--vf-ink-900` | `#111112` | Inset bars, panel headers, table headers |
| `--vf-surface` | `#151516` | Panels, cards, modal bodies |
| `--vf-surface-2` | `#1B1B1D` | Nested cards/rows sitting on a panel |
| `--vf-well` | `#0E0E0F` | Deep inset wells, inputs, code blocks, empty states |
| `--vf-elevated` | `#1F1F22` | Raised controls, hover, selected rows |
| `--vf-raised` | `#28282C` | Active controls, button hover |
| `--vf-line` | `#26262A` | Hairline border (the only default border) |
| `--vf-line-strong` | `#3C3C42` | Focused/selected borders |
| `--vf-text` | `#F2F2F3` | Primary text |
| `--vf-text-secondary` | `#ABABB3` | Secondary text |
| `--vf-text-muted` | `#8F8F98` | Muted/tertiary labels (AA on all surfaces) |
| `--vf-amber` | `#F5A524` | Hero accent: primary action, active, focus |
| `--vf-amber-strong` | `#FFBC58` | Hover on accent / accent text on dark |
| `--vf-cyan` | `#9A9AA2` | Buffer/info slot — **neutralized** to graphite |
| `--vf-emerald` | `#4CC38A` | Success / ready / clean signal |
| `--vf-warn` | `#E3B341` | Warning / caution / pending setup |
| `--vf-rose` | `#E5686B` | Danger / destructive / failed |

Rules:

- `--vf-cyan`/`info` is a legacy slot kept neutral so no blue leaks back in. Do not
  reintroduce a colored info accent; informational UI uses neutral text and hairlines.
- **Amber usage:** `.vf-btn-primary`, active nav rail indicator, active tab underline,
  focus ring, live progress bars, unsaved/active selection outlines. Amber-tinted
  fills (`.vf-tint-brand`) are reserved for true active/selected state, not generic
  icons, badges, or decorative cards.
- **Status usage:** dots (`.vf-status-dot`), small inline alerts, and one-line
  status text only. No large tinted success/danger panels.
- **Danger buttons:** prefer `.vf-btn vf-tint-danger` (bordered tint) for destructive
  actions instead of solid red fills.

## Typography

- **UI / prose:** Inter Variable (self-hosted, `@fontsource-variable/inter`).
- **Data / code:** JetBrains Mono Variable (self-hosted).
- **Script fallbacks:** Inter and JetBrains Mono are Latin-only. Voice names and
  language lists carry Malayalam, Devanagari, Tamil, Telugu, Kannada, Bengali,
  Gujarati, Gurmukhi and Arabic, so self-hosted `Noto Sans <Script>` variable faces
  sit in `--vf-font-sans` immediately after Inter. Never let a complex script fall
  through to an un-hinted OS font — it renders muddy at 12.5px list size. Ship a
  Noto face (imported in `ui/src/main.tsx`, added to the stack) before shipping a
  new script; the `unicode-range` in the font package means the subset only loads
  when text in that script is on screen.
- **Numbers:** `.vf-tnum` (`font-variant-numeric: tabular-nums`) on any column of figures.

Scale (px / line-height):

| Class | Size | Use |
| --- | --- | --- |
| `text-2xs` | 11 / 16 | Overlines, meta, table column headers |
| `text-xs` | 12.5 / 18 | Dense UI, secondary rows, buttons |
| `text-sm` | 13.5 / 20 | Default body, form labels, list rows |
| `text-base` | 15 / 22 | Panel titles, prose |
| `text-lg` | 17 / 24 | Section titles |
| `text-xl` | 20 / 28 | Page titles |
| `text-2xl` | 24 / 32 | Empty-state / hero |

`.vf-label` = `text-2xs`, `font-semibold`, `letter-spacing: 0.1em`, `uppercase`,
`text-muted`. Only for overlines; never for a section heading.

## Geometry, elevation, motion

- Radii: `rounded` 4, `rounded-md` 6, `rounded-lg` 8. Do **not** use `rounded-xl`
  (12), `rounded-2xl` (16), or `rounded-full` for content panels. Modals, panels,
  cards, and wells cap at `rounded-lg`; small controls and chips use 4–6px.
- Spacing on a 4px grid. Region gap 20–32px; intra-control 6–10px.
- Elevation: panels are flat (hairline only). `--vf-shadow-1` / `shadow-elev1` for
  subtle raised controls; `shadow-elev2` or `shadow-xl` for menus, popovers, and
  modal overlays only. `--vf-ring` is the single focus treatment.
- Motion: `--vf-dur-fast` 120ms, `--vf-dur` 180ms, `--vf-ease` `cubic-bezier(.2,.7,.3,1)`.
  Animate opacity/transform/background only. No decorative pulses/glows outside
  active progress or recording indicators.

## Shared classes (defined in `ui/src/index.css`)

- `.vf-panel` / `.vf-panel-flat` — surface + hairline + 8px radius (no shadow)
- `.vf-inset` — deep well + hairline + 6px radius
- `.vf-panel-header` — 36px inset panel header strip (sentence-case title)
- `.vf-btn` + `.vf-btn-primary` / `.vf-btn-quiet` / `.vf-icon-btn`
- `.vf-segment` / `.vf-segment-item` — compact segmented control
- `.vf-tab` (+ `.is-active`) — underlined tab strip
- `.vf-input` — text/select/textarea base (focus amber ring)
- `.vf-label`, `.vf-chip` (+ `.vf-chip-amber` / `.vf-chip-success`), `.vf-tnum`
- `.vf-status` / `.vf-status-dot` — dot + word status lamp
- `.vf-tint-brand` / `.vf-tint-danger` — reserved state fills (active/alert)
- `.vf-scroll` / `.vf-scroll-none` — subtle scrollbar; `:focus-visible` ring is global
- `.vf-divide` — hairline separators

## Layout shell

```
┌───────────────┬──────────────────────────────────────┐
│ TitleBar (desktop only, drag region, 30–36px)        │
├───────────────┼──────────────────────────────────────┤
│ Sidebar rail  │ TopContextBar (44px): breadcrumb ·   │
│ 196px / 56px  │ hardware status · search · dictate · │
│ Studio        │ MCP beacon                           │
│  Voice Lab    ├──────────────────────────────────────┤
│  Timeline     │ ScreenHeader (title · description ·  │
│  Canvas       │ actions)                             │
│  Workflows    ├──────────────────────────────────────┤
│ Infrastructure│ Screen content (scroll region)       │
│  Catalog      │                                      │
│  Hardware     │                                      │
│  QA Lab       │                                      │
│ ───────────── │                                      │
│ Runtime · API │                                      │
│ Updates       │                                      │
└───────────────┴──────────────────────────────────────┘
```

- **Sidebar rail** is the primary navigation: grouped Studio / Infrastructure
  sections, 28px rows, sentence-case labels, 15px stroke icons. Active row gets
  `bg-elevated`, primary text, and a 2px amber rail indicator at the left edge.
  Collapsible to 56px (persisted in `voxforge_sidebar_collapsed`); mobile opens the
  same rail as a drawer.
- **Top context bar** carries the breadcrumb (`Group / Screen`), hardware/engine
  status, command-palette entry, dictation toggle, and the MCP agent beacon. It
  never competes with the rail for visual weight.
- **Every screen opens with a `ScreenHeader`**: sentence-case title, one-line
  purpose, actions right-aligned using `.vf-btn` / `.vf-btn-primary`.
- **Studio screens** (Voice Lab, Timeline, Canvas, Workflows) use dense tabular
  layouts, flat divided strips, and instrument-monitor empty states. No marketing
  hero cards, no gradient banners, no rounded-2xl chat bubbles.
- **Infrastructure screens** (Catalog, Hardware, QA Lab) use dense tables/rows with
  dot + word status lamps and monospace metrics.

## Do / Don't

- Do: sentence-case headings; 12.5px dense rows; tabular numbers in tables;
  a single amber primary CTA per region; hairline dividers; icon + word for status.
- Don't: emoji buttons; `text-[10px]` scattered around; uppercase on every heading;
  `rounded-xl`/`rounded-2xl` panels; `Sparkles`/`Wand2` AI sparkles; five accent
  colors in one view; tinted success/danger cards as decoration; gradients as
  decoration; centered paragraphs of marketing copy inside the tool.
