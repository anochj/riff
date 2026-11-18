/** Selector rules (SPEC §10.1): prefer stable attributes, then role/name, then text, then semantic classes. */

export const STABLE_ATTRIBUTES = [
  "data-testid",
  "data-test",
  "data-qa",
  "data-cy",
  "id",
  "name",
  "aria-label",
  "aria-labelledby",
  "role",
  "href",
  "type",
  "placeholder",
  "alt",
  "title",
] as const;

/**
 * Heuristic for machine-generated class names / ids (CSS modules, styled-components,
 * emotion, JSS, styled-jsx, hashed build output). False positives only cost a fallback
 * tier, so this leans towards flagging.
 */
export function isGeneratedToken(token: string): boolean {
  if (token.length < 4) return false;
  if (/^(css|sc|jsx|emotion|makeStyles|jss|svelte)-[A-Za-z0-9_-]+$/.test(token)) return true; // library prefixes
  if (/^_[A-Za-z0-9]{4,}$/.test(token) && /\d/.test(token)) return true; // CSS-modules style "_3kd9s"
  if (/(?:^|[_-])[a-z0-9]{5,}$/i.test(token) && looksRandom(token.split(/[_-]/).at(-1) ?? "")) return true; // "Button_root__a8f3k"
  if (/^[0-9a-f]{6,}$/i.test(token) && /\d/.test(token)) return true; // hex hashes
  if (/^r[0-9a-z]{1,3}$/.test(token) || /^:r[0-9a-z]+:$/.test(token)) return true; // React useId
  return looksRandom(token);
}

/** Mixed letters and digits with no vowel-ish structure, e.g. "a8f3k2", "xY7qZ". */
function looksRandom(s: string): boolean {
  if (s.length < 5) return false;
  const digits = (s.match(/\d/g) ?? []).length;
  const letters = (s.match(/[a-z]/gi) ?? []).length;
  if (digits === 0 || letters === 0) return false;
  const caseFlips = (s.match(/[a-z][A-Z]|[A-Z][a-z]/g) ?? []).length;
  const digitLetterFlips = (s.match(/\d[a-z]|[a-z]\d/gi) ?? []).length;
  return digitLetterFlips >= 2 || (digits >= 2 && caseFlips >= 2);
}

export type SelectorTier = "attribute" | "role" | "text" | "class" | "structural";

export interface SelectorVerdict {
  selector: string;
  tier: SelectorTier;
  ok: boolean;
  problems: string[];
}

/** Classify one selector and list rule violations. Does not touch the DOM. */
export function checkSelector(selector: string): SelectorVerdict {
  const problems: string[] = [];
  const s = selector.trim();

  if (s.startsWith("role=")) {
    return { selector: s, tier: "role", ok: /^role=[a-z]+(\[name=.+\])?$/.test(s), problems: /^role=[a-z]+(\[name=.+\])?$/.test(s) ? [] : ["role selector must look like role=button[name=/text/i]"] };
  }
  if (s.startsWith("text=")) {
    return { selector: s, tier: "text", ok: s.length > 5, problems: s.length > 5 ? [] : ["empty text selector"] };
  }

  if (/:nth-(child|of-type|last-child|last-of-type)\(/.test(s)) problems.push("nth-child / nth-of-type positions are not allowed");
  const depth = s.split(/\s*[>+~]\s*|\s+/).filter(Boolean).length;
  if (depth > 3) problems.push(`selector is ${depth} levels deep (max 3)`);

  for (const m of s.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
    if (m[1] && isGeneratedToken(m[1])) problems.push(`generated class name: .${m[1]}`);
  }
  for (const m of s.matchAll(/#(-?[_a-zA-Z][\w-]*)/g)) {
    if (m[1] && isGeneratedToken(m[1])) problems.push(`generated id: #${m[1]}`);
  }
  for (const m of s.matchAll(/\[id[*^$|~]?=["']?([^"'\]]+)/g)) {
    if (m[1] && isGeneratedToken(m[1])) problems.push(`generated id: ${m[1]}`);
  }

  const usesStableAttr = STABLE_ATTRIBUTES.some((a) => s.includes(`[${a}`)) || /#[\w-]+/.test(s);
  const tier: SelectorTier = usesStableAttr ? "attribute" : /\.[\w-]/.test(s) ? "class" : "structural";
  if (tier === "structural") problems.push("selector has no stable attribute, role, text, or class");
  return { selector: s, tier, ok: problems.length === 0, problems };
}

/** Anchor-level rule: at least two valid selectors drawn from at least two tiers. */
export function checkAnchorSelectors(selectors: string[]): string[] {
  const verdicts = selectors.map(checkSelector);
  const issues = verdicts.filter((v) => !v.ok).flatMap((v) => v.problems.map((p) => `${v.selector}: ${p}`));
  const tiers = new Set(verdicts.filter((v) => v.ok).map((v) => v.tier));
  if (verdicts.filter((v) => v.ok).length < 2) issues.push("need at least two valid selectors");
  else if (tiers.size < 2) issues.push("fallback selectors should come from different tiers");
  return issues;
}
