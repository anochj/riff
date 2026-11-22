---
name: design
description: Read before building or restyling anything visible (panel, button, badge, card, overlay, tweak page, theme), together with native-design or themes. The quality floor, the habits that make UI look AI-generated and what to do instead, and the critique to run on screenshots until it passes.
---
# Design

This file is the quality bar. Another file decides the look:
- The person named no look: `/docs/skills/native-design.md` (the site's own).
- They named one ("like Spotify", "minimal", "retro"), or want the site restyled: `/docs/skills/themes.md`.

The person's words and the chosen look outrank every rule here. Your own habits don't.

## 1. Decide before you style
Put four lines in your plan:
- **Job:** the one thing the person looks at or does here ("follow the line being sung").
- **Lead:** the one element that does that job. It gets the size, weight and contrast.
- **Look:** the site's, or the reference spec from `themes.md` §6.
- **Keep list:** every element you intend to show, each with its reason: content, control, or state. Cut the rest: a title that repeats the button that opened it, a label for the normal case, an icon beside words that already say it, controls nobody asked for.

Done when a stranger could guess the job from the keep list alone.

## 2. Build it plain, then dress it
First version: real content, one type family, size, weight and space. No background effects, borders or shadows. `screenshot` it. If you can't tell what leads, fix size, weight and space, because decoration won't. Then add only what the look calls for.

## 3. The floor
Check on the rendered result, not the code:
- **Contrast:** body and placeholder text at least 4.5:1, large text and controls 3:1, in every state. On a coloured surface, secondary text is a tint of that colour, never grey.
- **Type:** few sizes, with obvious steps of size or weight between roles. Letter-spacing no tighter than -0.04em. Body lines 45–75 characters.
- **Space:** tight inside a group, generous between groups, more above a heading than below it. One spacing scale.
- **Depth:** declare it once, as a border or a soft offset shadow. Only where something really sits above the page.
- **Colour:** each colour has a role. The strongest one owns a region or a state, instead of being scattered in small accents.
- **Motion:** shows a change of state. 100–250 ms for controls, up to 400 ms for a panel, ease-out, with a `prefers-reduced-motion` path that keeps the change visible.
- **States:** default, hover, `:focus-visible`, pressed, disabled. Anything that loads or works: loading, empty, done, failed.
- **Reach:** keyboard operable, targets at least 24 px, `aria-label` on icon-only controls, nothing conveyed by colour alone.
- **Browser-drawn parts:** scrollbar, text selection, caret and focus ring follow the look. Changing numbers use tabular figures.
- **Real content:** the longest and shortest real values, missing values, a narrow window. No clipped text, and no half-empty panel: size the component to what it holds, or fill it with more of the content.
- **Words:** the product's own. Controls name their action; failures name the problem and what to do.

## 4. Habits to catch
These are what a model reaches for when it hasn't decided. Keep one only if the site or the reference shows it.

| Habit | Do instead |
|---|---|
| Small label above a heading or content ("Synced lyrics") | Delete it; let the content speak |
| Icon in a rounded tile beside a title | The title alone, or nothing |
| Gradient background or gradient text | One solid surface; emphasis by size or weight |
| Glass, blur, translucent 1px outline, coloured glow | A solid surface with one edge treatment |
| Bar down one side of the active item or a rounded box | Change the item's own colour, weight or size |
| Card inside a card, or a rounded box around everything | Space and alignment |
| Divider line between every section | Space; a line only where content scrolls under |
| 1px border plus wide soft shadow; radius above 16px on panels | One or the other; the look's own radius |
| Row of pill buttons for secondary options | The one control people use, or none |
| Every colour tinted to one accent | Neutral controls; accent for state only |
| Everything one weight, active item barely different | A difference you can see at a glance |
| Emoji or Unicode glyphs as icons | Inline SVG, one stroke weight |
| Monospace or numbers (01, 02) for flavour | The look's text face |

## 5. Critique, fix, repeat
Passing tests say nothing about looks. After they pass, `screenshot` the resting state, then hover, open, loading, empty and failed, and a narrow window. For each, answer in writing:
1. **Squint:** what do you see first? Is it the lead?
2. **Swap:** could this sit unchanged in an unrelated product? Then it hasn't committed to its look.
3. **Cut:** which two elements would nobody miss? Remove them.
4. **Habits:** which rows of §4 are here that the look doesn't show?
5. **Match:** next to its neighbours (native) or the spec, row by row (reference), what differs?
6. **Floor:** which line of §3 fails?

Fix everything you named and screenshot again. Done when a round finds nothing. After three rounds, install the best version and tell the person in one plain sentence what is still off.
