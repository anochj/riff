/** Build a Fingerprint from a live DOM element (runs inside user-script worlds). */
import type { Fingerprint } from "./fingerprint.ts";
import { STABLE_ATTRIBUTES, isGeneratedToken } from "./selector-rules.ts";

const MAX_TEXT = 200;
const LANDMARKS = new Set(["banner", "navigation", "main", "complementary", "contentinfo", "region", "search", "form", "dialog"]);

const IMPLICIT_ROLES: Record<string, string | ((el: Element) => string | undefined)> = {
  a: (el) => (el.hasAttribute("href") ? "link" : undefined),
  button: "button",
  nav: "navigation",
  main: "main",
  header: "banner",
  footer: "contentinfo",
  aside: "complementary",
  form: "form",
  dialog: "dialog",
  select: "combobox",
  textarea: "textbox",
  img: "img",
  ul: "list",
  ol: "list",
  li: "listitem",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  video: "video",
  input: (el) => {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    return ({ checkbox: "checkbox", radio: "radio", range: "slider", button: "button", submit: "button", search: "searchbox" } as Record<string, string>)[type] ?? "textbox";
  },
};

export function roleOf(el: Element): string | undefined {
  const explicit = el.getAttribute("role")?.split(/\s+/)[0];
  if (explicit) return explicit;
  const implicit = IMPLICIT_ROLES[el.localName];
  return typeof implicit === "function" ? implicit(el) : implicit;
}

/** Approximation of the accessible name; good enough for matching, not for a11y auditing. */
export function accessibleName(el: Element): string | undefined {
  const label = el.getAttribute("aria-label");
  if (label) return clip(label);
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .slice(0, 8).map((id) => {
        const target = el.ownerDocument.getElementById(id);
        return target ? boundedText(target) : "";
      })
      .join(" ");
    if (text.trim()) return clip(text);
  }
  const alt = el.getAttribute("alt") ?? el.getAttribute("title") ?? el.getAttribute("placeholder");
  if (alt) return clip(alt);
  const text = boundedText(el);
  return text.trim() ? clip(text) : undefined;
}

function clip(s: string): string {
  return s.slice(0, MAX_TEXT * 4).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}

function ownText(el: Element): string | undefined {
  let text = "";
  let visited = 0;
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) text += (node.textContent ?? "").slice(0, MAX_TEXT - text.length);
    if (++visited >= 64 || text.length >= MAX_TEXT) break;
  }
  return text.trim() ? clip(text) : undefined;
}

/** Bound collection itself, not just its result. No innerText/layout or full subtree strings. */
export function boundedText(el: Element): string {
  let text = "", visited = 0;
  let node: Node | null = el.firstChild;
  while (node && ++visited <= 64 && text.length < MAX_TEXT) {
    if (node.nodeType === Node.TEXT_NODE) text += (node.nodeValue ?? "").slice(0, MAX_TEXT - text.length);
    const skip = node.nodeType === Node.ELEMENT_NODE && ["script", "style", "template", "noscript"].includes((node as Element).localName);
    if (!skip && node.firstChild) node = node.firstChild;
    else {
      while (node && node !== el && !node.nextSibling) node = node.parentNode;
      node = !node || node === el ? null : node.nextSibling;
    }
  }
  return text;
}

function stableAttrs(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of STABLE_ATTRIBUTES) {
    const value = el.getAttribute(name)?.trim();
    if (!value) continue;
    if (name === "id" && isGeneratedToken(value)) continue;
    out[name] = name === "href" ? hrefPath(value) : value.slice(0, MAX_TEXT);
  }
  return out;
}

function hrefPath(href: string): string {
  try {
    return new URL(href, location.href).pathname;
  } catch {
    return href.slice(0, MAX_TEXT);
  }
}

function landmarkOf(el: Element): string | undefined {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const role = roleOf(p);
    if (role && LANDMARKS.has(role)) {
      const name = p.getAttribute("aria-label");
      return name ? `${role} "${clip(name)}"` : role;
    }
  }
  return undefined;
}

export function fingerprintOf(el: Element): Fingerprint {
  const path: string[] = [];
  for (let p: Element | null = el; p && p.localName !== "html" && path.length < 15; p = p.parentElement) {
    path.unshift(p.localName);
    if (p.localName === "body") break;
  }
  const parentEl = el.parentElement;
  const fp: Fingerprint = {
    tag: el.localName,
    role: roleOf(el),
    name: accessibleName(el),
    text: ownText(el),
    attrs: stableAttrs(el),
    // Bounded dimensions: similarity is quadratic, and a long list can't make one score expensive (M2 review).
    classes: [...el.classList].filter((c) => !isGeneratedToken(c)).slice(0, 10),
    path: path.slice(-15),
    siblings: parentEl ? Array.from({ length: Math.min(parentEl.children.length, 31) }, (_, i) => parentEl.children[i]!).filter((c) => c !== el).slice(0, 30).map((c) => c.localName) : [],
    landmark: landmarkOf(el),
  };
  if (parentEl) {
    fp.parent = { tag: parentEl.localName, role: roleOf(parentEl), attrs: stableAttrs(parentEl), text: ownText(parentEl) };
  }
  return fp;
}
