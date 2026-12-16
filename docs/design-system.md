# Moss Agent design system

The palette below is what `apps/desktop/src/renderer/styles.css` implements: every value
there is a `:root` token written once as `light-dark(light, dark)`. `color-scheme` is the
whole theme switch: Settings → Appearance writes `light`, `dark` or `system` to
`settings.json`, the renderer rewrites the `<meta name="color-scheme">` tag the window was
created with, and `:root:has(> head > meta[name='color-scheme'])` moves `color-scheme` with
it — so one token list answers for both palettes and follows the desktop when the choice is
`system`. No palette is written twice, and a class on the document that also wanted a say
would be a second answer to the same question.
The type comes from `apps/desktop/src/renderer/fonts.css`, which declares the bundled
variable fonts in `apps/desktop/src/renderer/fonts/`. When this document and the CSS
disagree, the CSS is what the person sees — correct this file in the same commit.

## Overview

Moss Agent pairs the quiet calm of a forest-floor palette with the precision of a modern developer workstation. Built for a desktop environment running local language models, the interface avoids sterile pure-black surfaces and harsh neon accents in favor of deep peat-charcoal tonal layers, muted sage and moss greens, and warm stone neutrals. The result feels tactile, focused, and restorative during long local inference runs.

- **Brand personality:** Grounded, organic, deliberate, and quietly capable.
- **Audience:** Developers and builders orchestrating local AI bots across project spaces.
- **Design style:** Tonal minimalism with organic warmth—softened corners, hairline surface boundaries, and restrained motion that respects local compute cadence.

## Colors

The color system is anchored in a natural moss-green primary (`#5A7D56` container / `#AAD1A3` dark-mode ink) paired with warm sandstone neutrals (`#D0C5B2`) and cool river-slate accents (`#B2CBCD`). Dark mode is the default polarity for the desktop workspace, using deep forest-charcoal surfaces (`#101510` to `#313631`) rather than pure `#000000` to prevent text halation.

- **Primary (Moss):** Active bot badges, primary send actions, active tabs, and focus rings.
- **Secondary (Sandstone):** Space metadata, model context chips, and subtle warm highlights.
- **Tertiary (River Slate):** Activity states, tool-call indicators, and secondary badges.
- **Neutral Surfaces:** Stepped tonal elevation from `surface-container-lowest` (`#0B0F0B` for the sidebar/chrome) through `surface` (`#101510` for the main canvas) to `surface-container-high` (`#262B26` for interactive inputs and elevated cards).

```yaml
colors:
  success: "#5A7D56"
  warning: "#C99A49"
  light:
    primary: "#42643F"
    on-primary: "#FFFFFF"
    primary-container: "#5A7D56"
    on-primary-container: "#F6FFEF"
    secondary: "#665D4E"
    on-secondary: "#FFFFFF"
    secondary-container: "#EADECA"
    on-secondary-container: "#6A6252"
    tertiary: "#496062"
    on-tertiary: "#FFFFFF"
    tertiary-container: "#61797B"
    on-tertiary-container: "#F5FFFF"
    error: "#BA1A1A"
    on-error: "#FFFFFF"
    error-container: "#FFDAD6"
    on-error-container: "#93000A"
    background: "#F6FBF3"
    on-background: "#181D18"
    surface: "#F6FBF3"
    surface-dim: "#D7DBD4"
    surface-bright: "#F6FBF3"
    surface-container-lowest: "#FFFFFF"
    surface-container-low: "#F1F5ED"
    surface-container: "#EBEFE7"
    surface-container-high: "#E5E9E2"
    surface-container-highest: "#DFE4DC"
    on-surface: "#181D18"
    surface-variant: "#DFE4D9"
    on-surface-variant: "#424840"
    outline: "#73796F"
    outline-variant: "#C2C8BD"
    inverse-surface: "#2D322D"
    inverse-on-surface: "#EEF2EA"
    inverse-primary: "#AAD1A3"
    shadow: "#000000"
    scrim: "#000000"
  dark:
    primary: "#AAD1A3"
    on-primary: "#173717"
    primary-container: "#5A7D56"
    on-primary-container: "#F6FFEF"
    secondary: "#D0C5B2"
    on-secondary: "#363022"
    secondary-container: "#4D4637"
    on-secondary-container: "#BFB4A1"
    tertiary: "#B2CBCD"
    on-tertiary: "#1D3436"
    tertiary-container: "#61797B"
    on-tertiary-container: "#F5FFFF"
    error: "#FFB4AB"
    on-error: "#690005"
    error-container: "#93000A"
    on-error-container: "#FFDAD6"
    background: "#101510"
    on-background: "#DFE4DC"
    surface: "#101510"
    surface-dim: "#101510"
    surface-bright: "#353A35"
    surface-container-lowest: "#0B0F0B"
    surface-container-low: "#181D18"
    surface-container: "#1C211C"
    surface-container-high: "#262B26"
    surface-container-highest: "#313631"
    on-surface: "#DFE4DC"
    surface-variant: "#424840"
    on-surface-variant: "#C2C8BD"
    outline: "#8C9388"
    outline-variant: "#424840"
    inverse-surface: "#DFE4DC"
    inverse-on-surface: "#2D322D"
    inverse-primary: "#456742"
    shadow: "#000000"
    scrim: "#000000"
```

## Typography

Typography pairs **Wix Madefor Display** for workspace titles and empty-state headings with **Instrument Sans** for crisp, readable UI labels and conversation prose. **Source Code Pro** is reserved for model identifiers, file paths, keyboard shortcuts, and code or tool-output blocks.

```yaml
typography:
  display-md:
    fontFamily: "Wix Madefor Display"
    fontSize: 36px
    fontWeight: 600
    lineHeight: 42px
    letterSpacing: -0.5px
  display-md-mobile:
    fontFamily: "Wix Madefor Display"
    fontSize: 28px
    fontWeight: 600
    lineHeight: 34px
    letterSpacing: -0.25px
  headline-lg:
    fontFamily: "Wix Madefor Display"
    fontSize: 24px
    fontWeight: 600
    lineHeight: 30px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Wix Madefor Display"
    fontSize: 18px
    fontWeight: 600
    lineHeight: 24px
    letterSpacing: -0.15px
  title-md:
    fontFamily: "Instrument Sans"
    fontSize: 15px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  title-sm:
    fontFamily: "Instrument Sans"
    fontSize: 13px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0.1px
  body-lg:
    fontFamily: "Instrument Sans"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  body-md:
    fontFamily: "Instrument Sans"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 21px
    letterSpacing: 0px
  body-sm:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0.1px
  label-lg:
    fontFamily: "Instrument Sans"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 18px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Instrument Sans"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 16px
    letterSpacing: 0.2px
  label-sm:
    fontFamily: "Instrument Sans"
    fontSize: 11px
    fontWeight: 500
    lineHeight: 14px
    letterSpacing: 0.3px
  mono-sm:
    fontFamily: "Source Code Pro"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 18px
    letterSpacing: 0px
  mono-xs:
    fontFamily: "Source Code Pro"
    fontSize: 11px
    fontWeight: 400
    lineHeight: 16px
    letterSpacing: 0px
```

## Layout & Spacing

The desktop shell uses a **3-pane Fluid Grid** (`260px` left navigation rail for Bots & Spaces, flexible center conversation stage, and `300px` right inspector for Files, Moss, and Activity) bounded by a compact `44px` top title/header bar and a `28px` bottom status bar. Spacing follows a strict `4px` / `8px` rhythm so dense technical metadata stays aligned without crowding.

```yaml
spacing:
  gutter-xs: 4px
  gutter-sm: 8px
  gutter-md: 12px
  gutter-lg: 16px
  gutter-xl: 24px
  section: 32px
  page-margin: 16px
```

## Elevation & Depth

Depth is communicated through **tonal surface stepping** and **1px low-contrast outlines** (`outline-variant` at subtle opacity) rather than heavy drop shadows or frosted-glass blurs. The left rail and right inspector sit on `surface-container-low` (`#181D18`), the main conversation stage rests on `surface` (`#101510`), and interactive cards, the composer, and active pills step up to `surface-container` (`#1C211C`) and `surface-container-high` (`#262B26`).

## Shapes

Corners are noticeably softened to evoke an organic, approachable tool rather than a rigid IDE. Interactive pills (bot selector, model badge, mode toggles) use full pill radii (`9999px`), while panels, composer containers, and empty-state cards use generous `12px`–`16px` radii. Inner elements nested inside padded containers step down by `4px`.

```yaml
rounded:
  sm: 6px
  DEFAULT: 10px
  md: 12px
  lg: 16px
  xl: 20px
  full: 9999px
```

## Motion & Micro-interaction

Motion is unhurried, grounded, and responsive. Hover and active states settle within `120ms`, while panel transitions and message entries use a smooth organic deceleration curve (`cubic-bezier(0.2, 0, 0, 1)`). Nothing pulses or loops decoratively; status indicators only animate during active local model inference.

```yaml
motion:
  state-change:
    duration: 120ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 240ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
  surface-exit:
    duration: 160ms
    delay: 0ms
    timingFunction: cubic-bezier(0.3, 0, 1, 1)
```

## Voice & Content Strategy

- **Tone of voice:** Calm, transparent, and local-first. Explain what the machine is doing without hype (e.g., *"Ask for something. The answer comes from the model server on your machine, so the first token arrives when that model has finished thinking."*).
- **Capitalisation:** Sentence case for all headings, labels, buttons, and status messages.
- **Terminology:** Use *Bots*, *Spaces*, *Conversations*, *Files*, *Moss*, and *Activity* consistently.
- **Button and action labels:** Concise verb or action phrases (*Send*, *Plan mode*, *Search*).
- **Numbers & paths:** Monospace `tabular-nums` for context window sizes (`32K`), token counts, and file/config paths.

## Components

There is no component sheet to copy from: the stylesheet is the canonical source, and a
component is whatever `apps/desktop/src/renderer/styles.css` already declares for the
class its React component uses. Read the rule before changing it.

- **Buttons** — `button-primary` (the one action a panel is for) and `button-quiet`
  (everything beside it), plus the two 24px glyph squares a message draws: the icon-only
  `copy-button`, and `message-action` for run again, whose border and colour are its own
  rule and whose shape it shares with the copy button. They sit in `message-meta` beside
  the message's time — one line of chrome under a bubble rather than two. A message's
  actions are hidden with `opacity` and revealed on `:hover` and `:focus-within` of the
  row, never with `display: none`: a control taken out of the layout is a control the
  keyboard can never reach.
- **Splitter** — `splitter` (with `splitter-rail` / `splitter-inspector`), the 7px column
  between two panes and the only control that sizes them: `role="separator"` with a value,
  so it is focusable and the arrow keys move it. Its hairline is a `::before` centred in the
  strip and the strip itself is a gradient that takes each neighbour's own tone, so the
  divider is the only thing drawn. Collapsed, the pane is `display: none` and its track is a
  zero — `panes[data-rail="closed"]`.
- **Cards and sheets** — the approval card's `card-*` rules, and the native `<dialog>`
  panels `sheet-dialog` (Settings, Bot, Room) and `palette-dialog` (the command palette).
- **Prose** — `prose-*`, what an answer's Markdown becomes: `prose-heading` (a real
  `h1`–`h6` at label size, so a screen reader can still jump between its sections),
  `prose-list`, `prose-quote`, `prose-rule`, `prose-link` and `prose-table`. The bubble
  keeps `white-space: pre-wrap` because a soft line break is the model's own layout; the
  blocks separate themselves with one margin rather than a blank line of their own.
- **Chips and badges** — `chip`, `chip-good`, `chip-bad`, and the model badge in the
  header.
- **Choices** — `appearance-choice` / `appearance-option`, the Settings → Appearance
  switch: clipped radios with the pill as their label, so the ring draws on the pill from
  `:has(input:focus-visible)` and the arrow keys walk the group.
- **Fields** — `field-area`, and the composer's `composer-box`, which holds the
  textarea, the Plan mode toggle and Send as one control: the border and the ring are the
  box's, and the textarea inside it is borderless. The ring is the global `:focus-visible`
  one, raised from the textarea with `:has`. A control whose parts sit on the same row is
  a control a person reads as one thing; Send below the box it sends is not.

A new colour is a token first: two hard-coded greys are two colours that disagree in the
other theme.
