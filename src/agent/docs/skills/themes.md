---
name: themes
description: Read before building a theme or restyling a whole site or app (dark or light mode, a colour scheme, new fonts, "make it look like…"). How to find the site's design tokens, design a full palette, and cover every surface and state.
---
# Themes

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
