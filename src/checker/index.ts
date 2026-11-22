/**
 * Code checker (SPEC §8, v2 in docs/RUNTIME_EXPANSION.md §2.1).
 *
 * - tweak / probe code runs in an SES Compartment, which is the sandbox boundary. The checker is a
 *   lint + policy gate: names must be declared, runtime functions need their capability, `ask`
 *   instructions must be literals, imports only from ./lib or riff:, no dynamic import/debugger.
 * - tests.js runs in the sandboxed harness without SES, so the strict v1 rules still apply there.
 */
import { parse, type Node } from "acorn";
import { fullAncestor } from "acorn-walk";
import { LIBS, type Capability } from "../shared/manifest.ts";
import { exportProblem, packageInfo, packageProblem } from "../shared/packages.ts";
import {
  ALLOWED_BUILTINS,
  BANNED_PROPERTIES,
  FULL_ACCESS_GLOBALS,
  OBJECT_ALLOWED_MEMBERS,
  RUNTIME_FUNCTIONS,
  TESTS_BUILTINS,
  normalizeCapabilities,
  type RuntimeFunctionName,
} from "../shared/runtime-api.ts";

export interface CheckIssue {
  line: number;
  column: number;
  message: string;
  suggestion?: string;
}

export interface CheckOptions {
  capabilities: readonly Capability[];
  /** "tweak" for tweak.js and its modules; "probe" for read-only eval_in_page snippets; "tests" for tests.js; "hooks" for hooks.js (MAIN world). */
  mode?: "tweak" | "probe" | "tests" | "hooks" | "page";
}

const PREFIX = '(async function __riffBody() {"use strict";\n';
const SUFFIX = "\n})";
const BANNED = new Set<string>(BANNED_PROPERTIES);
const OBJECT_MEMBERS = new Set<string>(OBJECT_ALLOWED_MEMBERS);

/** hooks.js runtime names (besides the JS built-ins): see src/runtime/hooks-sandbox.ts. */
const HOOKS_GLOBALS = ["hook", "emit", "log", "console"] as const;

/**
 * page/index.js (src/tweakpage/frame.ts): its own UI on its own document, plus the data/outward APIs.
 * No anchors, page, input on a site, media, hooks or state.
 */
const PAGE_RUNTIME = new Set([
  "$", "$$", "each", "el", "html", "layer", "ui", "view", "parse", "libs", "loadPackage", "settings", "log", "console",
  "wait", "every", "debounce", "throttle", "at", "idle", "setTimeout", "setInterval", "clearTimeout", "clearInterval",
  "requestAnimationFrame", "cancelAnimationFrame", "queueMicrotask", "store", "db", "channel", "net", "notify", "ask", "tabs", "clipboard", "download",
]);

type AnyNode = Node & Record<string, any>;

function parseCode(code: string, mode: NonNullable<CheckOptions["mode"]>): { ast: AnyNode; lineOffset: number } | CheckIssue {
  try {
    if (mode === "tests") {
      return { ast: parse(PREFIX + code + SUFFIX, { ecmaVersion: "latest", sourceType: "script", locations: true }) as AnyNode, lineOffset: 1 };
    }
    // Modules are strict; top-level return/await are allowed (the runtime wraps bodies in an async function).
    return { ast: parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode, lineOffset: 0 };
  } catch (err) {
    const e = err as SyntaxError & { loc?: { line: number; column: number } };
    const offset = mode === "tests" ? 1 : 0;
    return { line: Math.max(1, (e.loc?.line ?? 1 + offset) - offset), column: (e.loc?.column ?? 0) + 1, message: `syntax error: ${e.message.replace(/\s*\(\d+:\d+\)$/, "")}` };
  }
}

export function checkTweakCode(code: string, options: CheckOptions): CheckIssue[] {
  const mode = options.mode ?? "tweak";
  // v1 rules where there is no SES: the test harness only. hooks.js runs in the tweak's SES sandbox
  // (the page-world bridge runs no tweak code), so ordinary JS is fine there too.
  const strict = mode === "tests";
  const caps = normalizeCapabilities(options.capabilities);
  // A tweak's own page may always build UI on itself (as frame.ts grants).
  if (mode === "page") {
    caps.add("dom.write");
    caps.add("input");
  }
  const issues: CheckIssue[] = [];
  const parsed = parseCode(code, mode);
  if ("message" in parsed) return [parsed];
  const { ast, lineOffset } = parsed;
  const at = (node: AnyNode, message: string, suggestion?: string) => {
    const loc = node.loc?.start ?? { line: 1 + lineOffset, column: 0 };
    issues.push({ line: Math.max(1, loc.line - lineOffset), column: loc.column + 1, message, ...(suggestion ? { suggestion } : {}) });
  };

  // 1. Lexical scopes (strict mode): a declaration only covers its own scope. A flat "declared
  //    anywhere" set let `function f(chrome) {}` unlock the global `chrome` elsewhere (M1 review).
  const scopes = new Map<AnyNode, Set<string>>();
  const scopeOf = (node: AnyNode) => {
    let set = scopes.get(node);
    if (!set) scopes.set(node, (set = new Set()));
    return set;
  };
  const isFunction = (n: AnyNode) => n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";
  const isBlock = (n: AnyNode) =>
    isFunction(n) || ["Program", "BlockStatement", "ForStatement", "ForInStatement", "ForOfStatement", "SwitchStatement", "CatchClause", "StaticBlock"].includes(n.type);
  const nearest = (ancestors: AnyNode[], pred: (n: AnyNode) => boolean, skipSelf = true) => {
    for (let i = ancestors.length - (skipSelf ? 2 : 1); i >= 0; i--) if (pred(ancestors[i]!)) return ancestors[i]!;
    return ancestors[0]!;
  };
  const declareName = (id: AnyNode, scope: AnyNode) => {
    // Runtime names are compartment globals; shadowing one is legal JS but always a mistake here.
    if (mode !== "tests" && mode !== "hooks" && Object.hasOwn(RUNTIME_FUNCTIONS, id.name)) at(id, `\`${id.name}\` is a runtime function; pick another name`);
    scopeOf(scope).add(id.name);
  };
  const declarePattern = (p: AnyNode | null | undefined, scope: AnyNode): void => {
    if (!p) return;
    switch (p.type) {
      case "Identifier": declareName(p, scope); break;
      case "ObjectPattern": for (const prop of p.properties) declarePattern(prop.type === "RestElement" ? prop.argument : prop.value, scope); break;
      case "ArrayPattern": for (const el of p.elements) declarePattern(el, scope); break;
      case "RestElement": declarePattern(p.argument, scope); break;
      case "AssignmentPattern": declarePattern(p.left, scope); break;
    }
  };
  fullAncestor(ast, (node: AnyNode, _state: unknown, ancestors: AnyNode[]) => {
    switch (node.type) {
      case "VariableDeclaration": {
        const scope = node.kind === "var" ? nearest(ancestors, (n) => isFunction(n) || n.type === "Program") : nearest(ancestors, isBlock);
        for (const d of node.declarations) declarePattern(d.id, scope);
        break;
      }
      case "FunctionDeclaration":
        if (node.id) declareName(node.id, nearest(ancestors, isBlock));
        for (const p of node.params) declarePattern(p, node);
        break;
      case "FunctionExpression":
        if (node.id && node.id.name !== "__riffBody") declareName(node.id, node);
        for (const p of node.params) declarePattern(p, node);
        break;
      case "ArrowFunctionExpression":
        for (const p of node.params) declarePattern(p, node);
        break;
      case "ClassDeclaration":
        if (node.id) declareName(node.id, nearest(ancestors, isBlock));
        break;
      case "ClassExpression":
        if (node.id) declareName(node.id, node);
        break;
      case "CatchClause":
        declarePattern(node.param, node);
        break;
      case "ImportDeclaration":
        for (const s of node.specifiers) scopeOf(ancestors[0]!).add(s.local.name);
        break;
    }
  });
  const declaredAt = (name: string, ancestors: AnyNode[]) => ancestors.some((a) => scopes.get(a)?.has(name));
  // Variables holding a whole package (`const v = await loadPackage("valibot")`, also what the
  // bundler makes of `import * as v`), so a misspelt or made-up export is caught before it runs.
  const packageVars = new Map<AnyNode, Map<string, string>>();
  fullAncestor(ast, (node: AnyNode, _state: unknown, ancestors: AnyNode[]) => {
    if (node.type !== "VariableDeclarator" || !node.init) return;
    const name = loadedPackage(node.init);
    if (!name) return;
    const declaration = ancestors[ancestors.length - 2]!;
    if (node.id.type === "ObjectPattern") {
      for (const prop of node.id.properties as AnyNode[]) {
        if (prop.type !== "Property" || prop.computed) continue;
        const problem = exportProblem(name, String(prop.key.name ?? prop.key.value));
        if (problem) at(prop, problem);
      }
    } else if (node.id.type === "Identifier" && declaration.kind === "const") {
      const scope = nearest(ancestors, isBlock);
      packageVars.set(scope, (packageVars.get(scope) ?? new Map<string, string>()).set(node.id.name, name));
    }
  });
  /** The package a name refers to here, unless something nearer shadows it. */
  const packageOf = (name: string, ancestors: AnyNode[]) => {
    for (let i = ancestors.length - 1; i >= 0; i--) if (scopes.get(ancestors[i]!)?.has(name)) return packageVars.get(ancestors[i]!)?.get(name);
    return undefined;
  };
  const allDeclared = new Set([...scopes.values()].flatMap((s) => [...s]));

  // 2. Names the code may use.
  const runtimeAllowed = new Set<string>();
  const runtimeDenied = new Map<string, string>();
  if (mode !== "hooks") {
    for (const [name, info] of Object.entries(RUNTIME_FUNCTIONS) as [RuntimeFunctionName, (typeof RUNTIME_FUNCTIONS)[RuntimeFunctionName]][]) {
      if (mode === "tests") runtimeDenied.set(name, "is a runtime function; tests use the page/anchor/tweak helpers from the test context");
      else if (mode === "probe" && !info.probe) runtimeDenied.set(name, "not available in read-only probes");
      else if (mode === "page" && !PAGE_RUNTIME.has(name)) runtimeDenied.set(name, "is not available on a tweak's page (it isn't the site)");
      else if (info.capability && !caps.has(info.capability)) runtimeDenied.set(name, `requires the "${info.capability}" capability`);
      else runtimeAllowed.add(name);
    }
  }
  const builtins = new Set<string>(
    mode === "tests" ? [...TESTS_BUILTINS, "test", "expect", "mock"] : mode === "hooks" ? [...ALLOWED_BUILTINS, ...HOOKS_GLOBALS] : [...ALLOWED_BUILTINS, ...(mode === "page" ? ["root", "setTitle"] : []), ...(caps.has("full-access") && mode === "tweak" ? FULL_ACCESS_GLOBALS : [])],
  );
  const known = [...allDeclared, ...runtimeAllowed, ...builtins];
  const fullAccessHint = new Set<string>(mode === "tweak" ? FULL_ACCESS_GLOBALS : []);

  fullAncestor(ast, (node: AnyNode, _state: unknown, ancestors: AnyNode[]) => {
    switch (node.type) {
      case "Identifier": {
        const parent = ancestors[ancestors.length - 2];
        if (parent?.type === "FunctionExpression" && parent.id === node && node.name === "__riffBody") return;
        const name = node.name as string;
        const local = declaredAt(name, ancestors);
        // Which packages a tweak uses must be readable from its code: installing pins those builds.
        if (name === "loadPackage" && mode !== "tests" && mode !== "hooks" && !(parent?.type === "CallExpression" && parent.callee === node)) return at(node, 'call loadPackage("<name>") directly');
        if (local && (mode === "tests" || !runtimeDenied.has(name))) return;
        if (runtimeAllowed.has(name) || builtins.has(name) || local) return;
        const denied = runtimeDenied.get(name);
        if (denied) return at(node, `\`${name}\` ${denied}`);
        if (fullAccessHint.has(name) && !caps.has("full-access")) return at(node, `\`${name}\` is not available in tweaks`, "use the runtime ($, page, el…); raw DOM needs full access (request_capability)");
        return at(node, `\`${name}\` is not available in tweaks`, closest(name, known));
      }
      case "MemberExpression": {
        if (!strict) {
          const object = node.object as AnyNode;
          const wanted = node.computed ? (node.property.type === "Literal" ? node.property.value : undefined) : node.property.name;
          const from = object.type === "Identifier" ? packageOf(object.name, ancestors) : loadedPackage(object);
          const problem = from && typeof wanted === "string" ? exportProblem(from, wanted) : undefined;
          if (problem) at(node.property, problem);
          return;
        }
        const prop = node.property as AnyNode;
        if (!node.computed) {
          if (BANNED.has(prop.name)) at(prop, `property \`${prop.name}\` is not allowed`);
          if (node.object.type === "Identifier" && node.object.name === "Object" && !OBJECT_MEMBERS.has(prop.name))
            at(prop, `\`Object.${prop.name}\` is not allowed`, `use one of Object.${[...OBJECT_MEMBERS].join(", Object.")}`);
        } else if (prop.type === "Literal") {
          if (typeof prop.value === "string" && BANNED.has(prop.value)) at(prop, `property \`${prop.value}\` is not allowed`);
          if (node.object.type === "Identifier" && node.object.name === "Object") at(prop, "computed access on `Object` is not allowed");
        } else {
          at(node, "computed member access with a variable key (`a[k]`) is not allowed", "use .at(i) for arrays or a Map for lookups");
        }
        return;
      }
      case "AssignmentExpression":
      case "UpdateExpression": {
        // Global bindings could be replaced (`Promise = …`), also through destructuring (Codex review).
        const target = (node.type === "AssignmentExpression" ? node.left : node.argument) as AnyNode;
        for (const id of assignedIdentifiers(target)) if (!declaredAt(id.name, ancestors)) at(id, `cannot assign to \`${id.name}\`; declare your own variable`);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        if (node.left.type === "VariableDeclaration") return;
        for (const id of assignedIdentifiers(node.left)) if (!declaredAt(id.name, ancestors)) at(id, `cannot assign to \`${id.name}\`; declare your own variable`);
        return;
      }
      case "Literal":
        if (strict && typeof node.value === "string" && BANNED.has(node.value)) at(node, `string \`${node.value}\` is not allowed`);
        return;
      case "TemplateElement":
        if (strict) for (const banned of BANNED) if ((node.value?.cooked ?? "").includes(banned)) at(node, `string containing \`${banned}\` is not allowed`);
        return;
      case "ImportExpression":
        return at(node, "dynamic import() is not allowed");
      case "MetaProperty":
        if (node.meta.name === "import") at(node, "import.meta is not allowed");
        return;
      case "DebuggerStatement":
        return at(node, "debugger statements are not allowed");
      case "ImportDeclaration": {
        const src = String(node.source.value);
        if (mode !== "tweak" && mode !== "page") return at(node, "imports are only allowed in tweak files");
        if (src.startsWith("pkg:")) {
          const problem = packageProblem(src.slice(4));
          if (problem) at(node.source, problem);
          return;
        }
        if (!/^\.\/lib\/[A-Za-z0-9_-]+\.js$/.test(src) && !src.startsWith("riff:")) at(node.source, `import from "./lib/<name>.js", "riff:<lib>" or "pkg:<package>", not ${JSON.stringify(src)}`);
        if (src.startsWith("riff:") && !(LIBS as readonly string[]).includes(src.slice(5))) at(node.source, `unknown lib ${src}; available: ${LIBS.map((l) => `riff:${l}`).join(", ")}`);
        return;
      }
      case "ExportAllDeclaration":
        return at(node, "export * is not supported; export names explicitly");
      case "CallExpression": {
        // ask(): the instruction is fixed at build time, so page text can't change the task.
        if (node.callee.type === "Identifier" && node.callee.name === "ask" && !declaredAt("ask", ancestors)) {
          const first = node.arguments[0] as AnyNode | undefined;
          const literal = first && ((first.type === "Literal" && typeof first.value === "string") || (first.type === "TemplateLiteral" && first.expressions.length === 0));
          if (!literal) at(node, "ask()'s instruction must be a string literal; pass page data as the second argument");
        }
        if (node.callee.type === "Identifier" && node.callee.name === "loadPackage" && mode !== "tests" && mode !== "hooks") {
          const first = node.arguments[0] as AnyNode | undefined;
          if (first?.type !== "Literal" || typeof first.value !== "string") at(node, 'loadPackage takes a package name written out: loadPackage("pdf-lib")');
          else {
            const problem = packageProblem(first.value.replace(/^pkg:/, "")) ?? (first.value.startsWith("pkg:") ? `write loadPackage("${first.value.slice(4)}")` : undefined);
            if (problem) at(first, problem);
          }
        }
        return;
      }
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition": {
        if (!strict) return;
        const key = node.key as AnyNode;
        const keyName = node.computed ? (key?.type === "Literal" ? key.value : undefined) : (key?.name ?? key?.value);
        if (typeof keyName === "string" && BANNED.has(keyName)) at(key, `property \`${keyName}\` is not allowed`);
        return;
      }
      case "ObjectPattern":
        if (!strict) return;
        for (const prop of node.properties as AnyNode[]) {
          if (prop.type !== "Property") continue;
          const key = prop.key as AnyNode;
          const keyName = prop.computed ? (key.type === "Literal" ? key.value : undefined) : (key.name ?? key.value);
          if (typeof keyName === "string" && BANNED.has(keyName)) at(key, `property \`${keyName}\` is not allowed`);
          if (prop.computed && key.type !== "Literal") at(key, "computed keys in destructuring (`{ [k]: v } = …`) are not allowed");
        }
        return;
    }
  });

  return dedupe(issues);
}

/**
 * Every string literal (and expression-free template) in a source: ask() may only use one of these as
 * its instruction, enforced by the service worker (Codex review: aliasing `const q = ask` got past
 * the direct-call lint, letting page text become the task).
 */
export function stringLiterals(code: string): string[] {
  let ast: AnyNode;
  try {
    ast = parse(code, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode;
  } catch {
    return [];
  }
  const out = new Set<string>();
  fullAncestor(ast, (node: AnyNode) => {
    // Any length: ask("Spam?", …) is a valid instruction (Codex review).
    if (node.type === "Literal" && typeof node.value === "string") out.add(node.value);
    else if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
      const v = node.quasis[0]?.value?.cooked;
      if (typeof v === "string") out.add(v);
    }
  });
  return [...out];
}

/** Does main.js use module syntax or packages? It runs as a plain function body in the page. */
export function hasImports(code: string): boolean {
  let found = false;
  try {
    const ast = parse(code, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode;
    fullAncestor(ast, (node: AnyNode) => {
      if (/^(Import|Export\w+)Declaration$/.test(node.type)) found = true;
      if (node.type === "ImportExpression" && String(node.source.value ?? "").startsWith("pkg:")) found = true;
      if (node.type === "CallExpression" && node.callee.name === "loadPackage") found = true;
    });
  } catch {}
  return found;
}

/** The package in `await loadPackage("x")` (or without await, which gives a promise: not one). */
function loadedPackage(node: AnyNode): string | undefined {
  if (node.type !== "AwaitExpression") return undefined;
  const call = node.argument as AnyNode;
  const name = call.type === "CallExpression" && call.callee.type === "Identifier" && call.callee.name === "loadPackage" ? call.arguments[0]?.value : undefined;
  return typeof name === "string" && packageInfo(name) ? name : undefined;
}

// ── Sinks (docs/RUNTIME_EXPANSION.md §9.3) ──────────────────────────────────

const SINK_CALLS = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "open", "submit", "requestSubmit", "postMessage", "insertAdjacentHTML", "write", "writeln", "dispatchEvent", "importScripts", "setHTMLUnsafe"]);
const SINK_PROPS = new Set(["src", "srcset", "href", "action", "formAction", "srcdoc", "innerHTML", "outerHTML", "data", "poster", "location"]);
const SINK_NAMES = new Set(["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "location", "open", "eval", "Function"]);
const CODE_EVAL = new Set(["eval", "Function", "execScript", "importScripts"]);
const STRING_TIMERS = new Set(["setTimeout", "setInterval", "setImmediate"]);

/**
 * The data sinks a piece of code uses: network and navigation calls, URL/HTML property writes,
 * references to `location`, and "dynamic" for computed access on window/document. A repair that
 * adds a sink to a full-access tweak is held for the person (it could leak data).
 */
export function extractSinks(code: string): string[] {
  let ast: AnyNode;
  try {
    ast = parse(code, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode;
  } catch {
    return ["unparseable"];
  }
  const out = new Set<string>();
  fullAncestor(ast, (node: AnyNode, _s: unknown, ancestors: AnyNode[]) => {
    const parent = ancestors[ancestors.length - 2];
    switch (node.type) {
      case "CallExpression":
      case "NewExpression": {
        const c = node.callee as AnyNode;
        const name = c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed ? c.property.name : undefined;
        if (name && SINK_CALLS.has(name)) out.add(`call:${name}`);
        // Evaluating code can do anything a sink can (Codex review: window.eval('fetch(…)')).
        if (name && CODE_EVAL.has(name)) out.add(`call:${name}`);
        // Timers are only code evaluation when the first argument isn't a function.
        if (name && STRING_TIMERS.has(name)) {
          const first = node.arguments[0] as AnyNode | undefined;
          if (first && first.type !== "ArrowFunctionExpression" && first.type !== "FunctionExpression" && first.type !== "Identifier" && first.type !== "MemberExpression") out.add(`call:${name}(string)`);
          if (first && (first.type === "Identifier" || first.type === "MemberExpression")) out.add("dynamic");
        }
        return;
      }
      case "AssignmentExpression": {
        const t = node.left as AnyNode;
        if (t.type === "MemberExpression") {
          const prop = t.computed ? (t.property.type === "Literal" ? String(t.property.value) : undefined) : t.property.name;
          if (prop && SINK_PROPS.has(prop)) out.add(`write:${prop}`);
        } else if (t.type === "Identifier" && t.name === "location") out.add("write:location");
        return;
      }
      case "Identifier":
        if (SINK_NAMES.has(node.name) && !(parent?.type === "MemberExpression" && parent.property === node && !parent.computed) && !(parent?.type === "Property" && parent.key === node)) out.add(`ref:${node.name}`);
        return;
      case "MemberExpression": {
        // Any obj[key] with a computed key could name a sink (Codex review: navigator[k](url, data)),
        // so it counts; a repair that adds the first one is held.
        if (node.computed && node.property.type !== "Literal") out.add("dynamic");
        // An aliased sink is still a sink (Codex review: `const send = window.fetch; send(url)`).
        const name = node.computed ? (node.property.type === "Literal" ? String(node.property.value) : undefined) : node.property.name;
        if (name && (SINK_CALLS.has(name) || SINK_NAMES.has(name) || SINK_PROPS.has(name))) out.add(`ref:${name}`);
        return;
      }
      case "ObjectPattern":
        for (const p of node.properties as AnyNode[]) {
          const k = p.type === "Property" ? (p.computed ? (p.key.type === "Literal" ? String(p.key.value) : undefined) : (p.key.name ?? p.key.value)) : undefined;
          if (k && (SINK_CALLS.has(k) || SINK_NAMES.has(k) || SINK_PROPS.has(k))) out.add(`ref:${k}`);
          if (p.type === "Property" && p.computed && p.key.type !== "Literal") out.add("dynamic");
        }
        return;
    }
  });
  // setAttribute("src" | "href" | …, …) is a write too.
  fullAncestor(ast, (node: AnyNode) => {
    if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.computed || node.callee.property.name !== "setAttribute") return;
    const first = node.arguments[0] as AnyNode | undefined;
    if (first?.type === "Literal" && SINK_PROPS.has(String(first.value).toLowerCase() === "formaction" ? "formAction" : String(first.value))) out.add(`write:${String(first.value)}`);
    else if (first && first.type !== "Literal") out.add("dynamic");
  });
  return [...out].sort();
}

function dedupe(issues: CheckIssue[]): CheckIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const key = `${i.line}:${i.column}:${i.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Identifiers an assignment target writes to: `a`, `{ a, b: c }`, `[a, ...b]`, `{ a = 1 }`. Member targets write no binding. */
export function assignedIdentifiers(target: AnyNode | null | undefined): AnyNode[] {
  if (!target) return [];
  switch (target.type) {
    case "Identifier": return [target];
    case "ObjectPattern": return (target.properties as AnyNode[]).flatMap((p) => assignedIdentifiers(p.type === "RestElement" ? p.argument : p.value));
    case "ArrayPattern": return (target.elements as (AnyNode | null)[]).flatMap((e) => assignedIdentifiers(e));
    case "RestElement": return assignedIdentifiers(target.argument);
    case "AssignmentPattern": return assignedIdentifiers(target.left);
    default: return [];
  }
}

/** Closest known name by edit distance, as a "did you mean" hint. */
export function closest(name: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const c of candidates) {
    const d = levenshtein(name.toLowerCase(), c.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = c;
    }
  }
  return best ? `did you mean \`${best}\`?` : undefined;
}

function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}
