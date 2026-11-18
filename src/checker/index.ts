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
  /** "tweak" for tweak.js; "probe" for read-only eval_in_page snippets. */
  mode?: "tweak" | "probe";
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

  // 1. Every name declared anywhere in the body (flat, conservative).
  const declared = new Set<string>();
  const declareName = (id: AnyNode) => {
    // The wrapper binds runtime names with const; redeclaring one is a SyntaxError at injection time.
    if (Object.hasOwn(RUNTIME_FUNCTIONS, id.name)) at(id, `\`${id.name}\` is a runtime function; pick another name`);
    declared.add(id.name);
  };
  const declarePattern = (p: AnyNode | null | undefined): void => {
    if (!p) return;
    switch (p.type) {
      case "Identifier": declareName(p); break;
      case "ObjectPattern": for (const prop of p.properties) declarePattern(prop.type === "RestElement" ? prop.argument : prop.value); break;
      case "ArrayPattern": for (const el of p.elements) declarePattern(el); break;
      case "RestElement": declarePattern(p.argument); break;
      case "AssignmentPattern": declarePattern(p.left); break;
    }
  };
  fullAncestor(ast, (node: AnyNode) => {
    switch (node.type) {
      case "VariableDeclarator": declarePattern(node.id); break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        if (node.id && node.id.name !== "__riffBody") declareName(node.id);
        for (const p of node.params) declarePattern(p);
        break;
      case "ClassDeclaration":
      case "ClassExpression": if (node.id) declareName(node.id); break;
      case "CatchClause": declarePattern(node.param); break;
    }
  });
  declared.delete("__riffBody");

  // 2. Names the body may use.
  const runtimeAllowed = new Set<string>();
  const runtimeDenied = new Map<string, string>();
  for (const [name, info] of Object.entries(RUNTIME_FUNCTIONS) as [RuntimeFunctionName, (typeof RUNTIME_FUNCTIONS)[RuntimeFunctionName]][]) {
    if (mode === "probe" && !info.probe) runtimeDenied.set(name, "not available in read-only probes");
    else if (info.capability && !options.capabilities.includes(info.capability)) runtimeDenied.set(name, `requires the "${info.capability}" capability`);
    else runtimeAllowed.add(name);
  }
  const builtins = new Set<string>(ALLOWED_BUILTINS);
  const known = [...declared, ...runtimeAllowed, ...builtins];

  fullAncestor(ast, (node: AnyNode, _state: unknown, ancestors: AnyNode[]) => {
    switch (node.type) {
      case "Identifier": {
        const parent = ancestors[ancestors.length - 2];
        if (parent?.type === "FunctionExpression" && parent.id === node && node.name === "__riffBody") return;
        const name = node.name as string;
        if (declared.has(name) && !runtimeDenied.has(name)) return;
        if (runtimeAllowed.has(name) || builtins.has(name) || declared.has(name)) return;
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
      case "PropertyDefinition":
        if (!node.computed && BANNED.has(node.key?.name ?? node.key?.value)) at(node.key, `property \`${node.key.name ?? node.key.value}\` is not allowed`);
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
