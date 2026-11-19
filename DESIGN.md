---
name: Riff
description: A quiet pond at night. Dark water, warm words, two koi.
colors:
  ground: "#151a1f"
  raised: "#1c232a"
  raised-2: "#232b33"
  raised-3: "#29323c"
  hover: "rgba(214, 226, 240, 0.05)"
  ink: "#f2ece3"
  ink-2: "#b7c2cf"
  ink-3: "#8d9aaa"
  koi: "#ee6e32"
  koi-hi: "#f6844c"
  on-koi: "#170c05"
  gold: "#e3b04b"
  rose: "#f0707e"
  switch-off: "#4a5664"
typography:
  greeting:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "30px"
    fontWeight: 500
    lineHeight: 1.3
  lead:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 500
    lineHeight: 1.4
  title:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 500
    lineHeight: 1.4
  body:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.6
  input:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: "Zen Maru Gothic, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.6
  detail:
    fontFamily: "ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  icon-sm: "4px"
  thumb: "6px"
  focus: "8px"
  menu-item: "10px"
  control: "12px"
  card: "16px"
  field: "20px"
  big-button: "24px"
  pill: "999px"
spacing:
  "1": "4px"
  "2": "8px"
  "3": "12px"
  "4": "16px"
  "5": "24px"
  "6": "32px"
  "7": "48px"
components:
  send:
    backgroundColor: "{colors.koi}"
    textColor: "{colors.on-koi}"
    rounded: "{rounded.pill}"
    size: "36px"
  send-disabled:
    backgroundColor: "rgba(214, 226, 240, 0.08)"
    textColor: "{colors.ink-3}"
  field:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.field}"
    padding: "16px 12px 12px"
  field-focus:
    backgroundColor: "{colors.raised-2}"
  ask-card:
    backgroundColor: "{colors.raised-3}"
    rounded: "{rounded.card}"
    padding: "16px 12px"
  ask-answer-main:
    backgroundColor: "{colors.koi}"
    textColor: "{colors.on-koi}"
    rounded: "{rounded.control}"
    height: "40px"
  ask-answer:
    backgroundColor: "rgba(214, 226, 240, 0.08)"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "40px"
  my-message:
    backgroundColor: "{colors.raised-2}"
    textColor: "{colors.ink}"
    padding: "8px 16px"
  menu:
    backgroundColor: "{colors.raised-3}"
    rounded: "{rounded.card}"
    padding: "8px"
  switch-on:
    backgroundColor: "{colors.koi}"
    width: "36px"
    height: "20px"
  switch-off:
    backgroundColor: "{colors.switch-off}"
    width: "36px"
    height: "20px"
---

# Design System: Riff

## Overview

Riff's side panel is a quiet pond at night: mostly dark water and words, with two small pixel koi drifting behind the start screen. It shows only what the person needs right now. Health is quiet when things work and speaks up in words when they don't. There are no cards, pills, status dots or nested containers. Text, space and one raised surface at a time do the work. The theme borrows Japan and koi through colour, a rounded Japanese typeface and the fish themselves. It never uses clichés or decorative Japanese text.

The panel is an Operate surface: a working tool first. The world contributes palette, type, density and one signature move, the koi. It never changes the layout or the controls.

## Colors

### Primary
- **Koi orange** `#ee6e32` is used only for the send arrow, a switch that's on, the recommended answer to Riff's question, the active-tab underline, the caret and focus rings. Hover uses `#f6844c`, which is also the orange for text on the raised-3 surface, where it keeps 5:1 contrast.

### Neutral
- **Ground** `#151a1f`: deep blue-grey night water. Raised surfaces step up in lightness: `#1c232a` (message box), `#232b33` (focused box, your messages), `#29323c` (question card, menus, toasts).
- **Ink** `#f2ece3`: warm washi white for primary text. **Ink-2** `#b7c2cf` and **ink-3** `#8d9aaa` are cool greys tinted from the water for secondary and hint text. Both pass 4.5:1 on every surface.

### Status
- **Gold** `#e3b04b`: being fixed, or waiting on the person.
- **Rose** `#f0707e`: stopped working, delete. It's kept distinct from koi orange so a warning never reads as the brand.

### Named Rules
- **Orange is an action, never decoration.** If something orange can't be pressed or isn't "on", it shouldn't be orange.
- **Quiet when healthy.** Working tweaks show no status at all; only being fixed (gold) and stopped (rose) earn a line.

## Typography

One family throughout: **Zen Maru Gothic** (bundled with the extension, 400/500/700), a soft rounded Japanese gothic. Monospace appears only inside Details, for selectors, files and check counts.

### Hierarchy
- Greeting 30px/500, centred.
- Lead 20px/500 (Settings, first run).
- Titles 16px/500 (top bars, site header, tweak names).
- Body 15px/400, line-height 1.6 to 1.7 in the conversation.
- Message box 16px.
- Small 13px for secondary lines, dates, counts and Details.

## Layout

- 4px base. Spacing only takes 4, 8, 12, 16, 24, 32 and 48px.
- **The 24px line**: all text sits 24px from each panel edge. Surfaces (message box, question card, menus, hover rows, toasts) sit 12px from the edge with 12px of inner padding, so their text lands on the same line. Hover rows use `margin: 0 -12px; padding: 12px`.
- Top bars are 64px tall: a 40px icon, a centred title or tabs, and a 40px icon. The icon glyphs land on the 24px line.
- The start screen never scrolls: tabs at the top, the greeting centred in the open space, then suggestions and the message box at the bottom.
- The conversation stacks items with a 24px gap. While Riff works, the steps and Stop sit 52px in, under the status text beside the small koi.

## Elevation & Depth

Elevation comes from lighter surfaces first and soft offset shadows second; there are no borders or outlines.
- Message box: `0 8px 24px rgba(0,0,0,.24)`.
- Question card: `0 10px 28px rgba(0,0,0,.28)`.
- Menus and toasts: `0 16px 40px rgba(0,0,0,.42), 0 2px 8px rgba(0,0,0,.24)`.

## Shapes

12px for controls and hover rows, 16px for cards and menus, 20px for the message box, and full circles only for the send button and the switch knob. Your own messages use `16px 16px 4px 16px`. Small pieces use smaller radii: 4px for small favicons, 6px for favicons and thumbnails, 8px for focus rings, 10px for menu items, and 24px for the first-run button.

## Motion

- The two tabs share one top bar. The orange underline slides between them, and the panes cross-slide 24px with a fade over 0.32s. Both panes stay mounted, so a draft survives switching.
- Screens deeper in (a tweak, its versions, Settings) slide in 20px from the right; going back slides from the left.
- The pond fades out on Your tweaks and back in on New. Other sites unfolds by height.
- Easing is `cubic-bezier(0.2, 0.8, 0.2, 1)` throughout. Everything is still under reduced motion.

## Components

### Buttons
- Send: a 36px koi-orange circle with a dark arrow. When disabled it turns into a faint wash with ink-3.
- Text actions are links: ink-2 with a soft underline, or koi orange for the primary choice ("Keep it", "Try again").
- Icon buttons are 40px with a 12px radius and only a hover wash.

### Inputs / Fields
- The message box is one surface. Focus deepens it to raised-2, with no ring.
- A **+** opens a menu with icons: screenshot this page, choose a photo, pick something on the page.

### Navigation
- Two text tabs, New and Your tweaks, with a 16px koi underline under the current one. Settings is an icon on the right.

### Lists
- Your tweaks: a site header row (favicon, host, "N of M on"), then rows with the name, one muted line (what was asked, or a gold or rose note) and a switch. Other sites stay folded and read-only.

### Riff's question (signature)
- A raised-3 card with a soft shadow and no outline. "Riff asks" with the mark, the question at 16px, the recommended answer as a filled koi button and the others as quiet washes. The status line above turns gold ("Waiting for you"), and the small koi stops swimming.

### Pond (signature)
- Two 18×9 pixel koi, scaled 4× with `image-rendering: pixelated`, on slow looping paths across the start and first-run screens. A fish fades to 12% while it's under text (`.calm`). Animation stops for reduced motion.

## Do's and Don'ts

### Do:
- Keep every text edge on the 24px line.
- Say state in words, only when it needs the person.
- Hide technical detail behind Details.

### Don't:
- Add cards, pills, status dots, outlines or nested containers.
- Use orange for anything that isn't an action or "on".
- Use cherry blossoms, wave prints, decorative Japanese text, or textures behind the interface.
- Let a koi sit fully visible under text.
