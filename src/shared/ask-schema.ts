/**
 * Typed answers for runtime ask() (docs/RUNTIME_EXPANSION.md §4.7): the model's reply must match a
 * small schema, so a prompt-injected answer can only be one of the values the tweak expects.
 */
export type AskSchema =
  | "boolean"
  | "number"
  | "string"
  | { type: "string"; max?: number }
  | { type: "number"; min?: number; max?: number }
  | { enum: (string | number | boolean | null)[] }
  | { type: "array"; items: AskSchema; max?: number }
  | { type: "object"; properties: Record<string, AskSchema> };

const MAX_STRING = 2000;
const MAX_ITEMS = 100;

export function schemaIssues(s: unknown, path = "schema", depth = 0): string[] {
  if (depth > 4) return [`${path}: nested too deeply (4 levels max)`];
  if (s === "boolean" || s === "number" || s === "string") return [];
  if (!s || typeof s !== "object") return [`${path}: use "boolean", "number", "string", { enum }, { type: "array", items }, or { type: "object", properties }`];
  const o = s as Record<string, unknown>;
  if (Array.isArray(o.enum)) return o.enum.length && o.enum.length <= 50 ? [] : [`${path}.enum: 1–50 values`];
  if (o.type === "string" || o.type === "number") return [];
  if (o.type === "array") return schemaIssues(o.items, `${path}.items`, depth + 1);
  if (o.type === "object" && o.properties && typeof o.properties === "object") {
    const keys = Object.keys(o.properties);
    if (!keys.length || keys.length > 20) return [`${path}.properties: 1–20 keys`];
    return keys.flatMap((k) => schemaIssues((o.properties as Record<string, unknown>)[k], `${path}.${k}`, depth + 1));
  }
  return [`${path}: unknown schema`];
}

/** Coerce and check a parsed reply. Throws when it doesn't fit. */
export function conform(s: AskSchema, v: unknown, path = "answer"): unknown {
  if (s === "boolean") {
    if (typeof v === "boolean") return v;
    if (v === "true" || v === "false") return v === "true";
    throw new Error(`${path}: expected true/false`);
  }
  if (s === "number" || (typeof s === "object" && "type" in s && s.type === "number")) {
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`${path}: expected a number`);
    const o = s as { min?: number; max?: number };
    if (typeof s === "object" && ((o.min !== undefined && n < o.min) || (o.max !== undefined && n > o.max))) throw new Error(`${path}: out of range`);
    return n;
  }
  if (s === "string" || (typeof s === "object" && "type" in s && s.type === "string")) {
    if (typeof v !== "string") throw new Error(`${path}: expected text`);
    const max = typeof s === "object" ? Math.min((s as { max?: number }).max ?? MAX_STRING, MAX_STRING) : MAX_STRING;
    return v.slice(0, max);
  }
  if ("enum" in s) {
    if (!s.enum.includes(v as never)) throw new Error(`${path}: must be one of ${JSON.stringify(s.enum)}`);
    return v;
  }
  if (s.type === "array") {
    if (!Array.isArray(v)) throw new Error(`${path}: expected a list`);
    return v.slice(0, Math.min(s.max ?? MAX_ITEMS, MAX_ITEMS)).map((x, i) => conform(s.items, x, `${path}[${i}]`));
  }
  if (s.type === "object") {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${path}: expected an object`);
    return Object.fromEntries(Object.entries(s.properties).map(([k, sub]) => [k, conform(sub, (v as Record<string, unknown>)[k], `${path}.${k}`)]));
  }
  throw new Error(`${path}: unknown schema`);
}

/** Pull the first JSON value out of a model reply (it may wrap it in prose or a code fence). */
export function parseReply(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(t);
  } catch {}
  const m = /[[{][\s\S]*[\]}]|"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null/.exec(t);
  if (!m) throw new Error("the answer was not JSON");
  return JSON.parse(m[0]);
}
