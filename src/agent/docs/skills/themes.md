---
name: themes
description: Read before restyling a site (dark or light mode, colour scheme, fonts) or building or redesigning a component in a named look ("make the panel look like Spotify"). How to find design tokens, build a full palette, cover every surface, and work from a reference spec instead of a vague memory.
---
# Themes and custom looks

- **Restyling the site:** §1–5. Components you add to it use the same roles (§2), so they change with the theme.
- **One component in a named look** ("make the lyrics panel look like Spotify"): §6.

Both: `/docs/skills/design.md` for the quality bar and the critique.

A theme is finished when no surface keeps the site's original look, in any state, on any page the person uses. Recolouring the main background is the first 10%. The person notices the other 90% every day: a white menu, a grey input, a bright code block, an old-colour hover.

## 1. Find the site's design system
Most modern sites colour themselves with CSS custom properties. Recolouring those gives a coherent theme from a short stylesheet. Hand-written rules per element don't.
- **Variable names.** Look in `page.head.$$("style")` text, the `style` attributes on `<html>` and `<body>`, and the same-site stylesheets: `web_fetch` the `<link rel="stylesheet">` URLs. Collect the `--*` names that hold colours, borders, radii, fonts and shadows. Read their current values with `page.css("--name")`.
- **How the site switches themes.** A class on `<html>` (`.dark`), `data-theme`, or `prefers-color-scheme`. Your overrides target the same selector at equal or higher specificity, or the site's own rules win.
- **Colour inventory.** In `eval_in_page`, walk `$$("body *")` (cap around 2,000 elements) and count distinct `background-color`, `color` and `border-color` values. Each distinct value is a role to map. Values that no variable explains need their own rules.

Done when you have a table: role → current value → variable or selector → new value.

## 2. Design the palette as a system
Choose roles, not single colours:
- backgrounds: page, raised surface, overlay
- text: primary, secondary, muted, on-accent
- borders and dividers
- accent, with hover and pressed
- focus ring, selection
- success, warning, danger
- code and quote blocks

Keep the relationships the site had: if raised surfaces were lighter than the page, keep them lighter. Check every text level on every background it appears on: at least 4.5:1 for body text, 3:1 for large text and controls. Keep the site's layout, spacing and type scale unless the request is about them.

## 3. Apply it
- Override the variables first, in one `addStyle`, under the site's own theme selectors (for example `:root, html.dark { --surface: … }`). Then add rules for the hard-coded colours left in your inventory.
- Set `runAt: "document_start"` so the old theme never flashes on load.
- Theme what the browser draws: `color-scheme`, `::selection`, `caret-color`, `scrollbar-color`, `accent-color` for checkboxes and radios, `::placeholder`, autofilled inputs (`:-webkit-autofill` with an inset box-shadow), focus rings.
- Photos and video keep their colours. Icons drawn with `currentColor` follow the text colour; recolour the ones with a fixed `fill` or `stroke`.

## 4. Walk every surface
Screenshot each one and fix as you go:
- **Pages:** home, a detail page, search, settings. Reach them by in-app navigation, since some apps load styles per route.
- **Overlays:** menus, dropdowns, context menus, tooltips, dialogs, toasts, popovers, the composer or editor. They usually aren't in the DOM until opened: open each with `input` (click or hover), screenshot, then press Escape.
- **Controls in each state:** hover, focus, active, selected, disabled. Inputs empty, filled, focused and in error.
- **Content:** loading skeletons, empty states, error messages, long content, code blocks, tables, quotes.

Done when every screenshot shows only the new palette and every text level passes contrast. If the budget runs short, cover the surfaces the person sees most (main page, the primary overlay, inputs) and say which you didn't reach.

## 5. Test it
Assert styles on the surfaces that matter, not only the page background:
- the page background and a raised surface
- primary and secondary text
- an input
- an open menu (open it with `page.click`, then `toHaveStyle`)
- one hover-only element, if the theme changes one

End the main test with `expect(tweak).toHaveNoErrors()`.

## 6. Custom components in a named look
"Like Spotify" means the person should recognise it with the logo covered. Colours picked from a feeling about the brand can't do that; a spec can.

### Gather evidence
Best first, and note which one each value came from:
1. A screenshot the person attached. Measure it: proportions, sizes relative to each other, what is absent.
2. `web_search` for the product's published design tokens, and for community themes and clones of it. Their CSS names the real colour roles. Third-party values are evidence, not fact.
3. Your memory of the product, marked as memory.

The test tab can't open other sites. If the look rests mostly on memory, say so in the final message and that a screenshot would get it closer.

### Write the spec
Put it in the plan before any CSS:

| Row | What to pin down |
|---|---|
| Surface | solid, image or gradient; which colour and where it comes from; edge, radius, depth |
| Colour roles | one colour per meaning or state (current, past, upcoming) |
| Type | face, sizes, weights, line height, letter-spacing, alignment |
| Space | padding, gaps, how much content fits in view |
| Controls | which exist, their shape, when they appear |
| Behaviour | what moves, when, how fast; what a click does |
| Signature | the 2–3 traits that identify it with the logo covered |
| Absent | what this product leaves out here (headers, outlines, dividers, icons, badges) |

**Absent** matters most. Generated UI goes wrong by adding what the reference never had.

### Start from blank
When redesigning a component you already built, keep its data, behaviour, anchors and tests, and delete its markup and CSS. The person rejected that look. New colours over old structure gives neither look.

### Build
- Use `el()` or `html()` with your own class prefix, styled by `addStyle` in the page or by `layer({ css })`. `ui.*` widgets have a fixed look that can't be restyled.
- The component wears the reference's look. The button that opens it sits among the site's controls, so it follows `/docs/skills/native-design.md`.
- Fonts: CSS can load files only from the site, `connects` or `data:`, with no `@import`. Use the closest face the page or system has, and match size, weight, width and letter-spacing.
- Colour from artwork: read it from the image with the "Colour from artwork" recipe in `/docs/recipes.md`. The most common colour is often paper or black bars, so the recipe prefers a strong one and darkens it until text is readable. Give it a colour from the spec as the fallback.
- A list that follows playback: move it with `transform`. `scrollIntoView()` scrolls the whole page too.
- Borrow the look, not the identity: no logo or product name unless the person asked.

### Compare
Screenshot and go through the spec row by row: matches, differs, or extra. Fix every "differs" and delete every "extra". Then run the critique in `/docs/skills/design.md` §5.

**Example.** "Redesign the lyrics panel to look like Spotify."
- *Mood, not spec:* a plum gradient card with a translucent outline, an icon tile and "Lyrics" title, a "Synced lyrics" label, a side bar on the current line, pale lines all one weight, dividers, two pill buttons, and half the panel empty. Every part was added; none came from the reference.
- *From a spec* (confirm each value with evidence first): the lyrics are the whole design. One solid surface, large bold left-aligned lines filling the height, and three clearly different line colours. The current line stays in view as the song plays, clicking a line seeks, and the source credit is small after the last line. No header, outline, divider or icon.
