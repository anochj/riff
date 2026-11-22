/**
 * Page snapshot compactor (SPEC §5.5): CDP accessibility tree + DOM attributes → a compact,
 * Playwright-ARIA-style outline with refs the agent can point at.
 *
 *   - navigation "Episodes" [ref=e14]
 *     - button "Episode 3" [ref=e22] {data-testid=ep-btn}
 *   - combobox "Audio" [ref=e31] value="•••"
 *
 * Pure: the test tab gathers the inputs (Accessibility.getFullAXTree, DOMSnapshot.captureSnapshot).
 */
import { STABLE_ATTRIBUTES, isGeneratedToken } from "../heal/selector-rules.ts";

export interface AXValue {
  value?: unknown;
}
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export interface SnapshotOptions {
  maxLines?: number;
  maxText?: number;
  /** Only render the subtree rooted at this backend node. */
  rootBackendNodeId?: number;
}

export interface Snapshot {
  text: string;
  /** ref ("e12") → backendDOMNodeId */
  refs: Map<string, number>;
  /** backendDOMNodeId → what the gate needs to judge a click. */
  describe: Map<number, { role: string; name: string }>;
}

/** Roles that only wrap content; dropped unless they carry a name or a stable attribute. */
const WRAPPER_ROLES = new Set(["generic", "none", "presentation", "group", "Section", "paragraph", "LayoutTable", "LayoutTableRow", "LayoutTableCell"]);
const SKIP_ROLES = new Set(["InlineTextBox", "LineBreak", "RootWebArea", "WebArea", "Iframe"]);
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "slider"]);
const STATE_PROPS = ["checked", "pressed", "expanded", "selected", "disabled"];

const PHONE = /\+?\d[\d\s().-]{7,20}\d/g;

/** Mask personal data before anything reaches the model (SPEC §5.5). */
export function maskPersonal(text: string): string {
  return maskEmails(text).replace(PHONE, "[phone]");
}

const LOCAL = /[\w.+-]/;
const DOMAIN = /[\w.-]/;

/**
 * Emails anywhere in the text ("email=jane@x.com", "?u=jane@x.com", "jane@x.com."), in linear time
 * (Codex review: a regex over the whole text was quadratic on long strings). Around each "@", scan a
 * bounded local part left and a domain right.
 */
export function maskEmails(text: string): string {
  let out = "";
  let last = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (at < last) continue;
    let start = at;
    while (start > last && at - start < 64 && LOCAL.test(text[start - 1]!)) start--;
    let end = at + 1;
    while (end < text.length && end - at <= 255 && DOMAIN.test(text[end]!)) end++;
    while (end > at + 1 && (text[end - 1] === "." || text[end - 1] === "-")) end--; // trailing punctuation
    const domain = text.slice(at + 1, end);
    if (start === at || !/^[\w-]+(\.[\w-]+)+$/.test(domain)) continue;
    out += `${text.slice(last, start)}[email]`;
    last = end;
  }
  return out + text.slice(last);
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Stable attributes only (selector rules), with generated ids dropped and hrefs reduced to paths. */
export function stableAttributes(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of STABLE_ATTRIBUTES) {
    const v = attrs[name];
    if (!v) continue;
    if (name === "id" && isGeneratedToken(v)) continue;
    if (name === "role") continue; // already shown as the role
    if (name === "href") {
      try {
        out.href = new URL(v, "https://x.invalid").pathname;
      } catch {
        out.href = v.slice(0, 60);
      }
      continue;
    }
    out[name] = v.slice(0, 60);
  }
  return out;
}

export function compactSnapshot(nodes: AXNode[], attrsByBackendId: Map<number, Record<string, string>>, options: SnapshotOptions = {}): Snapshot {
  const maxLines = options.maxLines ?? 600;
  const maxText = options.maxText ?? 80;
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const refs = new Map<string, number>();
  const describe = new Map<number, { role: string; name: string }>();
  const lines: string[] = [];
  let omitted = 0;
  let nextRef = 1;

  const roots = options.rootBackendNodeId !== undefined
    ? nodes.filter((n) => n.backendDOMNodeId === options.rootBackendNodeId)
    : nodes.filter((n) => !n.parentId || !byId.has(n.parentId));

  const visit = (node: AXNode, depth: number, parentName: string) => {
    const role = String(node.role?.value ?? "");
    const name = clip(maskPersonal(String(node.name?.value ?? "")), maxText);
    const attrs = stableAttributes(node.backendDOMNodeId !== undefined ? (attrsByBackendId.get(node.backendDOMNodeId) ?? {}) : {});
    const hasAttrs = Object.keys(attrs).length > 0;
    let keep = !node.ignored && !SKIP_ROLES.has(role) && role !== "";
    if (keep && WRAPPER_ROLES.has(role) && !name && !hasAttrs) keep = false;
    if (keep && role === "StaticText") keep = Boolean(name) && name !== parentName;

    let childDepth = depth;
    if (keep) {
      if (lines.length >= maxLines) {
        omitted++;
      } else if (role === "StaticText") {
        lines.push(`${"  ".repeat(depth)}- text "${name}"`);
      } else {
        const parts = [`${"  ".repeat(depth)}- ${role}`];
        if (name) parts.push(`"${name}"`);
        if (node.backendDOMNodeId !== undefined) {
          const ref = `e${nextRef++}`;
          refs.set(ref, node.backendDOMNodeId);
          describe.set(node.backendDOMNodeId, { role, name });
          parts.push(`[ref=${ref}]`);
        }
        if (hasAttrs) parts.push(`{${Object.entries(attrs).map(([k, v]) => `${k}=${v}`).join(" ")}}`);
        for (const p of node.properties ?? []) {
          if (STATE_PROPS.includes(p.name) && p.value?.value !== undefined && p.value.value !== false && p.value.value !== "false") parts.push(`[${p.name}${p.value.value === true || p.value.value === "true" ? "" : `=${String(p.value.value)}`}]`);
        }
        if (VALUE_ROLES.has(role) && node.value?.value !== undefined && String(node.value.value) !== "") parts.push(`value="•••"`);
        lines.push(parts.join(" "));
      }
      childDepth = depth + 1;
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) visit(child, childDepth, keep ? name : parentName);
    }
  };
  for (const root of roots) visit(root, 0, "");
  if (omitted) lines.push(`… ${omitted} more nodes omitted; inspect a ref to see its subtree`);
  return { text: lines.join("\n"), refs, describe };
}

/** DOMSnapshot.captureSnapshot → backendNodeId → attributes (first document only). */
export function attributesFromDomSnapshot(snapshot: {
  documents?: { nodes?: { backendNodeId?: number[]; attributes?: number[][] } }[];
  strings?: string[];
}): Map<number, Record<string, string>> {
  const out = new Map<number, Record<string, string>>();
  const strings = snapshot.strings ?? [];
  for (const doc of snapshot.documents ?? []) {
    const ids = doc.nodes?.backendNodeId ?? [];
    const attrs = doc.nodes?.attributes ?? [];
    ids.forEach((id, i) => {
      const flat = attrs[i] ?? [];
      const rec: Record<string, string> = {};
      for (let j = 0; j + 1 < flat.length; j += 2) rec[strings[flat[j]!] ?? ""] = strings[flat[j + 1]!] ?? "";
      out.set(id, rec);
    });
  }
  return out;
}
