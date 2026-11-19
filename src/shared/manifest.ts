/** Tweak manifest: types and validation. See docs/SPEC.md §6.2. */

export const CAPABILITIES = [
  "style",
  "dom.read",
  "dom.write",
  "input",
  "keyboard",
  "media",
  "storage",
  "main-world-bridge",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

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
      if (!a?.postcondition) add(`${p}.postcondition`, "every state-changing action needs a postcondition");
      else {
        if (!anchorIds.has(a.postcondition.anchor)) add(`${p}.postcondition.anchor`, `unknown anchor: ${a.postcondition.anchor}`);
        postconditionIssues(a.postcondition, `${p}.postcondition`).forEach((i) => issues.push(i));
      }
    });

  if (!m.policy || !["auto-fix", "notify", "disable"].includes(m.policy.onBreak)) add("policy.onBreak", "invalid");
  if (!m.policy || !Number.isInteger(m.policy.maxRepairsPerDay) || m.policy.maxRepairsPerDay < 0)
    add("policy.maxRepairsPerDay", "must be an integer ≥ 0");

  return issues;
}

export const POSTCONDITION_KINDS = ["exists", "absent", "visible", "hidden", "attr", "text", "media"] as const;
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
export function ownedFields(kind: "build" | "refine" | "repair", request: string, before: TweakManifest | undefined): Pick<TweakManifest, "intent" | "policy"> {
  const policy = before?.policy ?? DEFAULT_POLICY;
  if (kind === "build" || !before) return { intent: request, policy };
  // A job may install more than once; append the follow-up only once.
  if (kind === "refine") return { intent: before.intent.endsWith(`\nThen: ${request}`) ? before.intent : `${before.intent}\nThen: ${request}`, policy };
  return { intent: before.intent, policy };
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
