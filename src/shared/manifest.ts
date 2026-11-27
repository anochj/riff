/** Tweak manifest: types and validation. See docs/SPEC.md §6.2. */

export const CAPABILITIES = [
  // Tier 0: this page only, through handles.
  "style",
  "dom.read", // v1 alias: reading is always allowed
  "dom.write",
  "input",
  "keyboard",
  "media",
  "storage",
  "image",
  "block",
  // Tier 1: leaves the page, bounded by the manifest (connects, declared services).
  "network",
  "clipboard",
  "download",
  "notify",
  "tabs",
  "menu",
  "ai",
  "schedule",
  // Tier 2: the page's own JS and the site's API, through declared hooks.
  "state",
  "page-hook",
  "site-actions",
  "main-world-bridge", // v1 alias of page-hook
  // Tier 3: raw DOM and code in the page's own world.
  "full-access",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Risk tier per capability (docs/RUNTIME_EXPANSION.md §2.2). */
export const CAPABILITY_TIER: Record<Capability, 0 | 1 | 2 | 3> = {
  style: 0, "dom.read": 0, "dom.write": 0, input: 0, keyboard: 0, media: 0, storage: 0, image: 0, block: 0,
  network: 1, clipboard: 1, download: 1, notify: 1, tabs: 1, menu: 1, ai: 1, schedule: 1,
  state: 2, "page-hook": 2, "site-actions": 2, "main-world-bridge": 2,
  "full-access": 3,
};

/** An extra site a multi-site tweak runs on. The primary site is the manifest's own `matches`. */
export interface PartSpec {
  id: string;
  matches: string[];
  excludeMatches?: string[];
  /** VFS file name inside the tweak, e.g. "parts/letterboxd.js". */
  entry: string;
  runAt?: RunAt;
}

/** A write to the person's account through the site's own API, sent with the page's fetch. */
export interface SiteActionSpec {
  id: string;
  description: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE" | "GET";
  /** URL with `*` wildcards, on one of the tweak's sites. */
  url: string;
  /** JSON body keys the request may carry (top level). Omit for no body. */
  bodyKeys?: string[];
  /** Accepted HTTP status range, default [200, 299]. */
  okStatus?: [number, number];
}

/** App state a tweak reads (React/Vue components, stores, page globals). */
export interface StateSpec {
  id: string;
  description: string;
  source: "global" | "component" | "redux" | "json-script";
  /** global: dotted path from window. component: CSS selector of a rendered element. json-script: selector of a <script type=json>. */
  target: string;
  /** Dotted path inside what the source yields, e.g. "hooks.2" or "props.items". */
  path?: string;
}

export interface ScheduleSpec {
  id: string;
  /** Minutes between runs (Chrome alarms: 1 minute minimum). */
  everyMinutes: number;
}

export interface SettingSpec {
  id: string;
  label: string;
  type: "number" | "text" | "boolean" | "choice" | "secret";
  default?: string | number | boolean;
  options?: string[];
  /** Secrets: the only origin the service worker attaches it to, and how. */
  origin?: string;
  header?: string;
}

/** Set by Riff (never the agent) when the person approves a tier-2/3 tweak or extra sites. */
export interface Approval {
  tier: number;
  sites: string[];
  /** Approved site-action scopes (siteActionScope): id + method + URL + body keys, not just the id. */
  siteActions: string[];
  approvedAt: number;
  summary: string;
}

export const LIBS = ["markdown", "csv", "dates", "fuzzy", "diff"] as const;

export type World = "USER_SCRIPT" | "MAIN";
export type RunAt = "document_start" | "document_end" | "document_idle";
export type BreakPolicy = "auto-fix" | "notify" | "disable";

export interface AnchorSpec {
  id: string;
  description: string;
  /** Ordered fallbacks: CSS, `role=<role>[name=/re/i]`, or `text=<text>`. */
  selectors: string[];
  required: boolean;
  multiple?: boolean;
  /** A content slot (including links read as data), whose text/href changes between items.
   * Only affects direct selector validation; relocation remains strict. */
  identity?: "content";
}

export type Postcondition = { anchor: string; timeoutMs?: number } & (
  | { kind: "exists" }
  | { kind: "absent" }
  | { kind: "visible" }
  | { kind: "hidden" }
  | { kind: "attr"; attr: string; equals?: string; matches?: string }
  | { kind: "text"; equals?: string; matches?: string }
  | { kind: "media"; prop: "playbackRate" | "paused" | "muted"; equals: number | boolean }
);

export interface ActionSpec {
  id: string;
  description: string;
  anchor: string;
  postcondition: Postcondition;
}

export interface TweakManifest {
  id: string;
  name: string;
  /** The user's original request, verbatim. Repairs never change it. */
  intent: string;
  version: number;
  runtimeVersion: string;
  matches: string[];
  excludeMatches?: string[];
  runAt: RunAt;
  allFrames: boolean;
  world: World;
  capabilities: Capability[];
  anchors: AnchorSpec[];
  actions: ActionSpec[];
  policy: { onBreak: BreakPolicy; maxRepairsPerDay: number };
  reloadOnDisable?: boolean;
  // ── v2 (runtimeVersion 2.x) ──
  /** Extra sites (multi-site tweaks). */
  parts?: PartSpec[];
  /** Origins `net` may reach ("https://api.example.com"), or "self" for each site's own origin. */
  connects?: string[];
  siteActions?: SiteActionSpec[];
  state?: StateSpec[];
  schedules?: ScheduleSpec[];
  settings?: SettingSpec[];
  libs?: string[];
  /** Riff-owned. */
  approval?: Approval;
}

/** The tweak's risk tier: its highest capability, or 1 if it reaches other sites. */
export function tierOf(m: Pick<TweakManifest, "capabilities" | "parts" | "connects">): number {
  let tier = 0;
  for (const c of m.capabilities ?? []) tier = Math.max(tier, CAPABILITY_TIER[c] ?? 0);
  if ((m.parts?.length ?? 0) > 0 || (m.connects ?? []).some((c) => c !== "self")) tier = Math.max(tier, 1);
  return tier;
}

/** Hosts of the extra-site parts (what the person approves as "also runs on"). */
export function partHosts(m: Pick<TweakManifest, "parts">): string[] {
  const out = new Set<string>();
  for (const p of m.parts ?? []) for (const pattern of p.matches) out.add(hostOfPattern(pattern));
  return [...out].filter(Boolean);
}

export function hostOfPattern(pattern: string): string {
  return (/^(?:\*|https?):\/\/([^/]*)\//.exec(pattern)?.[1] ?? "").toLowerCase().replace(/:\d+$/, "");
}

/** What a tweak can do beyond the page, in plain words (the card's disclosure lines). */
export function disclosures(m: TweakManifest): string[] {
  const caps = new Set(m.capabilities ?? []);
  const out: string[] = [];
  const others = (m.connects ?? []).filter((c) => c !== "self").map((c) => c.replace(/^https?:\/\//, ""));
  if (caps.has("network") && others.length) out.push(`Gets data from ${others.join(", ")}`);
  if (m.parts?.length) out.push(`Also runs on ${partHosts(m).join(", ")}`);
  if (caps.has("ai")) out.push("Sends page text to ChatGPT");
  if (caps.has("clipboard")) out.push("Can copy to your clipboard");
  if (caps.has("download")) out.push("Can save files to your computer");
  if (caps.has("notify")) out.push("Can show notifications");
  if (caps.has("tabs")) out.push("Can open tabs");
  if (caps.has("schedule")) out.push("Runs in the background on a schedule");
  if (caps.has("state")) out.push("Reads the site's internal data");
  if (caps.has("page-hook") || caps.has("main-world-bridge")) out.push("Changes how the site's own code behaves");
  for (const a of m.siteActions ?? []) out.push(`Can ${a.description.charAt(0).toLowerCase()}${a.description.slice(1)}`);
  if (caps.has("full-access")) out.push("Full access to this site's pages");
  return out;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/**
 * Chrome match pattern: <scheme>://<host><path>. See
 * https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns
 */
export function isValidMatchPattern(pattern: string): boolean {
  const m = /^(\*|https?|file):\/\/([^/]*)(\/.*)$/.exec(pattern);
  if (!m) return false;
  const [, scheme, host = "", path] = m;
  if (scheme === "file") return host === "" && path !== undefined;
  if (host === "*") return true;
  if (host === "") return false;
  // "*." may only appear as a prefix, and the rest must not contain wildcards.
  const rest = host.startsWith("*.") ? host.slice(2) : host;
  return rest.length > 0 && !rest.includes("*") && /^[a-z0-9.-]+(:\d+)?$/i.test(rest);
}

/** Does a URL fall under a Chrome match pattern? (Scheme, host with *. prefix, and path glob.) */
export function matchesUrl(pattern: string, url: string): boolean {
  if (!isValidMatchPattern(pattern)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const [, scheme = "", host = "", path = ""] = /^(\*|https?|file):\/\/([^/]*)(\/.*)$/.exec(pattern) ?? [];
  const proto = u.protocol.slice(0, -1);
  if (scheme === "*" ? proto !== "http" && proto !== "https" : scheme !== proto) return false;
  if (host !== "*") {
    const h = u.hostname.toLowerCase();
    const want = host.toLowerCase().replace(/:\d+$/, "");
    if (want.startsWith("*.")) {
      const base = want.slice(2);
      if (h !== base && !h.endsWith(`.${base}`)) return false;
    } else if (h !== want) return false;
  }
  const re = new RegExp(`^${path.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(u.pathname + u.search);
}

export function validateManifest(input: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  if (typeof input !== "object" || input === null) return [{ path: "", message: "manifest must be an object" }];
  const m = input as Partial<TweakManifest>;

  if (typeof m.id !== "string" || !/^twk_[A-Za-z0-9]+$/.test(m.id)) add("id", "must look like twk_<alphanumeric>");
  if (typeof m.name !== "string" || m.name.trim() === "") add("name", "required");
  if (typeof m.intent !== "string" || m.intent.trim() === "") add("intent", "required");
  if (!Number.isInteger(m.version) || (m.version ?? 0) < 1) add("version", "must be an integer ≥ 1");
  if (typeof m.runtimeVersion !== "string" || !SEMVER_RE.test(m.runtimeVersion)) add("runtimeVersion", "must be semver x.y.z");

  if (!Array.isArray(m.matches) || m.matches.length === 0) add("matches", "at least one match pattern required");
  else m.matches.forEach((p, i) => isValidMatchPattern(p) || add(`matches[${i}]`, `invalid match pattern: ${p}`));
  m.excludeMatches?.forEach((p, i) => isValidMatchPattern(p) || add(`excludeMatches[${i}]`, `invalid match pattern: ${p}`));

  if (!["document_start", "document_end", "document_idle"].includes(m.runAt as string)) add("runAt", "invalid");
  if (typeof m.allFrames !== "boolean") add("allFrames", "must be boolean");
  if (m.world !== "USER_SCRIPT" && m.world !== "MAIN") add("world", "must be USER_SCRIPT or MAIN");

  const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
  if (!Array.isArray(m.capabilities)) add("capabilities", "must be an array");
  caps.forEach((c, i) => (CAPABILITIES as readonly string[]).includes(c) || add(`capabilities[${i}]`, `unknown capability: ${c}`));
  if (m.world === "MAIN" && !caps.includes("main-world-bridge")) add("world", "MAIN world requires the main-world-bridge capability");

  const anchorIds = new Set<string>();
  if (!Array.isArray(m.anchors)) add("anchors", "must be an array");
  else
    m.anchors.forEach((a, i) => {
      const p = `anchors[${i}]`;
      if (!ID_RE.test(a?.id ?? "")) add(`${p}.id`, "invalid id");
      else if (anchorIds.has(a.id)) add(`${p}.id`, `duplicate anchor id: ${a.id}`);
      else anchorIds.add(a.id);
      if (!Array.isArray(a?.selectors) || a.selectors.length < 2)
        add(`${p}.selectors`, "need at least two selectors (primary + fallback)");
      if (typeof a?.required !== "boolean") add(`${p}.required`, "must be boolean");
      if (a?.identity !== undefined && a.identity !== "content") add(`${p}.identity`, 'must be "content"');
    });

  const actionIds = new Set<string>();
  if (!Array.isArray(m.actions)) add("actions", "must be an array");
  else
    m.actions.forEach((a, i) => {
      const p = `actions[${i}]`;
      if (!ID_RE.test(a?.id ?? "")) add(`${p}.id`, "invalid id");
      else if (actionIds.has(a.id)) add(`${p}.id`, `duplicate action id: ${a.id}`);
      else actionIds.add(a.id);
      if (!anchorIds.has(a?.anchor)) add(`${p}.anchor`, `unknown anchor: ${a?.anchor}`);
      if (Array.isArray(m.anchors) && m.anchors.some((s) => s?.id === a?.anchor && s.identity === "content")) add(`${p}.anchor`, "action targets cannot use content identity");
      if (!a?.postcondition) add(`${p}.postcondition`, "every state-changing action needs a postcondition");
      else {
        if (!anchorIds.has(a.postcondition.anchor)) add(`${p}.postcondition.anchor`, `unknown anchor: ${a.postcondition.anchor}`);
        postconditionIssues(a.postcondition, `${p}.postcondition`).forEach((i) => issues.push(i));
      }
    });

  v2Issues(m, caps as Capability[]).forEach((i) => issues.push(i));

  if (!m.policy || !["auto-fix", "notify", "disable"].includes(m.policy.onBreak)) add("policy.onBreak", "invalid");
  if (!m.policy || !Number.isInteger(m.policy.maxRepairsPerDay) || m.policy.maxRepairsPerDay < 0)
    add("policy.maxRepairsPerDay", "must be an integer ≥ 0");

  return issues;
}

const ORIGIN_RE = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i;
const SCHEDULE_MIN = 1;

/** Checks for the v2 fields (parts, connects, site actions, state, schedules, settings, libs). */
function v2Issues(m: Partial<TweakManifest>, caps: Capability[]): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const add = (path: string, message: string) => out.push({ path, message });
  const need = (cap: Capability, field: string) => !caps.includes(cap) && add(field, `needs the "${cap}" capability`);
  const ids = new Set<string>();
  const uniqueId = (id: unknown, path: string) => {
    if (typeof id !== "string" || !ID_RE.test(id)) return add(`${path}.id`, "invalid id");
    if (ids.has(`${path.split("[")[0]}:${id}`)) add(`${path}.id`, `duplicate id: ${id}`);
    ids.add(`${path.split("[")[0]}:${id}`);
  };
  if (m.parts !== undefined) {
    if (!Array.isArray(m.parts)) add("parts", "must be an array");
    else
      m.parts.forEach((p, i) => {
        uniqueId(p?.id, `parts[${i}]`);
        if (!Array.isArray(p?.matches) || !p.matches.length) add(`parts[${i}].matches`, "at least one match pattern");
        else p.matches.forEach((x, j) => isValidMatchPattern(x) || add(`parts[${i}].matches[${j}]`, `invalid match pattern: ${x}`));
        if (typeof p?.entry !== "string" || !/^parts\/[A-Za-z0-9_-]+\.js$/.test(p.entry)) add(`parts[${i}].entry`, 'must be "parts/<name>.js"');
      });
  }
  if (m.connects !== undefined) {
    if (!Array.isArray(m.connects)) add("connects", "must be an array");
    else m.connects.forEach((c, i) => c === "self" || ORIGIN_RE.test(String(c)) || add(`connects[${i}]`, 'must be "self" or an origin like "https://api.example.com" (no path)'));
    if (m.connects?.length) need("network", "connects");
  }
  if (m.siteActions !== undefined) {
    if (!Array.isArray(m.siteActions)) add("siteActions", "must be an array");
    else {
      if (m.siteActions.length) need("site-actions", "siteActions");
      m.siteActions.forEach((a, i) => {
        const p = `siteActions[${i}]`;
        uniqueId(a?.id, p);
        if (typeof a?.description !== "string" || !a.description.trim()) add(`${p}.description`, "required, in plain words");
        if (!["POST", "PUT", "PATCH", "DELETE", "GET"].includes(a?.method)) add(`${p}.method`, "must be GET, POST, PUT, PATCH or DELETE");
        if (typeof a?.url !== "string" || !/^https?:\/\/[^/*]+\//.test(a.url)) add(`${p}.url`, "must be an absolute URL on the site (wildcards * only after the host)");
        if (a?.bodyKeys !== undefined && (!Array.isArray(a.bodyKeys) || a.bodyKeys.some((k) => typeof k !== "string"))) add(`${p}.bodyKeys`, "must be an array of key names");
      });
    }
  }
  if (m.state !== undefined) {
    if (!Array.isArray(m.state)) add("state", "must be an array");
    else {
      if (m.state.length) need("state", "state");
      m.state.forEach((s, i) => {
        uniqueId(s?.id, `state[${i}]`);
        if (!["global", "component", "redux", "json-script"].includes(s?.source)) add(`state[${i}].source`, "must be global, component, redux or json-script");
        if (typeof s?.target !== "string" || !s.target) add(`state[${i}].target`, "required");
      });
    }
  }
  if (m.schedules !== undefined) {
    if (!Array.isArray(m.schedules)) add("schedules", "must be an array");
    else {
      if (m.schedules.length) need("schedule", "schedules");
      m.schedules.forEach((s, i) => {
        uniqueId(s?.id, `schedules[${i}]`);
        if (typeof s?.everyMinutes !== "number" || s.everyMinutes < SCHEDULE_MIN) add(`schedules[${i}].everyMinutes`, `must be a number ≥ ${SCHEDULE_MIN}`);
      });
    }
  }
  if (m.settings !== undefined) {
    if (!Array.isArray(m.settings)) add("settings", "must be an array");
    else
      m.settings.forEach((s, i) => {
        uniqueId(s?.id, `settings[${i}]`);
        if (typeof s?.label !== "string" || !s.label.trim()) add(`settings[${i}].label`, "required, in plain words");
        if (!["number", "text", "boolean", "choice", "secret"].includes(s?.type)) add(`settings[${i}].type`, "must be number, text, boolean, choice or secret");
        if (s?.type === "choice" && (!Array.isArray(s.options) || !s.options.length)) add(`settings[${i}].options`, "a choice needs options");
        if (s?.type === "secret") {
          if (!ORIGIN_RE.test(String(s.origin ?? ""))) add(`settings[${i}].origin`, "a secret needs the one origin it is sent to");
          else if (!(m.connects ?? []).includes(String(s.origin))) add(`settings[${i}].origin`, "must also be listed in connects");
          if (typeof s.header !== "string" || !/^[A-Za-z0-9-]+$/.test(s.header)) add(`settings[${i}].header`, 'a secret needs the request header it goes in, e.g. "x-api-key"');
        }
      });
  }
  if (m.libs !== undefined) {
    if (!Array.isArray(m.libs)) add("libs", "must be an array");
    else m.libs.forEach((l, i) => (LIBS as readonly string[]).includes(l) || add(`libs[${i}]`, `unknown lib; available: ${LIBS.join(", ")}`));
  }
  if (caps.includes("full-access") && m.world === "MAIN") add("world", 'keep world "USER_SCRIPT"; full access runs main.js in the page for you');
  return out;
}

export const POSTCONDITION_KINDS =["exists", "absent", "visible", "hidden", "attr", "text", "media"] as const;
const MEDIA_PROPS = ["playbackRate", "paused", "muted"];

/**
 * The runtime and the harness switch on `kind`; anything else can never pass, so every visit would
 * count as a failure (E2E M2: the agent wrote `{ "state": "visible" }` and validation accepted it).
 */
function postconditionIssues(raw: unknown, path: string): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const pc = raw as Record<string, unknown>;
  if (!(POSTCONDITION_KINDS as readonly unknown[]).includes(pc.kind)) {
    out.push({ path: `${path}.kind`, message: `must be one of ${POSTCONDITION_KINDS.join(", ")}, e.g. {"anchor":"panel","kind":"visible"}; see /docs/manifest.d.ts` });
    return out;
  }
  if (pc.timeoutMs !== undefined && (!Number.isInteger(pc.timeoutMs) || (pc.timeoutMs as number) < 0 || (pc.timeoutMs as number) > 30_000))
    out.push({ path: `${path}.timeoutMs`, message: "must be an integer from 0 to 30000" });
  if (pc.kind === "attr" && (typeof pc.attr !== "string" || !pc.attr)) out.push({ path: `${path}.attr`, message: 'an "attr" postcondition needs the attribute name' });
  if ((pc.kind === "attr" || pc.kind === "text") && pc.equals !== undefined && typeof pc.equals !== "string") out.push({ path: `${path}.equals`, message: "must be a string" });
  if ((pc.kind === "attr" || pc.kind === "text") && pc.matches !== undefined) {
    try {
      new RegExp(String(pc.matches));
    } catch {
      out.push({ path: `${path}.matches`, message: "must be a valid regular expression" });
    }
  }
  if (pc.kind === "media") {
    if (!MEDIA_PROPS.includes(pc.prop as string)) out.push({ path: `${path}.prop`, message: `must be one of ${MEDIA_PROPS.join(", ")}` });
    else if (typeof pc.equals !== (pc.prop === "playbackRate" ? "number" : "boolean")) out.push({ path: `${path}.equals`, message: pc.prop === "playbackRate" ? "must be a number" : "must be true or false" });
  }
  return out;
}

/**
 * Capability lock for repairs (SPEC §11.3): the repaired manifest may not widen
 * capabilities, change world, or broaden matches.
 */
export function capabilityLockViolations(before: TweakManifest, after: TweakManifest): string[] {
  const out: string[] = [];
  const added = after.capabilities.filter((c) => !before.capabilities.includes(c));
  if (added.length) out.push(`adds capabilities: ${added.join(", ")}`);
  if (after.world !== before.world) out.push(`changes world ${before.world} → ${after.world}`);
  const newMatches = after.matches.filter((p) => !before.matches.includes(p));
  if (newMatches.length) out.push(`adds match patterns: ${newMatches.join(", ")}`);
  // A repair that stops doing something isn't a repair. (Intent is not compared: Riff owns it, see ownedFields.)
  const actions = new Set((after.actions ?? []).map((a) => a.id));
  const dropped = (before.actions ?? []).filter((a) => !actions.has(a.id)).map((a) => a.id);
  if (dropped.length) out.push(`removes actions: ${dropped.join(", ")}`);
  // v2: a repair may keep or shrink what reaches beyond the page, never add to it.
  const addedOf = (a: string[] = [], b: string[] = []) => a.filter((x) => !b.includes(x));
  const connects = addedOf(after.connects, before.connects);
  if (connects.length) out.push(`adds connects: ${connects.join(", ")}`);
  const hosts = addedOf(partHosts(after), partHosts(before));
  if (hosts.length) out.push(`adds sites: ${hosts.join(", ")}`);
  // Within a known site, a part may not reach more pages either (Codex review: /public/* → /*).
  for (const p of after.parts ?? []) {
    const prev = (before.parts ?? []).find((b) => b.id === p.id);
    if (!prev) {
      if (!hosts.length) out.push(`adds part ${p.id}`);
      continue;
    }
    const wider = p.matches.filter((m) => !prev.matches.includes(m));
    const fewerExcludes = (prev.excludeMatches ?? []).filter((x) => !(p.excludeMatches ?? []).includes(x));
    if (wider.length || fewerExcludes.length) out.push(`widens part ${p.id}: ${[...wider, ...fewerExcludes.map((x) => `no longer excludes ${x}`)].join(", ")}`);
  }
  const siteActions = (after.siteActions ?? []).filter((a) => {
    const prev = (before.siteActions ?? []).find((p) => p.id === a.id);
    return !prev || prev.method !== a.method || prev.url !== a.url || addedOf(a.bodyKeys, prev.bodyKeys).length > 0;
  });
  if (siteActions.length) out.push(`adds or widens site actions: ${siteActions.map((a) => a.id).join(", ")}`);
  const schedules = addedOf((after.schedules ?? []).map((s) => s.id), (before.schedules ?? []).map((s) => s.id));
  if (schedules.length) out.push(`adds schedules: ${schedules.join(", ")}`);
  const faster = (after.schedules ?? []).filter((s) => {
    const prev = (before.schedules ?? []).find((p) => p.id === s.id);
    return prev && s.everyMinutes < prev.everyMinutes;
  });
  if (faster.length) out.push(`runs schedules more often: ${faster.map((s) => s.id).join(", ")}`);
  const state = (after.state ?? []).filter((s) => !(before.state ?? []).some((p) => p.id === s.id && p.source === s.source));
  if (state.length) out.push(`adds state sources: ${state.map((s) => s.id).join(", ")}`);
  return out;
}

/** What the person approves for a site action: the operation, not just its id. */
export function siteActionScope(a: Pick<SiteActionSpec, "id" | "method" | "url" | "bodyKeys">): string {
  return JSON.stringify({ id: a.id, method: a.method, url: a.url, bodyKeys: [...(a.bodyKeys ?? [])].sort() });
}

function parseScope(s: string): { id: string; method: string; url: string; bodyKeys: string[] } | undefined {
  try {
    const o = JSON.parse(s) as { id?: unknown; method?: unknown; url?: unknown; bodyKeys?: unknown };
    if (typeof o.id !== "string" || typeof o.method !== "string" || typeof o.url !== "string" || !Array.isArray(o.bodyKeys)) return undefined;
    return { id: o.id, method: o.method, url: o.url, bodyKeys: o.bodyKeys.map(String) };
  } catch {
    return undefined; // id-only approvals from before scopes covered nothing
  }
}

/** A secret setting can't change type, origin or header once it exists (its saved key is bound to them). */
export function secretSettingChanges(before: Pick<TweakManifest, "settings"> | undefined, after: Pick<TweakManifest, "settings">): string[] {
  const out: string[] = [];
  for (const old of before?.settings ?? []) {
    if (old.type !== "secret") continue;
    const now = (after.settings ?? []).find((s) => s.id === old.id);
    if (now && (now.type !== "secret" || now.origin !== old.origin || now.header !== old.header)) out.push(`setting "${old.id}" holds an API key: keep its type, origin and header, or use a new setting id`);
  }
  return out;
}

/** Approval needed before install: tier 2–3, or extra sites, that the job hasn't approved yet. */
export function approvalNeeded(m: TweakManifest, approved: Approval | undefined, previous?: TweakManifest): string[] {
  const out: string[] = [];
  const tier = tierOf(m);
  const prevApproved = previous?.approval;
  const have = Math.max(approved?.tier ?? 0, prevApproved?.tier ?? 0);
  if (tier >= 2 && have < tier) out.push(`this tweak needs tier ${tier} (${tier === 3 ? "full access" : "the site's internal data, code or account actions"})`);
  const sites = new Set([...(approved?.sites ?? []), ...(prevApproved?.sites ?? []), ...(previous ? partHosts(previous) : [])]);
  const newSites = partHosts(m).filter((h) => !sites.has(h));
  if (newSites.length) out.push(`it also runs on ${newSites.join(", ")}`);
  // An approval covers one operation: the same id, method and URL, and no body keys beyond those
  // approved (Codex review: an approved GET could be refined into a DELETE under the same id).
  const scopes = [...(approved?.siteActions ?? []), ...(prevApproved?.siteActions ?? []), ...(previous?.siteActions ?? []).map(siteActionScope)].map(parseScope).filter((x) => x !== undefined);
  const covered = (a: SiteActionSpec) => scopes.some((p) => p.id === a.id && p.method === a.method && p.url === a.url && (a.bodyKeys ?? []).every((k) => p.bodyKeys.includes(k)));
  const newActions = (m.siteActions ?? []).filter((a) => !covered(a));
  if (newActions.length) out.push(`it can ${newActions.map((a) => a.description.toLowerCase()).join(", ")}`);
  return out;
}

/** Rough: "com", "co.uk", "com.au". Enough to refuse `*.co.uk` without a suffix list. */
function looksLikePublicSuffix(domain: string): boolean {
  const labels = domain.split(".");
  if (labels.length < 2) return true;
  const [second, tld] = labels.slice(-2) as [string, string];
  return labels.length === 2 && tld.length === 2 && ["co", "com", "net", "org", "gov", "ac", "edu", "ne", "or"].includes(second);
}

export const DEFAULT_POLICY: TweakManifest["policy"] = { onBreak: "auto-fix", maxRepairsPerDay: 3 };

/**
 * Fields Riff owns, not the agent (E2E M2: the agent set policy and rewrote intent). Intent is the
 * person's words: the build request, then each follow-up appended; a repair keeps it. Policy is
 * kept from the installed version (or the default).
 */
export function ownedFields(kind: "build" | "refine" | "repair", request: string, before: TweakManifest | undefined, approved?: Approval): Pick<TweakManifest, "intent" | "policy" | "approval"> {
  const policy = before?.policy ?? DEFAULT_POLICY;
  // The approval is the person's: the job's own (from request_capability) merged over the installed one.
  const approval = mergeApproval(before?.approval, approved);
  const withApproval = <T extends object>(o: T) => (approval ? { ...o, approval } : { ...o, approval: undefined });
  if (kind === "build" || !before) return withApproval({ intent: request, policy });
  // A job may install more than once; append the follow-up only once.
  if (kind === "refine") return withApproval({ intent: before.intent.endsWith(`\nThen: ${request}`) ? before.intent : `${before.intent}\nThen: ${request}`, policy });
  return withApproval({ intent: before.intent, policy });
}

export function mergeApproval(a: Approval | undefined, b: Approval | undefined): Approval | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    tier: Math.max(a.tier, b.tier),
    sites: [...new Set([...a.sites, ...b.sites])],
    siteActions: [...new Set([...a.siteActions, ...b.siteActions])],
    approvedAt: Math.max(a.approvedAt, b.approvedAt),
    summary: b.summary || a.summary,
  };
}

/**
 * Match patterns stay on the site the job started from (E2E M2: the agent could widen matches).
 * A pattern's host must be the start host, or `*.<domain>` for a domain the start host is in (not
 * a bare public suffix). Patterns the installed version already had are allowed.
 */
export function siteScopeIssues(matches: string[], startUrl: string, previous: string[] = []): string[] {
  let start: string;
  try {
    start = new URL(startUrl).hostname.toLowerCase();
  } catch {
    return ["the job has no valid start page"];
  }
  const out: string[] = [];
  for (const p of matches) {
    if (previous.includes(p)) continue;
    const m = /^(\*|https?|file):\/\/([^/]*)\//.exec(p);
    const host = (m?.[2] ?? "").toLowerCase().replace(/:\d+$/, "");
    if (!m || m[1] === "file") {
      out.push(`${p} isn't a web page pattern`);
      continue;
    }
    if (host === start) continue;
    if (host.startsWith("*.")) {
      const base = host.slice(2);
      if (!looksLikePublicSuffix(base) && (start === base || start.endsWith(`.${base}`))) continue;
    }
    out.push(`${p} reaches beyond ${start}; keep matches on the site this tweak is for`);
  }
  return out;
}
