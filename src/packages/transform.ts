/**
 * Build-time transforms that make a bundled npm package run in a Riff package sandbox (SES).
 * Used by src/packages/build.ts only; nothing here ships in the extension.
 *
 * SES scans source text, not syntax: it refuses anything that looks like an HTML comment, a dynamic
 * import or a direct eval, even inside a string. Text replacement on minified code is not safe
 * (`n-->0` is a decrement), so edits are made per token and the result is proven to parse to the
 * same program before it is accepted.
 */
import { parse, tokTypes, type Comment, type Node, type Token } from "acorn";
import { full } from "acorn-walk";

type AnyNode = Node & Record<string, any>;

/** The patterns SES 1.14 refuses (ses/src/transforms.js). */
export const SES_REFUSED: [string, RegExp][] = [
  ["an HTML comment", /<!--|-->/],
  ["a dynamic import", /(^|[^.]|\.\.\.)\bimport(\s*(?:\(|\/[/*]))/],
  ["a direct eval", /(^|[^.])\beval(\s*\()/],
];

export class TransformError extends Error {}

/** Why SES would refuse this source, or undefined. */
export function sesRefusal(code: string): string | undefined {
  for (const [what, re] of SES_REFUSED) {
    const m = re.exec(code);
    if (m) return `${what}: …${code.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, " ")}…`;
  }
  return undefined;
}

// `import` and `eval` followed by a parenthesis, and the two HTML comment marks, spelled with an escape.
// The last character is escaped in `<!--`, because in a regex `(?<!--` the `<!` is syntax.
const escapeText = (raw: string) =>
  raw
    .replaceAll("<!--", "<!-\\x2D")
    .replaceAll("-->", "--\\x3E")
    .replace(/\bimport(?=\s*(?:\(|\/[/*]))/g, "\\x69mport")
    .replace(/\beval(?=\s*\()/g, "\\x65val");

const program = (code: string, hooks: { onToken?: (t: Token) => void; onComment?: Comment[] } = {}) =>
  parse(code, { ecmaVersion: "latest", sourceType: "module", ...hooks }) as AnyNode;

/** Rewrite `code` so SES accepts it, without changing what it does. Throws when it can't. */
export function sesSafe(code: string): string {
  const comments: Comment[] = [];
  const tokens: Token[] = [];
  const before = program(code, { onToken: (t) => tokens.push(t), onComment: comments });

  const taggedQuasis = new Set<number>();
  full(before, (node) => {
    const n = node as AnyNode;
    if (n.type === "ImportExpression") throw new TransformError(`real dynamic import() at ${n.start}`);
    if (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "eval") throw new TransformError(`real direct eval() at ${n.start}`);
    if (n.type === "TaggedTemplateExpression") for (const q of n.quasi.quasis) taggedQuasis.add(q.start);
  });

  const edits: { start: number; end: number; text: string }[] = [];
  for (const c of comments) edits.push({ start: c.start, end: c.end, text: /[\n\r\u2028\u2029]/.test(code.slice(c.start, c.end)) ? "\n" : " " });
  tokens.forEach((t, i) => {
    const raw = code.slice(t.start, t.end);
    if (t.type === tokTypes.string || t.type === tokTypes.regexp || t.type === tokTypes.template) {
      const text = escapeText(raw);
      if (text === raw) return;
      // A tag function can see the raw text, so an escape there would be a visible change.
      if (t.type === tokTypes.template && taggedQuasis.has(t.start)) throw new TransformError(`tagged template needs escaping at ${t.start}`);
      edits.push({ start: t.start, end: t.end, text });
      return;
    }
    // Operators that only look like a comment when written together: n-->0, a<!--b.
    const [b, c] = [tokens[i + 1], tokens[i + 2]];
    if (raw === "--" && b?.start === t.end && code[b.start] === ">") edits.push({ start: t.end, end: t.end, text: " " });
    if (raw === "<" && b?.start === t.end && code[b.start] === "!" && c?.start === b.end && code.startsWith("--", c.start)) edits.push({ start: t.end, end: t.end, text: " " });
  });
  let out = code;
  for (const e of edits.sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, e.start) + e.text + out.slice(e.end);

  const refused = sesRefusal(out);
  if (refused) throw new TransformError(`SES would still refuse ${refused}`);
  const difference = firstDifference(before, program(out));
  if (difference) throw new TransformError(`the transform changed the program: ${difference}`);
  return out;
}

const unescapeRegex = (pattern: string) => pattern.replaceAll("\\x2D", "-").replaceAll("\\x3E", ">").replaceAll("\\x69mport", "import").replaceAll("\\x65val", "eval");

/** Compare two ASTs by meaning: positions and raw spellings are ignored, regexes compared unescaped. */
export function firstDifference(a: unknown, b: unknown, path = "program"): string | undefined {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}: ${a.length} vs ${b.length} items`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return undefined;
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const [x, y] = [a as AnyNode, b as AnyNode];
    if (x.type !== y.type) return `${path}: ${x.type} vs ${y.type}`;
    if (x.type === "Literal" && x.regex) return y.regex && unescapeRegex(x.regex.pattern) === unescapeRegex(y.regex.pattern) && x.regex.flags === y.regex.flags ? undefined : `${path}: regex`;
    if (x.type === "TemplateElement") return x.value.cooked === y.value.cooked && x.tail === y.tail ? undefined : `${path}: template text`;
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (key === "start" || key === "end" || key === "raw") continue;
      // A directive's raw text; only "use strict" means anything, and it is never escaped.
      if (key === "directive" && x.directive !== "use strict" && y.directive !== "use strict") continue;
      const d = firstDifference(x[key], y[key], `${path}.${key}`);
      if (d) return d;
    }
    return undefined;
  }
  return Object.is(a, b) ? undefined : `${path}: ${String(a)} vs ${String(b)}`;
}

/**
 * The globals a package sandbox provides (src/runtime/packages.ts) plus the JS built-ins. Reading
 * one from a SES compartment goes through a proxy each time, which made some packages 2–5× slower;
 * the built file reads each it uses once into a constant.
 */
export const CAPTURABLE = [
  "Object", "Array", "String", "Number", "Boolean", "Symbol", "BigInt", "Function", "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Math", "JSON", "RegExp", "Date", "Intl",
  "Promise", "Reflect", "Proxy", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError",
  "ArrayBuffer", "DataView", "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "NaN", "Infinity",
  "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "structuredClone", "Blob", "crypto", "atob", "btoa", "console",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask",
];

/** Capturable globals the code mentions and never assigns. */
export function globalsToCapture(code: string): string[] {
  const used = new Set<string>();
  const assigned = new Set<string>();
  full(program(code), (node) => {
    const n = node as AnyNode;
    if (n.type === "Identifier") used.add(n.name);
    if (n.type === "AssignmentExpression" && n.left.type === "Identifier") assigned.add(n.left.name);
    if (n.type === "UpdateExpression" && n.argument.type === "Identifier") assigned.add(n.argument.name);
  });
  return CAPTURABLE.filter((name) => used.has(name) && !assigned.has(name));
}

/**
 * Wrap a bundle (a script that calls `__out(namespace)` once) as one expression: evaluating it in
 * a package sandbox gives the package's frozen exports.
 */
export function packageExpression(bundle: string): string {
  const captured = globalsToCapture(bundle);
  const prelude = captured.length ? `const {${captured.join(",")}}=globalThis;` : "";
  // `self` is the sandbox's own global: some packages find built-ins through it.
  return sesSafe(`(()=>{"use strict";${prelude}const self=globalThis;let __ns;const __out=(ns)=>{__ns=ns};(()=>{${bundle}\n})();return Object.freeze({...__ns})})()`);
}
