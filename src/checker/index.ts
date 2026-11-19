/**
 * Code checker for tweak bodies (SPEC §8). A lint + policy gate, not the security
 * boundary on its own: it is one of the layers in SPEC §7.3.
 */
import { parse, type Node } from "acorn";
import { fullAncestor } from "acorn-walk";
import type { Capability } from "../shared/manifest.ts";
import {
  ALLOWED_BUILTINS,
  BANNED_PROPERTIES,
  OBJECT_ALLOWED_MEMBERS,
  RUNTIME_FUNCTIONS,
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
  /** "tweak" for tweak.js; "probe" for read-only eval_in_page snippets; "tests" for tests.js. */
  mode?: "tweak" | "probe" | "tests";
}

const PREFIX = '(async function __riffBody() {"use strict";\n';
const SUFFIX = "\n})";
const BANNED = new Set<string>(BANNED_PROPERTIES);
const OBJECT_MEMBERS = new Set<string>(OBJECT_ALLOWED_MEMBERS);

// Minimal structural types for the ESTree nodes we inspect.
type AnyNode = Node & Record<string, any>;

export function checkTweakCode(code: string, options: CheckOptions): CheckIssue[] {
  const mode = options.mode ?? "tweak";
  const issues: CheckIssue[] = [];
  const at = (node: AnyNode, message: string, suggestion?: string) => {
    const loc = node.loc?.start ?? { line: 2, column: 0 };
    issues.push({ line: Math.max(1, loc.line - 1), column: loc.column + 1, message, ...(suggestion ? { suggestion } : {}) });
  };

  let ast: AnyNode;
  try {
    ast = parse(PREFIX + code + SUFFIX, { ecmaVersion: "latest", sourceType: "script", locations: true }) as AnyNode;
  } catch (err) {
    const e = err as SyntaxError & { loc?: { line: number; column: number } };
    return [{ line: Math.max(1, (e.loc?.line ?? 2) - 1), column: (e.loc?.column ?? 0) + 1, message: `syntax error: ${e.message.replace(/\s*\(\d+:\d+\)$/, "")}` }];
  }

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
  /** Nearest enclosing scope node, excluding `self` (ancestors end with the node itself). */
  const nearest = (ancestors: AnyNode[], pred: (n: AnyNode) => boolean, skipSelf = true) => {
    for (let i = ancestors.length - (skipSelf ? 2 : 1); i >= 0; i--) if (pred(ancestors[i]!)) return ancestors[i]!;
    return ancestors[0]!;
  };
  const declareName = (id: AnyNode, scope: AnyNode) => {
    // The wrapper binds runtime names with const; redeclaring one is a SyntaxError at injection time.
    if (mode !== "tests" && Object.hasOwn(RUNTIME_FUNCTIONS, id.name)) at(id, `\`${id.name}\` is a runtime function; pick another name`);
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
        // Strict mode: function declarations are block-scoped.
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
    }
  });
  const declaredAt = (name: string, ancestors: AnyNode[]) => ancestors.some((a) => scopes.get(a)?.has(name));
  const allDeclared = new Set([...scopes.values()].flatMap((s) => [...s]));

  // 2. Names the body may use.
  const runtimeAllowed = new Set<string>();
  const runtimeDenied = new Map<string, string>();
  for (const [name, info] of Object.entries(RUNTIME_FUNCTIONS) as [RuntimeFunctionName, (typeof RUNTIME_FUNCTIONS)[RuntimeFunctionName]][]) {
    if (mode === "tests") runtimeDenied.set(name, "is a runtime function; tests use the page/anchor/tweak helpers from the test context");
    else if (mode === "probe" && !info.probe) runtimeDenied.set(name, "not available in read-only probes");
    else if (info.capability && !options.capabilities.includes(info.capability)) runtimeDenied.set(name, `requires the "${info.capability}" capability`);
    else runtimeAllowed.add(name);
  }
  const builtins = new Set<string>(mode === "tests" ? [...ALLOWED_BUILTINS, "test", "expect"] : ALLOWED_BUILTINS);
  const known = [...allDeclared, ...runtimeAllowed, ...builtins];

  fullAncestor(ast, (node: AnyNode, _state: unknown, ancestors: AnyNode[]) => {
    switch (node.type) {
      case "Identifier": {
        const parent = ancestors[ancestors.length - 2];
        if (parent?.type === "FunctionExpression" && parent.id === node && node.name === "__riffBody") return;
        const name = node.name as string;
        const local = declaredAt(name, ancestors);
        if (local && (mode === "tests" || !runtimeDenied.has(name))) return;
        if (runtimeAllowed.has(name) || builtins.has(name) || local) return;
        const denied = runtimeDenied.get(name);
        if (denied) return at(node, `\`${name}\` ${denied}`);
        return at(node, `\`${name}\` is not available in tweaks`, closest(name, known));
      }
      case "MemberExpression": {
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
        // Built-ins are frozen, but their global bindings could be replaced (`Promise = …`), also
        // through destructuring (`({ expect } = …)`, `[Promise] = …`; Codex review).
        const target = (node.type === "AssignmentExpression" ? node.left : node.argument) as AnyNode;
        for (const id of assignedIdentifiers(target)) if (!declaredAt(id.name, ancestors)) at(id, `cannot assign to \`${id.name}\`; declare your own variable`);
        return;
      }
      case "ForInStatement":
      case "ForOfStatement": {
        // `for (x of …)` without let/const assigns to x.
        if (node.left.type === "VariableDeclaration") return;
        for (const id of assignedIdentifiers(node.left)) if (!declaredAt(id.name, ancestors)) at(id, `cannot assign to \`${id.name}\`; declare your own variable`);
        return;
      }
      case "Literal":
        if (typeof node.value === "string" && BANNED.has(node.value)) at(node, `string \`${node.value}\` is not allowed`);
        return;
      case "TemplateElement":
        for (const banned of BANNED) if ((node.value?.cooked ?? "").includes(banned)) at(node, `string containing \`${banned}\` is not allowed`);
        return;
      case "ImportExpression":
        return at(node, "dynamic import() is not allowed");
      case "MetaProperty":
        if (node.meta.name === "import") at(node, "import.meta is not allowed");
        return;
      case "DebuggerStatement":
        return at(node, "debugger statements are not allowed");
      case "Property":
      case "MethodDefinition":
      case "PropertyDefinition": {
        const key = node.key as AnyNode;
        const keyName = node.computed ? (key?.type === "Literal" ? key.value : undefined) : (key?.name ?? key?.value);
        if (typeof keyName === "string" && BANNED.has(keyName)) at(key, `property \`${keyName}\` is not allowed`);
        return;
      }
      case "ObjectPattern":
        // acorn-walk doesn't visit a pattern's Property nodes, so check them here. Destructuring with
        // a computed key reads a property, like `a[k]` (M1 review: it recovered Function).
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

function dedupe(issues: CheckIssue[]): CheckIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const key = `${i.line}:${i.column}:${i.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Closest known name by edit distance, as a "did you mean" hint. */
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
