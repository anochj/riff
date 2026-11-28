/**
 * Agent tools (SPEC §5.4). Page tools go through the service worker via RPC because
 * offscreen documents only have chrome.runtime.
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { checkTweakCode } from "../checker/index.ts";
import { checkSelector } from "../heal/selector-rules.ts";
import type { PlanItem } from "../shared/db.ts";
import { validateManifest, type Capability, type TweakManifest } from "../shared/manifest.ts";
import { call, type TweakFiles } from "../shared/rpc.ts";
import { draftCodeIssues } from "../checker/draft.ts";
import type { TweakExtras } from "../shared/rpc.ts";
import { applyPatch } from "./apply-patch.ts";
import { watchPageReads } from "./page-text.ts";
import { createV2Tools } from "./tools-v2.ts";
import { draftFiles, draftHash, type Vfs } from "./vfs.ts";
import { webSearchTool, type WebSearch } from "./web-search.ts";

/**
 * Fast feedback after an edit (SPEC §8): lint tweak.js with the checker and validate manifest.json.
 * Returned as text for the model; the hard gate is still run_tests / install.
 */
export function lintAfterEdit(vfs: Vfs, paths: string[]): string {
  const notes: string[] = [];
  const fmt = (path: string, issues: { line: number; column: number; message: string; suggestion?: string }[]) =>
    issues.length ? notes.push(`${path}:\n${issues.map((i) => `  ${i.line}:${i.column} ${i.message}${i.suggestion ? ` (${i.suggestion})` : ""}`).join("\n")}`) : 0;
  for (const path of new Set(paths)) {
    const m = /^(\/tweaks\/[^/]+)\/(.+)$/.exec(path);
    if (!m) continue;
    const [, dir, rel] = m as unknown as [string, string, string];
    if (rel === "manifest.json") {
      const text = vfs.read(path);
      if (text === undefined) continue;
      try {
        const issues = validateManifest(JSON.parse(text));
        if (issues.length) notes.push(`${path}:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")}`);
      } catch (err) {
        notes.push(`${path}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }
    const code = vfs.read(path);
    if (code === undefined || !rel.endsWith(".js")) continue;
    let capabilities: Capability[] = [];
    try {
      capabilities = (JSON.parse(vfs.read(`${dir}/manifest.json`) ?? "{}") as { capabilities?: Capability[] }).capabilities ?? [];
    } catch {}
    if (rel === "tests.js") fmt(path, checkTweakCode(code, { capabilities: [], mode: "tests" }));
    else if (rel === "hooks.js") fmt(path, checkTweakCode(code, { capabilities, mode: "hooks" }));
    else if (rel === "main.js") {
      if (!capabilities.includes("full-access")) notes.push(`${path}: main.js only runs with the "full-access" capability`);
    } else if (rel.startsWith("page/")) fmt(path, checkTweakCode(code, { capabilities, mode: "page" }));
    else if (/^(tweak|background)\.js$|^lib\/|^parts\//.test(rel)) fmt(path, checkTweakCode(code, { capabilities }));
  }
  return notes.length ? `\n\nChecks found problems to fix:\n${notes.join("\n")}` : "";
}

export type { PlanItem };

export interface ToolContext {
  jobId: string;
  vfs: Vfs;
  /** The page the job started from; the test tab opens here on the first page tool call. */
  startUrl: string;
  /** Directory of the tweak being built, e.g. /tweaks/twk_123. */
  tweakDir: string;
  onPlan(plan: PlanItem[]): void;
  /** Runs tests.js in the sandboxed harness against the job's test tab (offscreen harness-host). */
  runTests(files: TweakFiles): Promise<{ results: { name: string; ok: boolean; ms: number; error?: string }[]; loadError?: string }>;
  setPassedDraftHash(hash: string | undefined): void;
  /** Web search (absent in repairs: nobody is watching those). */
  search?: WebSearch;
  /** Ask the person a question and wait for the answer (absent in jobs nobody watches). */
  /** `origins`: Chrome site access the panel requests when the person picks "Allow". */
  ask?(question: string, options: string[], extra?: AskExtra): Promise<string>;
}

/** Parse the draft manifest from the VFS (page probes need its anchors and capabilities). */
export function draftManifest(ctx: Pick<ToolContext, "vfs" | "tweakDir">): TweakManifest {
  const text = ctx.vfs.read(`${ctx.tweakDir}/manifest.json`);
  if (!text) throw new Error(`write ${ctx.tweakDir}/manifest.json first`);
  try {
    return JSON.parse(text) as TweakManifest;
  } catch (err) {
    throw new Error(`${ctx.tweakDir}/manifest.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const MAX_OUTPUT_CHARS = 40_000; // ≈10k tokens

/** Keep head and tail of long outputs, like Codex. */
export function truncate(text: string, max = MAX_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n…${text.length - max} characters truncated…\n${text.slice(-half)}`;
}

const text = (t: string): AgentToolResult<undefined> => ({ content: [{ type: "text", text: truncate(t) }], details: undefined });

const notYet = (tool: string, milestone: string) => async (): Promise<AgentToolResult<undefined>> => {
  throw new Error(`${tool} is not implemented yet (${milestone})`);
};

type Schema = Record<string, unknown>;
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string): Schema => ({ type: "string", description });

/** What else a question can carry: Chrome sites to grant on "Allow", and a line under each option. */
export interface AskExtra {
  origins?: string[];
  details?: string[];
}

/** The ask tool's options, as strings or { label, detail }: trimmed, deduplicated, at most 5. */
export function askOptions(raw: unknown): { label: string; detail?: string }[] {
  const out: { label: string; detail?: string }[] = [];
  for (const o of Array.isArray(raw) ? raw : []) {
    const label = String(typeof o === "object" && o ? (o as { label?: unknown }).label ?? "" : o).trim().slice(0, 80);
    const detail = typeof o === "object" && o ? String((o as { detail?: unknown }).detail ?? "").trim().slice(0, 160) : "";
    if (label && !out.some((x) => x.label === label)) out.push(detail ? { label, detail } : { label });
  }
  return out.slice(0, 5);
}

export function createTools(ctx: ToolContext): AgentTool<any>[] {
  let opened: Promise<unknown> | undefined;
  /** Open the job's test tab once, at the page the job started from. */
  const page = () => (opened ??= call("page.open", { jobId: ctx.jobId }).catch((err) => {
    opened = undefined;
    throw err;
  }));
  const askTool: AgentTool<any>[] = ctx.ask
    ? [
        {
          name: "ask",
          label: "Ask the person",
          description:
            "Ask the person a question and wait for their reply. Use it whenever you want the person to choose: between readings of an ambiguous request, or between ideas or directions you came up with (\"give me ideas\" means: offer the ideas here, as options). Each option is a short label (2–5 words) with an optional one-line detail; put the one you recommend first. 2–5 options. Never list choices in a plain message instead.",
          parameters: obj(
            {
              question: str("One short, plain question, no jargon"),
              options: {
                type: "array",
                description: "2–5 answers, recommended first",
                items: obj({ label: str("The answer itself, 2–5 words"), detail: str("Optional: one short line on what it means or looks like") }, ["label"]),
              },
            },
            ["question", "options"],
          ),
          async execute(_id, { question, options }: { question: string; options: unknown[] }) {
            const list = askOptions(options);
            const details = list.map((o) => o.detail ?? "");
            const answer = await ctx.ask!(String(question).slice(0, 300), list.map((o) => o.label), details.some(Boolean) ? { details } : undefined);
            return text(answer);
          },
        },
      ]
    : [];
  /** What the page tools returned lately: web_fetch and web_search refuse to send it out. */
  const recentPageText: string[] = [];
  const v2 = createV2Tools(ctx, page, recentPageText);
  const tools: AgentTool<any>[] = [
    ...askTool,
    ...v2,
    {
      name: "read",
      label: "Read file",
      description: "Read a file from the tweak workspace or /docs.",
      parameters: obj({ path: str("Absolute VFS path, e.g. /tweaks/<id>/tweak.js or /docs/runtime.d.ts") }, ["path"]),
      async execute(_id, { path }: { path: string }) {
        const content = ctx.vfs.read(path);
        if (content === undefined) throw new Error(`no such file: ${path}. Files: ${ctx.vfs.list().join(", ")}`);
        return text(content);
      },
    },
    {
      name: "write",
      label: "Create file",
      description: "Create a NEW file. Fails if the file exists; edit existing files with apply_patch.",
      parameters: obj({ path: str("Absolute VFS path"), content: str("Full file content") }, ["path", "content"]),
      async execute(_id, { path, content }: { path: string; content: string }) {
        if (ctx.vfs.read(path) !== undefined) throw new Error(`${path} exists; use apply_patch`);
        ctx.vfs.write(path, content);
        return text(`created ${path}${lintAfterEdit(ctx.vfs, [path])}`);
      },
    },
    {
      name: "apply_patch",
      label: "Edit files",
      description: "Edit files using the *** Begin Patch / *** End Patch format (Add File, Update File, Delete File hunks).",
      parameters: obj({ input: str("The full patch text") }, ["input"]),
      async execute(_id, { input }: { input: string }) {
        const r = applyPatch(ctx.vfs, input);
        const summary = [
          ...r.added.map((p) => `A ${p}`),
          ...r.updated.map((p) => `M ${p}`),
          ...r.deleted.map((p) => `D ${p}`),
          ...r.moved.map((m) => `R ${m.from} → ${m.to}`),
        ].join("\n");
        return text(`Done.\n${summary}${lintAfterEdit(ctx.vfs, [...r.added, ...r.updated, ...r.moved.map((m) => m.to)])}`);
      },
    },
    {
      name: "update_plan",
      label: "Update plan",
      description: "Show or update the plan the person sees while you work: 3–6 plain-language outcomes. At most one item in_progress.",
      parameters: obj(
        {
          explanation: str("Optional one-line note"),
          plan: {
            type: "array",
            items: obj({ step: str("Short step"), status: { type: "string", enum: ["pending", "in_progress", "completed"] } }, ["step", "status"]),
          },
        },
        ["plan"],
      ),
      async execute(_id, { plan }: { plan: PlanItem[] }) {
        if (plan.filter((p) => p.status === "in_progress").length > 1) throw new Error("only one step may be in_progress");
        ctx.onPlan(plan);
        return text("plan updated");
      },
    },
    {
      name: "inspect",
      label: "Inspect page",
      description: "Compact accessibility snapshot of the test tab: roles, names, stable attributes, and refs for query/input. Pass a ref to expand one subtree. Refs reset when the page navigates.",
      parameters: obj({ ref: str("Optional ref to scope the snapshot to") }),
      async execute(_id, { ref }: { ref?: string }) {
        await page();
        return text((await call("page.inspect", { jobId: ctx.jobId, ref })).text || "(empty page)");
      },
    },
    {
      name: "query",
      label: "Test selectors",
      description: "Test selectors with Riff's selector engine (CSS, role=<role>[name=/re/i], text=<exact text>). Returns match counts, refs, and whether each selector follows the selector rules.",
      parameters: obj({ selectors: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 } }, ["selectors"]),
      async execute(_id, { selectors }: { selectors: string[] }) {
        await page();
        const { results } = await call("page.query", { jobId: ctx.jobId, selectors });
        const lines = results.map((r) => {
          const v = checkSelector(r.selector);
          const rule = v.ok ? `ok (${v.tier})` : `RULES: ${v.problems.join("; ")}`;
          return `${r.selector}\n  matches: ${r.count}${r.refs.length ? ` → ${r.refs.join(", ")}${r.count > r.refs.length ? " …" : ""}` : ""}\n  ${rule}`;
        });
        return text(lines.join("\n"));
      },
    },
    {
      name: "eval_in_page",
      label: "Probe page",
      description: "Run a read-only probe in the test tab, in a locked user-script world with the draft manifest's anchors. The read SDK is available: find, findAll, $, $$, page (reads), url, parse, libs, loadPackage, wait, log and handle reads (text, attrs, rect, children, closest…); writes and input refuse. Return a JSON-serializable value.",
      parameters: obj({ code: str("Probe body, e.g. const h = find('player'); return h && h.text();") }, ["code"]),
      async execute(_id, { code }: { code: string }) {
        await page();
        const { result } = await call("page.probe", { jobId: ctx.jobId, manifest: draftManifest(ctx), code });
        return text(JSON.stringify(result, null, 2) ?? "undefined");
      },
    },
    {
      name: "input",
      label: "Interact",
      description: "Trusted click, type, key press or hover in the test tab. click/type/hover need a ref from inspect or query; press takes a key name in text (Enter, Escape, Space, ArrowRight, …). Destructive targets and clicks that open new windows are refused.",
      parameters: obj(
        {
          action: { type: "string", enum: ["click", "type", "press", "hover"] },
          ref: str("Target ref from inspect/query"),
          text: str("Text to type, or the key to press"),
        },
        ["action"],
      ),
      executionMode: "sequential",
      async execute(_id, args: { action: "click" | "type" | "press" | "hover"; ref?: string; text?: string }) {
        await page();
        await call("page.input", { jobId: ctx.jobId, ...args });
        return text(`${args.action} done`);
      },
    },
    {
      name: "screenshot",
      label: "Screenshot",
      description:
        "Screenshot of the test tab. With a ref (from inspect or query) or a region, a close-up enlarged up to 4×: use it to check small text, icons, spacing and colours you added. Region coordinates are viewport CSS px, which the full screenshot's note gives.",
      parameters: obj({
        ref: str("Optional: element to zoom in on"),
        region: {
          ...obj({ x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } }, ["x", "y", "width", "height"]),
          description: "Optional: rectangle to zoom in on, in viewport CSS px",
        },
      }),
      async execute(_id, { ref, region }: { ref?: string; region?: { x: number; y: number; width: number; height: number } }) {
        await page();
        const { data, note } = await call("page.screenshot", { jobId: ctx.jobId, ...(ref ? { ref } : {}), ...(region && !ref ? { region } : {}) });
        return { content: [{ type: "text", text: note }, { type: "image", data, mimeType: "image/png" }], details: undefined };
      },
    },
    {
      name: "console",
      label: "Console",
      description: "Recent console messages and uncaught errors from the test tab, including errors thrown by the draft.",
      parameters: obj({ clear: { type: "boolean", description: "Clear after reading" } }),
      async execute(_id, { clear }: { clear?: boolean }) {
        await page();
        const { lines } = await call("page.console", { jobId: ctx.jobId, clear });
        return text(lines.length ? lines.join("\n") : "(no console output)");
      },
    },
    {
      name: "reload",
      label: "Reload",
      description: "Reload the test tab, or navigate it to a URL on this tweak's sites.",
      parameters: obj({ url: str("Optional URL (same sites only)") }),
      executionMode: "sequential",
      async execute(_id, { url }: { url?: string }) {
        await page();
        await call("page.navigate", { jobId: ctx.jobId, url });
        return text(url ? `navigated to ${url}` : "reloaded");
      },
    },
    {
      name: "run_tests",
      label: "Run tests",
      description: "Inject the current draft into the test tab and run tests.js. Returns results and the draft hash.",
      parameters: obj({}),
      executionMode: "sequential",
      async execute() {
        await page();
        const raw = draftFiles(ctx);
        let manifest: TweakManifest;
        try {
          manifest = JSON.parse(raw.manifest) as TweakManifest;
        } catch {
          throw new Error(`${ctx.tweakDir}/manifest.json is missing or not valid JSON`);
        }
        const extras = raw.extras ? (JSON.parse(raw.extras) as TweakExtras) : undefined;
        const problems = [
          ...validateManifest(manifest).map((i) => `manifest.json ${i.path}: ${i.message}`),
          ...(raw.bundleErrors ?? []),
          ...draftCodeIssues(manifest, raw.code, extras),
          ...(raw.tests.trim() ? checkTweakCode(raw.tests, { capabilities: [], mode: "tests" }).map((i) => `tests.js ${i.line}:${i.column} ${i.message}`) : ["tests.js is empty: write at least one test"]),
        ];
        // Any edit invalidates an earlier pass.
        ctx.setPassedDraftHash(undefined);
        if (problems.length) return text(`Not run: fix these first.\n${problems.join("\n")}`);
        const hash = await draftHash(raw);
        const run = await ctx.runTests({ manifest, code: raw.code, tests: raw.tests, ...(extras ? { extras } : {}) });
        const passed = !run.loadError && run.results.length > 0 && run.results.every((r) => r.ok);
        if (passed) ctx.setPassedDraftHash(hash);
        const lines = run.results.map((r) => `${r.ok ? "✓" : "✗"} ${r.name} (${r.ms} ms)${r.error ? `\n    ${r.error.replace(/\n/g, "\n    ")}` : ""}`);
        const head = run.loadError ? `✗ ${run.loadError}` : `${run.results.filter((r) => r.ok).length}/${run.results.length} passed`;
        return text(`${head}\n${lines.join("\n")}${passed ? `\n\nAll tests passed for draft ${hash.slice(0, 12)}. You can install it now; any edit means running the tests again.` : ""}`);
      },
    },
    {
      name: "install",
      label: "Install",
      description: "Turn the tested draft into a live tweak. Refused unless the current draft passed run_tests.",
      parameters: obj({ reason: { type: "string", enum: ["build", "refine", "repair"], description: "Why this version exists" } }),
      executionMode: "sequential",
      async execute(_id, { reason }: { reason?: string }) {
        // The gate already refused this call unless the current draft hash passed run_tests.
        const { bundleErrors: _ignored, ...raw } = draftFiles(ctx);
        const hash = await draftHash(raw);
        const r = await call("tweaks.install", { jobId: ctx.jobId, raw, draftHash: hash, reason: reason ?? "build" });
        return text(
          `Installed v${r.version}. It now runs automatically on matching pages.` +
            (r.notFound.length ? `\nNo golden fingerprint yet for: ${r.notFound.join(", ")} (they weren't on the page); they'll be captured on first confident match.` : ""),
        );
      },
    },
  ];
  return [...watchPageReads(tools, recentPageText), ...(ctx.search ? [webSearchTool(ctx.search, () => recentPageText)] : [])];
}
