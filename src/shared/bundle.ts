/**
 * Multi-file tweaks (docs/RUNTIME_EXPANSION.md §3.1): tweak.js (and parts, background.js) may import
 * from ./lib/<name>.js, riff:<lib> and pkg:<package>. This turns an entry plus its modules into one
 * body the runtime evaluates in the compartment. Modules run once each, in dependency order.
 */
import { parse, type Node } from "acorn";
import { full } from "acorn-walk";
import { WITH_TWEAK, exportProblem, packageHint, packageInfo, packageProblem } from "./packages.ts";

type AnyNode = Node & Record<string, any>;

export class BundleError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(`${file}: ${message}`);
  }
}

interface Rewritten {
  code: string;
  imports: string[];
}

/** `onPageLoad`: this code starts on every page visit, so large packages must be loaded on demand. */
function rewrite(file: string, source: string, isEntry: boolean, onPageLoad: boolean): Rewritten {
  let ast: AnyNode;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }) as AnyNode;
  } catch (err) {
    throw new BundleError(file, `syntax error: ${(err as Error).message}`);
  }
  const edits: { start: number; end: number; text: string }[] = [];
  const hoisted: string[] = [];
  const imports: string[] = [];
  const exported: string[] = [];
  // Exports are copied once, so they must not change later (Codex review: `export let` lost its
  // live binding). Top-level let/var names may not be exported.
  const mutableNames: string[] = [];
  for (const node of ast.body as AnyNode[]) {
    const d = node.type === "VariableDeclaration" ? node : node.type === "ExportNamedDeclaration" && node.declaration?.type === "VariableDeclaration" ? node.declaration : undefined;
    if (d && d.kind !== "const") for (const decl of d.declarations) collectNames(decl.id, mutableNames);
  }
  const mutable = new Set(mutableNames);
  const noMutable = (name: string) => {
    if (mutable.has(name)) throw new BundleError(file, `\`${name}\` is exported but declared with let/var; export a const (or a function that returns the current value)`);
  };
  const modRef = (src: string) =>
    src.startsWith("pkg:")
      ? `(await loadPackage(${JSON.stringify(src.slice(4))}, ${WITH_TWEAK}))`
      : src.startsWith("riff:")
        ? `libs[${JSON.stringify(src.slice(5))}]`
        : `__mods[${JSON.stringify(src)}]`;
  const known = (name: string) => {
    const problem = packageProblem(name);
    if (problem) throw new BundleError(file, problem);
  };
  // import("pkg:x") is the natural way to write a lazy load; SES refuses import(), so it becomes loadPackage.
  full(ast, (node) => {
    const n = node as AnyNode;
    if (n.type !== "ImportExpression") return;
    const spec = n.source.type === "Literal" && typeof n.source.value === "string" ? (n.source.value as string) : undefined;
    if (!spec?.startsWith("pkg:")) throw new BundleError(file, `import() only loads packages, written out: await import("pkg:<name>")${spec ? `. ${packageHint(spec) ?? `For ${spec}, use a top-level import`}` : ""}`);
    known(spec.slice(4));
    edits.push({ start: n.start, end: n.end, text: `loadPackage(${JSON.stringify(spec.slice(4))})` });
  });
  for (const node of ast.body as AnyNode[]) {
    if (node.type === "ImportDeclaration") {
      const src = String(node.source.value);
      if (src.startsWith("pkg:")) {
        const name = src.slice(4);
        known(name);
        const info = packageInfo(name)!;
        if (onPageLoad && info.load === "demand") throw new BundleError(file, `"pkg:${name}" is large (${Math.round(info.bytes / 1024)} KB), so it can't load on every page visit. Load it where it's needed: const x = await loadPackage("${name}")`);
        for (const s of node.specifiers as AnyNode[]) {
          if (s.type === "ImportNamespaceSpecifier") continue;
          const problem = exportProblem(name, s.type === "ImportDefaultSpecifier" ? "default" : String(s.imported.name ?? s.imported.value));
          if (problem) throw new BundleError(file, problem);
        }
      } else if (!src.startsWith("riff:")) {
        const hint = src.startsWith(".") ? undefined : packageHint(src);
        if (hint) throw new BundleError(file, hint);
        imports.push(src);
      }
      const parts: string[] = [];
      for (const s of node.specifiers as AnyNode[]) {
        if (s.type === "ImportNamespaceSpecifier") parts.push(`const ${s.local.name} = ${modRef(src)};`);
        else if (s.type === "ImportDefaultSpecifier") parts.push(`const ${s.local.name} = ${modRef(src)}.default;`);
        else parts.push(`const ${s.local.name} = ${modRef(src)}[${JSON.stringify(s.imported.name ?? s.imported.value)}];`);
      }
      // Imports are hoisted in JS: their bindings go before every statement (Codex review).
      hoisted.push(parts.join(" "));
      edits.push({ start: node.start, end: node.end, text: "" });
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.source) throw new BundleError(file, "re-exports (export … from) are not supported");
      if (node.declaration) {
        const d = node.declaration as AnyNode;
        if (d.type === "VariableDeclaration") {
          const names: string[] = [];
          for (const decl of d.declarations) collectNames(decl.id, names);
          names.forEach(noMutable);
          exported.push(...names);
        }
        else if (d.id) exported.push(d.id.name);
        edits.push({ start: node.start, end: d.start, text: "" });
      } else {
        for (const sp of node.specifiers as AnyNode[]) noMutable(sp.local.name);
        const pairs = (node.specifiers as AnyNode[]).map((s) => `${JSON.stringify(s.exported.name ?? s.exported.value)}: ${s.local.name}`);
        exported.push(...pairs.map((p) => `@${p}`));
        edits.push({ start: node.start, end: node.end, text: "" });
      }
    } else if (node.type === "ExportDefaultDeclaration") {
      const d = node.declaration as AnyNode;
      if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) {
        edits.push({ start: node.start, end: d.start, text: "" });
        exported.push(`@"default": ${d.id.name}`);
      } else {
        edits.push({ start: node.start, end: d.start, text: "const __default = " });
        if (source[node.end - 1] !== ";") edits.push({ start: node.end, end: node.end, text: ";" });
        exported.push(`@"default": __default`);
      }
    } else if (node.type === "ExportAllDeclaration") {
      throw new BundleError(file, "export * is not supported");
    }
  }
  let code = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, e.start) + e.text + code.slice(e.end);
  if (hoisted.length) code = `${hoisted.join("\n")}\n${code}`;
  if (!isEntry) {
    const fields = exported.map((n) => (n.startsWith("@") ? n.slice(1) : n));
    code = `${code}\nreturn Object.freeze({ ${fields.join(", ")} });`;
  }
  return { code, imports };
}

function collectNames(p: AnyNode, out: string[]): void {
  if (!p) return;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "ObjectPattern") for (const prop of p.properties) collectNames(prop.type === "RestElement" ? prop.argument : prop.value, out);
  else if (p.type === "ArrayPattern") for (const e of p.elements) collectNames(e, out);
  else if (p.type === "AssignmentPattern") collectNames(p.left, out);
  else if (p.type === "RestElement") collectNames(p.argument, out);
}

/**
 * Bundle `entry` (a file name like "tweak.js") with the ./lib modules it reaches.
 * `files` maps names relative to the tweak directory ("lib/a.js") to their source.
 * Returns the source unchanged when it has no imports or exports.
 */
export function bundle(entry: string, files: Record<string, string>): string {
  const source = files[entry];
  if (source === undefined) throw new BundleError(entry, "missing");
  if (!/\b(import|export)\b/.test(source)) return source;
  const onPageLoad = entry === "tweak.js" || entry.startsWith("parts/");
  const order: string[] = [];
  const done = new Map<string, Rewritten>();
  const visiting = new Set<string>();
  const visit = (spec: string, from: string) => {
    const name = spec.replace(/^\.\//, "");
    if (done.has(name)) return;
    if (visiting.has(name)) throw new BundleError(from, `import cycle through ${spec}`);
    const src = files[name];
    if (src === undefined) throw new BundleError(from, `cannot find ${spec} (write it as ${name})`);
    visiting.add(name);
    const r = rewrite(name, src, false, onPageLoad);
    for (const dep of r.imports) visit(dep, name);
    visiting.delete(name);
    done.set(name, r);
    order.push(name);
  };
  const main = rewrite(entry, source, true, onPageLoad);
  for (const dep of main.imports) visit(dep, entry);
  if (!order.length && main.code === source) return source;
  if (!order.length) return main.code;
  // Modules may use top-level await (Codex review): each runs as an async function, awaited in
  // dependency order. The runtime evaluates the whole bundle inside an async function body.
  const modules = order.map((name) => `__mods[${JSON.stringify(`./${name}`)}] = await (async () => {\n${done.get(name)!.code}\n})();`).join("\n");
  return `const __mods = {};\n${modules}\n${main.code}`;
}

/** Module files of a tweak workspace, relative to its directory. */
export function moduleFiles(all: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(all).filter(([k]) => /^lib\/[A-Za-z0-9_-]+\.js$/.test(k)));
}
