# VoxForge Design System — "Forge Instrument"

> Source of truth for the VoxForge studio UI (`ui/`). Every visual decision is
> calibrated against this file. If code and this doc disagree, the doc wins and
> the code gets fixed. Last reviewed: 2026-11-29.

## What we are

VoxForge is a **precision audio instrument**, not a marketing dashboard. The UI
should feel like a piece of studio hardware you trust with a paying client's
deliverable: dense, calm, legible, deliberate. Think Elektron/Rossum hardware,
Ableton, and Linear — never a generic "AI SaaS" admin panel.

## Non-negotiables (the anti-slop rules)

1. **One hero accent.** Forge amber is the only saturated brand color. Everything
   else is ink, hairline, or a muted functional status color. No rainbow of pills.
2. **No emoji in controls, labels, buttons, or headers.** Icons are `lucide-react`,
   always a consistent size/stroke. Emoji only inside user-generated content.
3. **No decorative ALL-CAPS.** Uppercase + wide tracking is reserved for tiny
   overline labels (max ~14 chars) via the single `.vf-label` class. Section
   headings are sentence case in a real type size. If a label needs tracking to
   read, it is too small.
4. **Type has a scale.** Never `text-[10px]`/`text-[11px]` one-offs. Use the scale:
   `text-2xs`, `text-xs`, `text-sm`, `text-base`, `text-lg`, `text-xl`, `text-2xl`.
5. **Density with air.** Tight in tables and toolbars, generous between regions.
   4px base grid. Region padding 20–32px, control padding 8–12px.
6. **One hairline, not a border on everything.** Surfaces separate by elevation and
   a single 1px `--vf-line`. Avoid stacked borders on nested elements.
7. **Tokens, not hex.** Components use Tailwind tokens (`bg-surface`, `bg-surface-2`,
   `bg-well`, `text-content-muted`, `border-line`, `text-brand`) that resolve to CSS
   vars. Hardcoded hex is a bug. (Literal colors inside SVG/canvas megafunctions are
   the only exception, because they cannot read CSS vars.)
8. **Monospace is for data**, not decoration: IDs, numbers, code, endpoints,
   measurements. Prose is Inter.
9. **Contrast floors.** Body/muted text ≥ 4.5:1 on its surface. The muted token is
   calibrated to clear AA on the lightest surface it is used on (measured, not
   eyeballed): `#7D8BA0` passes on every panel. If you darken it, re-measure — the
   old `#6E7D93` sat at 4.44:1 on the header ink and failed.
10. **Motion is quiet.** 120–200ms, ease-out, only for state change. Honor
    `prefers-reduced-motion`.

## Color — custom ink ramp, warm forge accent

Neutrals are a bespoke cool-ink ramp (no stock Tailwind slate). Defined in
`ui/src/index.css` `:root` and surfaced to Tailwind in `ui/tailwind.config.js`.

| Token | Hex | Use |
| --- | --- | --- |
| `--vf-ink-1000` | `#07090D` | Window/chrome backdrop, deepest wells |
| `--vf-app` | `#0A0D13` | App background |
| `--vf-ink-900` | `#0D1119` | Inset bars, table header |
| `--vf-surface` | `#0F131B` | Panels, cards, inputs |
| `--vf-surface-2` | `#161D26` | Nested cards/rows sitting on a panel |
| `--vf-well` | `#0A0E14` | Deep inset wells, code blocks |
| `--vf-elevated` | `#141A24` | Raised controls, hover |
| `--vf-raised` | `#1A222E` | Popovers, active controls |
| `--vf-line` | `#232C3A` | Hairline border (the only default border) |
| `--vf-line-strong` | `#38455C` | Focused/selected borders |
| `--vf-text` | `#EDF2F8` | Primary text |
| `--vf-text-secondary` | `#A7B6C8` | Secondary text |
| `--vf-text-muted` | `#7D8BA0` | Muted/tertiary, labels (AA-checked) |
| `--vf-amber` | `#F5A524` | Hero accent, primary action, active |
| `--vf-amber-strong` | `#FFB84D` | Hover on accent |
| `--vf-cyan` | `#4CC2FF` | Info / secondary interactive |
| `--vf-emerald` | `#2DD4A7` | Success / ready |
| `--vf-warn` | `#F5C451` | Warning |
| `--vf-rose` | `#F26D6D` | Danger / destructive |

Status color is always paired with an icon or a word — never color alone.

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

`.vf-label` = `text-2xs`, `font-semibold`, `tracking-[0.14em]`, `uppercase`,
`text-muted`. Only for overlines; never for a section heading.

## Geometry, elevation, motion

- Radii: `rounded` 4, `rounded-md` 6, `rounded-lg` 8, `rounded-xl` 12, `rounded-2xl` 16.
- Spacing on a 4px grid. Region gap 20–32px; intra-control 6–10px.
- Elevation: `--vf-shadow-1` (cards), `--vf-shadow-2` (popovers/menus),
  `--vf-ring` (focus). Prefer elevation over border to separate layers.
- Motion: `--vf-dur-fast` 120ms, `--vf-dur` 180ms, `--vf-ease` `cubic-bezier(.2,.7,.3,1)`.
  Animate opacity/transform/background only.

## Shared classes (defined in `ui/src/index.css`)

- `.vf-panel` — surface + hairline + radius + shadow-1
- `.vf-btn` + `.vf-btn-primary` / `.vf-btn-quiet` / `.vf-icon-btn`
- `.vf-input` — text/select/textarea base
- `.vf-label`, `.vf-chip` (+ `.vf-chip-amber` / `.vf-chip-success`), `.vf-tnum`
- `.vf-tint-brand` / `.vf-tint-danger` — accent-tinted state fills
- `.vf-panel` / `.vf-panel-flat` / `.vf-inset` — surface shells
- `.vf-scroll` — subtle scrollbar; `:focus-visible` ring is global
- `.vf-divide` — hairline separators

## Layout shell

```
┌──────────────────────────────────────────────┐
│ TitleBar (desktop only, 36px, drag region)    │
├──────────────────────────────────────────────┤
│ TopBar: brand · primary nav (segmented) ·     │
│         utilities (MCP, updates, docs) 52px   │
├──────────────────────────────────────────────┤
│ Region header (optional): title · actions     │
│ ─────────────────────────────────────────────│
│ Screen content (scroll region)                 │
└──────────────────────────────────────────────┘
```

- **Primary nav** is a single segmented control. One active state (amber underline
  + subtle raised fill). Icons 16px, label `text-xs`, never truncate or wrap.
  When the strip cannot fit, it scrolls horizontally behind a right/left edge fade
  with a chevron affordance (never a bare hidden scroll); the active tab scrolls
  itself into view.
- **Utilities** are quiet icon buttons grouped at the right with a hairline
  divider before them. They never compete with primary nav for weight. They are
  **icon-first**: their text labels only appear at `2xl` (≥1536px), so nav always
  wins the width fight on ordinary laptop/desktop sizes.
- Every screen opens with a **region header**: sentence-case title (`text-lg`),
  one-line purpose (`text-sm text-secondary`), actions right-aligned.

## Do / Don't

- Do: sentence-case headings; 12.5px dense rows; tabular numbers in tables;
  a single amber CTA per region; hairline dividers; icon + word for status.
- Don't: emoji buttons; `text-[10px]` scattered around; uppercase on every heading;
  five accent colors in one view; borders on hover cards plus shadows plus glow;
  gradients as decoration; centered paragraphs of marketing copy inside the tool.
