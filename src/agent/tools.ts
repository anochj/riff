/**
 * Agent tools (SPEC §5.4). Page tools go through the service worker via RPC because
 * offscreen documents only have chrome.runtime.
 */
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { call } from "../shared/rpc.ts";
import type { Vfs } from "./vfs.ts";

export interface PlanItem {
  step: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ToolContext {
  jobId: string;
  vfs: Vfs;
  onPlan(plan: PlanItem[]): void;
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

export function createTools(ctx: ToolContext): AgentTool<any>[] {
  return [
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
        return text(`created ${path}`);
      },
    },
    {
      name: "apply_patch",
      label: "Edit files",
      description: "Edit files using the *** Begin Patch / *** End Patch format (Add File, Update File, Delete File hunks).",
      parameters: obj({ input: str("The full patch text") }, ["input"]),
      execute: notYet("apply_patch", "M1: port OpenAI's apply_patch parser"),
    },
    {
      name: "update_plan",
      label: "Update plan",
      description: "Show or update the live checklist. At most one item in_progress.",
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
      description: "Compact accessibility snapshot of the test tab (refs, roles, names, stable attributes). Optionally scoped to a ref.",
      parameters: obj({ ref: str("Optional ref to scope the snapshot to") }),
      execute: notYet("inspect", "M1: CDP Accessibility.getFullAXTree compactor"),
    },
    {
      name: "query",
      label: "Test selectors",
      description: "Test selectors on the test tab. Returns match counts, refs, and selector-rule verdicts.",
      parameters: obj({ selectors: { type: "array", items: { type: "string" } } }, ["selectors"]),
      execute: notYet("query", "M1"),
    },
    {
      name: "eval_in_page",
      label: "Probe page",
      description: "Run a read-only probe in the test tab using runtime read functions (find, findAll, log, url).",
      parameters: obj({ code: str("Probe body") }, ["code"]),
      execute: notYet("eval_in_page", "M1"),
    },
    {
      name: "input",
      label: "Interact",
      description: "Trusted click, type, key press or hover in the test tab.",
      parameters: obj(
        {
          action: { type: "string", enum: ["click", "type", "press", "hover"] },
          ref: str("Target ref from inspect/query"),
          text: str("Text to type or key to press"),
        },
        ["action"],
      ),
      executionMode: "sequential",
      execute: notYet("input", "M1: CDP Input.dispatch*"),
    },
    {
      name: "screenshot",
      label: "Screenshot",
      description: "Screenshot of the test tab.",
      parameters: obj({}),
      async execute() {
        const result = (await call("cdp.send", { jobId: ctx.jobId, method: "Page.captureScreenshot", commandParams: { format: "png" } })) as { data: string };
        return { content: [{ type: "image", data: result.data, mimeType: "image/png" }], details: undefined };
      },
    },
    {
      name: "console",
      label: "Console",
      description: "Recent console messages and errors from the test tab, including errors thrown by the draft.",
      parameters: obj({}),
      execute: notYet("console", "M1"),
    },
    {
      name: "reload",
      label: "Reload",
      description: "Reload the test tab, or navigate it to a URL on this tweak's sites.",
      parameters: obj({ url: str("Optional URL (same sites only)") }),
      executionMode: "sequential",
      async execute(_id, { url }: { url?: string }) {
        if (url) await call("cdp.send", { jobId: ctx.jobId, method: "Page.navigate", commandParams: { url } });
        else await call("cdp.send", { jobId: ctx.jobId, method: "Page.reload", commandParams: {} });
        return text(url ? `navigated to ${url}` : "reloaded");
      },
    },
    {
      name: "run_tests",
      label: "Run tests",
      description: "Inject the current draft into the test tab and run tests.js. Returns results and the draft hash.",
      parameters: obj({}),
      executionMode: "sequential",
      execute: notYet("run_tests", "M1: harness"),
    },
    {
      name: "install",
      label: "Install",
      description: "Turn the tested draft into a live tweak. Refused unless the current draft passed run_tests.",
      parameters: obj({}),
      executionMode: "sequential",
      execute: notYet("install", "M1: wire tweaks.install RPC with draft files + hash"),
    },
  ];
}
