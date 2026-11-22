---
name: native-design
description: Read before adding any visible UI to a site (buttons, badges, toggles, panels, toasts, overlays, tweak pages). How to make added UI look and behave like the site's own, in every state and theme.
---
# Native design

The bar: someone who uses the site every day can't tell the UI wasn't built by the site's own team. It uses the site's fonts, colours, spacing, icon style and voice, never Riff's.

## 1. Reuse before you build
Prefer the first option that works:
1. **Clone.** Call `clone()` on a real element of the same kind next to where yours goes (a toolbar button, a chip, a menu item), then change its text or icon. It keeps the site's classes, so hover, focus and dark mode come for free. Clones drop ids and handlers, so attach yours with `on`.
2. **Site classes.** Build with `el()` using the human-readable classes you saw on that kind of element. If the site only has generated classes, go to option 3: those classes change on any deploy.
3. **Measured styles.** Use `el()`, `ui.*` or `layer()` styled with tokens you measured (step 2). A `layer` is Shadow DOM, so the site's CSS can't reach it. Every token has to be passed in through `css`.

## 2. Measure the neighbourhood
Read these from the elements right next to where your UI goes (`eval_in_page`, handle `css()`):
- Text: `font-family`, `font-size`, `font-weight`, `line-height`, `color` of neighbouring text and of a neighbouring control.
- Control: `background-color`, `border` (width, colour, radius), `padding`, `height`, and the `gap` between siblings.
- Accent: the background of the site's primary button.
- Theme: `page.theme`. If the site has both themes, take the same readings in the other one.

Put them in CSS custom properties at the top of your style and use only those. A value you didn't measure is a guess, and guesses are what make UI look pasted on.

## 3. Fit the place
- **Position.** Put it where the site would: inside the existing toolbar or action row, on its baseline and spacing, at the same icon size. Use a floating `layer` only when there is no natural home (a panel, a toast).
- **Voice.** Copy the site's label style (sentence case or Title Case, verb first, icon-only or text) and keep labels short.
- **Icons.** Draw them as inline SVG in `el("svg", …)` with `currentColor` and the site's stroke weight. Emoji and Unicode symbols look foreign on almost every site.

## 4. Every state
Each control needs: default, hover, `:focus-visible` (a keyboard ring like the site's), active or pressed, and disabled. Anything that does work also needs working, done and failed states. Failure is shown in place, in the site's voice.

Follow light and dark through `page.theme` and `page.on("theme")`, and honour `prefers-reduced-motion` in any animation.

## 5. Critique pass
After `run_tests` passes, `screenshot` the UI. Use `input` to hover and open it and screenshot those states too. Compare each piece against its neighbours:
- size, alignment and baseline
- font, colour, corner radius, spacing
- icon size and weight

Fix every mismatch you can name, then check the floor:
- text contrast at least 4.5:1
- click targets at least 24 px
- reachable by keyboard
- an `aria-label` on icon-only controls

These mean you designed instead of matched: gradients, glows, shadows or pill shapes the site doesn't use, an accent colour it doesn't have, emoji icons, or a card wrapped around a single button. Replace them with what the site actually does.
