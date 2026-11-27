---
name: native-design
description: Read before adding visible UI to a site (buttons, badges, toggles, panels, toasts, overlays, tweak pages) when the person named no other look, and for the control that opens a custom one. How to make added UI look and behave like the site's own.
---
# Native design

Use this when the person didn't name a look. If they did, `/docs/skills/themes.md` §6 decides the component's look, and this file still covers where it sits (§3) and the control that opens it. Either way, `/docs/skills/design.md` is the quality bar.

The bar: someone who uses the site every day can't tell the UI wasn't built by the site's own team. It uses the site's fonts, colours, spacing, icon style and voice, never Riff's.

## 1. Reuse before you build
Prefer the first option that works:
1. **Clone.** Call `clone()` on a real element of the same kind next to where yours goes (a toolbar button, a chip, a menu item), then change its text or icon. It keeps the site's classes, so hover, focus and dark mode come for free. Clones drop ids and handlers, so attach yours with `on`.
2. **Site classes.** Build with `el()` using the human-readable classes you saw on that kind of element. If the site only has generated classes, go to option 3: those classes change on any deploy.
3. **Measured styles.** Use `el()` or `layer()` styled with tokens you measured (step 2). `ui.*` widgets have a fixed look that can't be restyled, so keep them for quick utility tweaks. A `layer` is Shadow DOM, so the site's CSS can't reach it. Every token has to be passed in through `css`.

## 2. Measure the neighbourhood
Read these from the elements right next to where your UI goes (`eval_in_page`, handle `css()`):
- Text: `font-family`, `font-size`, `font-weight`, `line-height`, `color` of neighbouring text and of a neighbouring control.
- Control: `background-color`, `border` (width, colour, radius), `padding`, `height`, and the `gap` between siblings.
- Accent: the background of the site's primary button.
- Theme: `page.theme`. If the site has both themes, take the same readings in the other one.

Put them in CSS custom properties at the top of your style and use only those. A value you didn't measure is a guess, and guesses are what make UI look pasted on.

## 3. Fit the place
- **Position.** Put it where the site would: inside the existing toolbar or action row, on its baseline and spacing, at the same icon size. Use a floating `layer` only when there is no natural home (a panel, a toast).
- **Layout.** If the site has this kind of component, copy its layout. If it doesn't (a lyrics view on a video site), the tokens still come from the site, but the layout comes from the content: see **Signature** in `/docs/skills/design.md` §1.
- **Voice.** Copy the site's label style (sentence case or Title Case, verb first, icon-only or text) and keep labels short.
- **Icons.** Draw them as inline SVG in `el("svg", …)` with `currentColor` and the site's stroke weight. Emoji and Unicode symbols look foreign on almost every site.

## 4. Follow the site's states and themes
Copy the site's own hover, focus ring, pressed and disabled treatments (measure them with `input` hover and `eval_in_page`). Follow light and dark through `page.theme` and `page.on("theme")`.

## 5. Compare with the neighbours
In the critique (`/docs/skills/design.md` §5), hold each piece against the elements beside it: size, alignment and baseline; font, colour, radius and spacing; icon size and weight. Fix every mismatch you can name.
