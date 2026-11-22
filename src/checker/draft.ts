/** Whole-draft checks shared by the agent (run_tests) and the service worker (install). */
import type { TweakManifest } from "../shared/manifest.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { checkTweakCode, extractSinks, hasImports, stringLiterals } from "./index.ts";

/** The ask() instructions a draft's code may use: the string literals of every file that runs sandboxed. */
export function draftAskInstructions(code: string, extras: TweakExtras | undefined): string[] {
  const files = [code, ...Object.values(extras?.parts ?? {}), extras?.background ?? "", extras?.page ?? ""];
  return [...new Set(files.filter(Boolean).flatMap((f) => stringLiterals(f)))];
}

/** Check every file of a draft with the checker in the right mode (also used by run_tests). */
export function draftCodeIssues(manifest: TweakManifest, code: string, extras: TweakExtras | undefined): string[] {
  const caps = manifest.capabilities ?? [];
  const fmt = (file: string, issues: { line: number; column: number; message: string }[]) => issues.map((i) => `${file} ${i.line}:${i.column} ${i.message}`);
  const out = fmt("tweak.js", checkTweakCode(code, { capabilities: caps }));
  for (const p of manifest.parts ?? []) if (extras?.parts?.[p.id] !== undefined) out.push(...fmt(p.entry, checkTweakCode(extras.parts[p.id]!, { capabilities: caps })));
  if (extras?.background !== undefined) out.push(...fmt("background.js", checkTweakCode(extras.background, { capabilities: caps })));
  if (extras?.page !== undefined) out.push(...fmt("page/index.js", checkTweakCode(extras.page, { capabilities: caps, mode: "page" })));
  if (extras?.hooks !== undefined) {
    if (!caps.includes("page-hook") && !caps.includes("main-world-bridge")) out.push('hooks.js needs the "page-hook" capability');
    else out.push(...fmt("hooks.js", checkTweakCode(extras.hooks, { capabilities: caps, mode: "hooks" })));
  }
  if (extras?.main !== undefined) {
    if (!caps.includes("full-access")) out.push('main.js needs the "full-access" capability');
    else if (extractSinks(extras.main).includes("unparseable")) out.push("main.js: syntax error");
    else if (hasImports(extras.main)) out.push("main.js runs in the page itself, so it can't import anything; use packages in tweak.js");
  }
  if ((manifest.schedules?.length ?? 0) > 0 && extras?.background === undefined) out.push("manifest.schedules needs a background.js that calls schedule(id, fn)");
  return out;
}

/** Every data sink a version's code uses (tier 3 and hooks.js); a repair may not add any. */
export function versionSinks(code: string, extras: TweakExtras | undefined, fullAccess: boolean): string[] {
  const files = [...(fullAccess ? [code, extras?.main ?? "", ...Object.values(extras?.parts ?? {})] : []), extras?.hooks ?? ""];
  return [...new Set(files.filter(Boolean).flatMap((f) => extractSinks(f)))].sort();
}
