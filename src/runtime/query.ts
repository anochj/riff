/**
 * Riff's selector engine (SPEC §10.1), shared by the runtime (tweaks at visit time) and the
 * test tab's `query` tool, so the agent tests selectors exactly as tweaks will resolve them.
 *   CSS · role=<role>[name=/re/flags] · text=<exact own text>
 */
import { accessibleName, roleOf } from "../heal/extract.ts";

/** Never match document metadata or non-rendered content (spike S3: text= matched <title>). */
const NON_RENDERED = new Set(["head", "title", "meta", "link", "script", "style", "template", "noscript"]);

function candidates(root: ParentNode): Element[] {
  return [...root.querySelectorAll("*")].filter((el) => !NON_RENDERED.has(el.localName) && !el.closest("head"));
}

export function querySelectorAllRiff(selector: string, root: ParentNode): Element[] {
  if (selector.startsWith("role=")) {
    const m = /^role=([a-z]+)(?:\[name=\/(.+)\/([a-z]*)\])?$/.exec(selector);
    if (!m) return [];
    const [, role, pattern, flags] = m;
    const re = pattern ? new RegExp(pattern, flags) : undefined;
    return candidates(root).filter((el) => roleOf(el) === role && (!re || re.test(accessibleName(el) ?? "")));
  }
  if (selector.startsWith("text=")) {
    const text = selector.slice(5).trim().toLowerCase();
    return candidates(root).filter((el) => {
      const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("").trim().toLowerCase();
      return own === text;
    });
  }
  try {
    return [...root.querySelectorAll(selector)];
  } catch {
    return [];
  }
}
