/**
 * Repairs keep their tests (SPEC §11.2 step 3): a repaired tests.js may update what an assertion
 * points at, never drop one. Each test (by name) must still make every assertion it made before.
 *
 * An assertion's identity is its matcher chain plus the shape of its arguments. The `expect()`
 * target may change (a new anchor or ref), and so may the expected text of toHaveText and
 * toContainText, because a site change can reword a label ("Show more" → "Read more"); a string
 * must stay a string and a RegExp a RegExp. Every other argument is fixed: attribute and style
 * names and values, action ids, numbers, booleans, object keys (Codex review:
 * `toHaveAttr("aria-pressed", "true")` must not become `toHaveAttr("id", /./)`).
 */
import { parse, type Node } from "acorn";
import { full } from "acorn-walk";
import { assignedIdentifiers } from "./index.ts";

type AnyNode = Node & Record<string, any>;

/** Pure. Human-readable reasons the new tests drop assertions from the old ones; empty if none. */
export function droppedAssertions(before: string, after: string): string[] {
  const old = assertionsByTest(before);
  if (!old) return []; // the old tests didn't parse; nothing to hold the repair to
  const now = reachableAssertions(after);
  if (!now) return ["tests.js doesn't parse"];
  const out = [...now.problems];
  for (const [name, wanted] of old) {
    const have = now.tests.get(name);
    if (!have) {
      out.push(`test "${name}" was removed`);
      continue;
    }
    const left = [...have];
    for (const sig of wanted) {
      const i = left.indexOf(sig);
      if (i >= 0) left.splice(i, 1);
      else out.push(`test "${name}" no longer checks ${sig}`);
    }
  }
  return out;
}

const parseTests = (source: string): AnyNode | undefined => {
  try {
    return parse(source, { ecmaVersion: "latest", sourceType: "script", allowAwaitOutsideFunction: true }) as AnyNode;
  } catch {
    return undefined;
  }
};

const testName = (nameArg: AnyNode | undefined, fallback: () => string): string =>
  nameArg?.type === "Literal" && typeof nameArg.value === "string" ? nameArg.value : nameArg?.type === "TemplateLiteral" && nameArg.expressions.length === 0 ? nameArg.quasis[0].value.cooked : fallback();

/** Test name → every assertion signature in it, wherever it appears. Used for the original tests. */
export function assertionsByTest(source: string): Map<string, string[]> | undefined {
  const ast = parseTests(source);
  if (!ast) return undefined;
  const tests = new Map<string, string[]>();
  let unnamed = 0;
  full(ast, (node: AnyNode) => {
    if (node.type !== "CallExpression" || node.callee?.type !== "Identifier" || node.callee.name !== "test") return;
    const [nameArg, fn] = node.arguments as AnyNode[];
    const name = testName(nameArg, () => `#${++unnamed}`);
    const sigs: string[] = [];
    if (fn) {
      full(fn, (inner: AnyNode) => {
        const sig = assertionSignature(inner, source);
        if (sig) sigs.push(sig);
      });
    }
    tests.set(name, [...(tests.get(name) ?? []), ...sigs]);
  });
  return tests;
}

/**
 * Test name → the assertions that always run, for repaired tests (Codex review: an assertion under
 * `if (false)` or after an early `return` still "appeared"). Counted: `await expect(…)…` statements
 * directly in the body of a top-level `test()` call whose body has no `return`. Redefining `expect`
 * or `test` is a problem in itself.
 */
export function reachableAssertions(source: string): { tests: Map<string, string[]>; problems: string[] } | undefined {
  const ast = parseTests(source);
  if (!ast) return undefined;
  const problems: string[] = [];
  const shadowed = [...declaredNames(ast)].filter((n) => n === "expect" || n === "test");
  if (shadowed.length) problems.push(`tests.js declares its own ${shadowed.join(" and ")}`);
  const replaced = [...assignedNames(ast)].filter((n) => n === "expect" || n === "test");
  if (replaced.length) problems.push(`tests.js assigns to ${replaced.join(" and ")}`);
  const tests = new Map<string, string[]>();
  let unnamed = 0;
  for (const stmt of ast.body as AnyNode[]) {
    const call = stmt.type === "ExpressionStatement" ? stmt.expression : undefined;
    if (call?.type !== "CallExpression" || call.callee?.type !== "Identifier" || call.callee.name !== "test") continue;
    const [nameArg, fn] = call.arguments as AnyNode[];
    const name = testName(nameArg, () => `#${++unnamed}`);
    const sigs: string[] = [];
    if (fn && (fn.type === "ArrowFunctionExpression" || fn.type === "FunctionExpression")) {
      if (fn.generator) {
        // The harness awaits fn(ctx); a generator returns an iterator and runs nothing (Codex review).
        problems.push(`test "${name}" is a generator function, so its body never runs`);
      } else if (fn.body.type !== "BlockStatement") {
        const sig = awaitedAssertion(fn.body, source);
        if (sig) sigs.push(sig);
      } else if (hasReturn(fn.body)) {
        problems.push(`test "${name}" has a return statement, so later assertions may not run`);
      } else {
        for (const inner of fn.body.body as AnyNode[]) {
          const sig = inner.type === "ExpressionStatement" ? awaitedAssertion(inner.expression, source) : undefined;
          if (sig) sigs.push(sig);
        }
      }
    }
    tests.set(name, [...(tests.get(name) ?? []), ...sigs]);
  }
  return { tests, problems };
}

/** `await expect(…).matcher(…)` → its signature. Unawaited assertions can finish after the test passes. */
function awaitedAssertion(node: AnyNode, source: string): string | undefined {
  return node.type === "AwaitExpression" ? assertionSignature(node.argument, source) : undefined;
}

/** A `return` in this function body, not counting nested functions. */
function hasReturn(node: AnyNode): boolean {
  if (!node || typeof node.type !== "string") return false;
  if (node.type === "ReturnStatement") return true;
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") return false;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      if (value.some((v) => v && typeof v === "object" && hasReturn(v as AnyNode))) return true;
    } else if (value && typeof value === "object" && hasReturn(value as AnyNode)) return true;
  }
  return false;
}

/** Every name the source assigns to, including through destructuring and `for (x of …)` (Codex review). */
function assignedNames(ast: AnyNode): Set<string> {
  const names = new Set<string>();
  full(ast, (node: AnyNode) => {
    const target = node.type === "AssignmentExpression" ? node.left : node.type === "UpdateExpression" ? node.argument : (node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left.type !== "VariableDeclaration" ? node.left : undefined;
    for (const id of assignedIdentifiers(target)) names.add(id.name);
  });
  return names;
}

/** Every name the source binds: variables, functions, classes, parameters, catch clauses. */
function declaredNames(ast: AnyNode): Set<string> {
  const names = new Set<string>();
  const fromPattern = (p: AnyNode | null | undefined): void => {
    if (!p) return;
    if (p.type === "Identifier") names.add(p.name);
    else if (p.type === "ObjectPattern") (p.properties as AnyNode[]).forEach((q) => fromPattern(q.type === "RestElement" ? q.argument : q.value));
    else if (p.type === "ArrayPattern") (p.elements as (AnyNode | null)[]).forEach(fromPattern);
    else if (p.type === "RestElement") fromPattern(p.argument);
    else if (p.type === "AssignmentPattern") fromPattern(p.left);
  };
  full(ast, (node: AnyNode) => {
    if (node.type === "VariableDeclarator") fromPattern(node.id);
    else if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      fromPattern(node.id);
      (node.params as AnyNode[]).forEach(fromPattern);
    } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") fromPattern(node.id);
    else if (node.type === "CatchClause") fromPattern(node.param);
  });
  return names;
}

/** `expect(x).not.toHaveText("a")` → `not.toHaveText("…")`. Only the outermost call of a chain counts. */
function assertionSignature(node: AnyNode, source: string): string | undefined {
  if (node.type !== "CallExpression" || node.callee?.type !== "MemberExpression") return undefined;
  const chain: string[] = [];
  let cur: AnyNode = node.callee;
  while (cur.type === "MemberExpression") {
    if (cur.computed || cur.property?.type !== "Identifier") return undefined;
    chain.unshift(cur.property.name);
    cur = cur.object;
  }
  if (cur.type !== "CallExpression" || cur.callee?.type !== "Identifier" || cur.callee.name !== "expect") return undefined;
  const matcher = chain.at(-1) ?? "";
  const args = (node.arguments as AnyNode[]).map((a) => shape(a, source, TEXT_MATCHERS.has(matcher))).join(", ");
  return `${chain.join(".")}(${args})`;
}

/** Matchers whose string / RegExp argument is page text that a site may reword. */
const TEXT_MATCHERS = new Set(["toHaveText", "toContainText"]);

function shape(node: AnyNode, source: string, textMayChange: boolean): string {
  switch (node.type) {
    case "Literal":
      if (textMayChange && node.regex) return "/…/";
      if (textMayChange && typeof node.value === "string") return '"…"';
      return String(node.raw ?? node.value);
    case "TemplateLiteral":
      return textMayChange ? '"…"' : source.slice(node.start, node.end);
    case "ObjectExpression":
      return `{${(node.properties as AnyNode[])
        .map((p) => (p.type === "Property" && !p.computed ? `${keyName(p.key)}: ${shape(p.value, source, false)}` : "…"))
        .sort()
        .join(", ")}}`;
    case "ArrayExpression":
      return `[${(node.elements as (AnyNode | null)[]).map((e) => (e ? shape(e, source, false) : "")).join(", ")}]`;
    case "UnaryExpression":
      return `${node.operator}${shape(node.argument, source, false)}`;
    default:
      return source.slice(node.start, node.end).replace(/\s+/g, " ");
  }
}

function keyName(key: AnyNode): string {
  return key.type === "Identifier" ? key.name : String(key.value);
}
