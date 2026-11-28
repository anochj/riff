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
    fontSize: "28px"
    fontWeight: 500
    lineHeight: 1.25
  lead:
    fontFamily: "-apple-system, SF Pro Text, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.3
  title:
    fontFamily: "-apple-system, SF Pro Text, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "-apple-system, SF Pro Text, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.47
  input:
    fontFamily: "-apple-system, SF Pro Text, system-ui, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.47
  small:
    fontFamily: "-apple-system, SF Pro Text, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  detail:
    fontFamily: "ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  icon-sm: "4px"
  thumb: "6px"
  focus: "8px"
  menu-item: "8px"
  control: "12px"
  group: "12px"
  card: "14px"
  question: "18px"
  field: "22px"
  big-button: "14px"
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
    size: "30px"
  stop:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.ground}"
    rounded: "{rounded.pill}"
    size: "30px"
  send-disabled:
    backgroundColor: "rgba(214, 226, 240, 0.08)"
    textColor: "{colors.ink-3}"
  field:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.field}"
    padding: "14px 16px 10px"
  field-focus:
    backgroundColor: "{colors.raised-2}"
  ask-card:
    backgroundColor: "{colors.raised-3}"
    rounded: "{rounded.question}"
    padding: "16px"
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
    padding: "8px 14px"
  menu:
    backgroundColor: "{colors.raised-3}"
    rounded: "{rounded.card}"
    padding: "6px"
  group:
    backgroundColor: "{colors.raised}"
    rounded: "{rounded.group}"
    row-padding: "11px 16px"
    row-min-height: "44px"
  switch-on:
    backgroundColor: "{colors.koi}"
    width: "40px"
    height: "24px"
  switch-off:
    backgroundColor: "rgba(214, 226, 240, 0.18)"
    width: "40px"
    height: "24px"
---

# Design System: Riff

## Overview

Riff's side panel is a quiet pond at night: mostly dark water and words, with two small koi drifting behind the start screen. It shows only what the person needs right now. Health is quiet when things work and speaks up in words when they don't. Its structure follows Apple's: a segmented control for the two tabs, inset grouped lists for anything that's a list or a setting, capsule buttons for small actions, consistent edges and concentric corners. There are no status dots, outlines or containers inside containers. The theme borrows Japan and koi through colour, a rounded Japanese typeface and the fish themselves. It never uses clichés or decorative Japanese text.

The panel is an Operate surface: a working tool first. The world contributes palette, type, density and one signature move, the koi. It never changes the layout or the controls.

## Colors

### Primary
- **Koi orange** `#ee6e32` is used only for actions and "on": the send arrow, a switch that's on, the recommended answer to Riff's question, tinted buttons and action rows, the caret and focus rings. Hover uses `#f6844c`, which is also the orange for text on the raised-3 surface, where it keeps 5:1 contrast.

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

Two faces. The **system face** (SF Pro on a Mac, the platform's UI face elsewhere) carries everything you read and press, for legibility at small sizes. **Zen Maru Gothic** (bundled, 400/500/700), a soft rounded Japanese gothic, is kept for the brand moments: the greeting and the name on first run. Monospace appears only inside Details, for selectors, files and check counts. Body text tracks slightly tight (-0.01em), as SF does at text sizes.

### Hierarchy
- Greeting 28px/500 Zen Maru, centred.
- Lead 20px/600 (first run).
- Titles 15px/600 (top bars, site header). Section headers 13px/600 ink-3.
- Body 15px/400, line-height 1.47; 1.55 for Riff's words in the conversation.
- Message box 15px.
- Small 13px for secondary lines, dates, counts and Details; 12px for the day separator and the top bar subtitle.

## Layout

- 4px base. Rows are at least 44px tall.
- **Two edges.** Surfaces (message box, grouped lists, question card, menus, toasts, notices) sit 16px from the panel edges with 16px inside, so text in a surface lands on the 32px line. Section headers, footnotes and suggestions sit on that line too. Free text in the conversation sits 20px from the edges.
- **Concentric corners.** An inner shape's radius is the outer one less the gap: the 22px message box holds 30px round buttons 10px in.
- Top bars are 52px tall: a 36px icon button 8px in (so its glyph lands on the 16px edge), a centred title or the segmented tabs, and a 36px icon.
- The start screen never scrolls: tabs at the top, the greeting centred in the open space, then suggestions and the message box at the bottom.
- The conversation stacks items with a 20px gap. While Riff works, its words, plan and Details all sit on the text line; the small koi and the clock trail the first line.

## Elevation & Depth

Elevation comes from lighter surfaces first and soft offset shadows second. Surfaces may carry a near-invisible 1px hairline (5% ink) so their edge holds on the dark ground; never a visible border.
- Message box: `0 8px 24px rgba(0,0,0,.24)`.
- Grouped lists: the hairline only.
- Question card, menus and toasts: `0 12px 32px rgba(0,0,0,.36), 0 2px 6px rgba(0,0,0,.2)`.

## Shapes

12px for grouped lists, controls and hover rows; 14px for menus, toasts, notices and the first-run button; 18px for the question card; 22px for the message box. Full circles for the send and stop buttons and the switch knob; capsules for small buttons and the switch. Your own messages use `18px 18px 6px 18px`. Small pieces: 4–5px for favicons, 6px for thumbnails, 8px for menu items and focus rings.

## Motion

- The two tabs share one top bar. The segmented control's thumb slides between them, and the panes cross-slide 24px with a fade over 0.32s. Both panes stay mounted, so a draft survives switching.
- Screens deeper in (a tweak, its versions, Settings) slide in 20px from the right; going back slides from the left.
- The pond fades out on Your tweaks and back in on New. Other sites unfolds by height.
- Easing is `cubic-bezier(0.2, 0.8, 0.2, 1)` throughout. Everything is still under reduced motion.

## Components

### Buttons
- Send: a 30px koi-orange circle with a dark arrow, bottom right of the message box. When disabled it turns into a faint wash with ink-3.
- Stop: while a change Riff is making can be stopped and the box is empty, Send becomes Stop, an ink circle with a dark square. Typing turns it back into Send (a note to Riff). Repairs can't be stopped, so they never show it.
- Small actions ("Keep it", "Undo", "Try again", "Restore") are 30px capsules on a soft fill; the one to take is tinted koi.
- Action rows in a grouped list are koi text ("Export your tweaks"); destructive ones are rose ("Sign out").
- Icon buttons are 36px with a 10px radius and only a hover wash.

### Inputs / Fields
- The message box is one surface. Focus deepens it to raised-2, with no ring.
- A **+** opens a menu with icons: screenshot this page, choose a photo, pick something on the page.
- Beside it, a quiet ink-2 pill names the model: "Auto ⌄", or the model the person picked. It opens a menu the width of the message box, using the question card's choice rows: Auto first (Recommended), then the plan's top three models by name, with a koi check on the current one. The pill is hidden when the plan has only one model. Settings repeats the same choices as a list.

### Navigation
- A segmented control with New and Your tweaks; both halves take the wider label's width. Settings is an icon on the right.

### Lists
- Inset grouped lists: a raised group with 12px corners, rows at least 44px with 16px inside, and hairlines between rows that start at the text. Section headers (13px/600 ink-3) and footnotes sit on the text line, outside the group.
- Your tweaks: a site header (favicon, host, "N of M on"), then a group of rows with the name, one muted line (what was asked, or a gold or rose note), delete on hover and a 40×24 switch. Other sites is a disclosure row; it unfolds into one header and group per site, read-only apart from delete.
- Settings: Account, Preferences, Your data and Recently deleted, each a group.

### Riff's question (signature)
- A raised-3 card with a soft shadow and no outline. "Riff asks" with the mark, the question at 16px/500. The status line above turns gold ("Waiting for you"), and the small koi stops swimming.
- Short answers are 44px buttons with 12px corners: the recommended one filled koi, the others quiet washes; two sit side by side, three stack.
- Ideas (a line under each, more than three, or long labels) are a list of choices: rows at least 52px tall with the label at 15px/500, the detail at 13px ink-2 and a chevron, split by inset hairlines that hide beside the hovered row. The first row says "Suggested" in koi-hi. Up and down arrows move between rows. A pick shows a check for a beat, then the card gives way.
- Answered questions stay in the conversation as "Riff asked" plus the question; the answer is your own bubble.

### Riff's words
- Riff's messages render Markdown as elements (never raw HTML): paragraphs 12px apart, **bold** at 700, lists with ink-3 markers, inline code on a faint wash, code blocks and tables reaching out to the 12px surface line. Tables are 13px with hairline rows and scroll sideways when narrow. One-line places (the live status, Details) show the same text without markup.

### Pond (signature)
- Two long-finned koi on slow looping paths across the start and first-run screens: a light kohaku (white with red patches) and a dark showa (charcoal `#313841` with red and a little white). Bodies are flat colour and about 80px long, drawn as smooth shapes at full screen resolution. Each body is a spine that bends through its turns, and its wave runs on through a long forked tail. The fins are see-through and cool white: long pectoral fans, small pelvic fins, a thin dorsal fin and the tail. They fade from their root to their tips, with fine rays, and the tail grows out of the body's own colour. A fish fades to 12% while it's under text (`.calm`). Animation stops for reduced motion.
- The same white koi, 30px long with shorter fins, swims beside "Riff is working" and holds still while Riff waits for you.
- The placeholder mark is the two koi in a double spiral, yin-yang style, on a water-blue disc (`#3e566c`), light enough for the dark koi and dark enough for the white one. Their heads sit near the middle, each in the other's curl, and their tails stream round the rim. Fins get rays from 48px. Below 40px the mark keeps only plumper bodies, tails and the dark koi's red, so it still reads at toolbar size.
- The extension icon is the same mark: full bleed at 16 and 32px, with a little padding at 48 and 128px.

## Do's and Don'ts

### Do:
- Keep text in surfaces on the 32px line and free text on the 20px line.
- Keep corners concentric.
- Say state in words, only when it needs the person.
- Hide technical detail behind Details.

### Don't:
- Add status dots, visible outlines or containers inside containers.
- Use orange for anything that isn't an action or "on".
- Use cherry blossoms, wave prints, decorative Japanese text, or textures behind the interface.
- Let a koi sit fully visible under text.
