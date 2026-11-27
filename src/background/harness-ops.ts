/**
 * Service-worker side of the test harness (SPEC §9.1). The sandboxed harness iframe turns
 * tests.js calls into ops; the agent host forwards them here for the job's test tab.
 */
import { DESTRUCTIVE_RE } from "../shared/destructive.ts";
import type { Postcondition, TweakManifest } from "../shared/manifest.ts";
import type { TweakFiles } from "../shared/rpc.ts";
import { jobRecord } from "./jobs.ts";
import { loadWithDraft, pageFor, testTabMayLoad } from "./pages.ts";
import { fingerprintsFor } from "./tweaks.ts";
import type { ElementState, TestTab } from "./test-tab.ts";
import { resetSpies, setMocks, spiesFor, type Mocks } from "./tweak-ops.ts";

export type HarnessTarget = { kind: "anchor"; id: string } | { kind: "ref"; ref: string } | { kind: "tweak" };

export type HarnessOp =
  | { op: "reset" }
  | { op: "goto"; url: string }
  | { op: "reload" }
  | { op: "click" | "hover"; target: HarnessTarget }
  | { op: "type"; target: HarnessTarget; text: string }
  | { op: "press"; key: string; hold?: number }
  | { op: "state"; target: HarnessTarget; style?: string[] }
  | { op: "errors" }
  | { op: "postcondition"; actionId: string }
  | { op: "mocks"; mocks: Partial<Mocks> }
  | { op: "calls" };

export type TargetState = ({ exists: true; matchedBy?: string } & ElementState) | { exists: false };

const KEYS: Record<string, [string, string, number]> = {
  Enter: ["Enter", "Enter", 13], Escape: ["Escape", "Escape", 27], Tab: ["Tab", "Tab", 9], Space: [" ", "Space", 32], " ": [" ", "Space", 32],
  ArrowLeft: ["ArrowLeft", "ArrowLeft", 37], ArrowUp: ["ArrowUp", "ArrowUp", 38], ArrowRight: ["ArrowRight", "ArrowRight", 39], ArrowDown: ["ArrowDown", "ArrowDown", 40],
  Backspace: ["Backspace", "Backspace", 8],
};

export function keyFor(name: string): [key: string, code: string, keyCode: number] {
  if (KEYS[name]) return KEYS[name]!;
  if (/^[a-z0-9]$/i.test(name)) return [name, /\d/.test(name) ? `Digit${name}` : `Key${name.toUpperCase()}`, name.toUpperCase().charCodeAt(0)];
  throw new Error(`unknown key ${JSON.stringify(name)}; use a single character or one of ${Object.keys(KEYS).join(", ")}`);
}

/** Pure postcondition check against an element state (mirrors the runtime's checkPostcondition). */
export function postconditionHolds(p: Postcondition, state: TargetState): boolean {
  switch (p.kind) {
    case "exists": return state.exists;
    case "absent": return !state.exists;
    case "visible": return state.exists && state.visible;
    case "hidden": return !state.exists || !state.visible;
    case "attr": {
      if (!state.exists) return false;
      const v = state.attrs[p.attr];
      return v !== undefined && (p.equals === undefined || v === p.equals) && (p.matches === undefined || new RegExp(p.matches).test(v));
    }
    case "text":
      return state.exists && (p.equals === undefined || state.text === p.equals) && (p.matches === undefined || new RegExp(p.matches).test(state.text));
    case "media":
      return state.exists && state.media !== null && state.media[p.prop] === p.equals;
  }
}

async function resolve(tab: TestTab, manifest: TweakManifest, target: HarnessTarget): Promise<{ id: number; matchedBy?: string } | undefined> {
  if (target.kind === "ref") return { id: tab.backendIdForRef(target.ref) };
  if (target.kind === "tweak") throw new Error("this matcher needs an anchor or ref, not the tweak");
  const spec = manifest.anchors.find((a) => a.id === target.id);
  if (!spec) throw new Error(`unknown anchor "${target.id}"; manifest anchors: ${manifest.anchors.map((a) => a.id).join(", ") || "none"}`);
  // Same resolution as the runtime: refine/repair tests see the element the tweak will use.
  const stored = spec.multiple ? undefined : (await fingerprintsFor(manifest.id))[spec.id];
  const hit = await tab.resolveAnchor(spec.selectors, stored, spec.identity);
  return hit && { id: hit.backendNodeId, matchedBy: hit.matchedBy };
}

async function stateOf(tab: TestTab, manifest: TweakManifest, target: HarnessTarget, style: string[] = []): Promise<TargetState> {
  const node = await resolve(tab, manifest, target);
  if (!node) return { exists: false };
  try {
    return { exists: true, matchedBy: node.matchedBy, ...(await tab.elementState(node.id, style)) };
  } catch {
    return { exists: false };
  }
}

/** Harness clicks get the same destructive-target refusal as the agent's input tool. */
async function guardedTarget(tab: TestTab, manifest: TweakManifest, target: HarnessTarget, verb: string) {
  const node = await resolve(tab, manifest, target);
  if (!node) throw new Error(`${verb}: ${label(target)} not found`);
  const s = await tab.elementState(node.id).catch(() => undefined);
  const name = `${s?.attrs["aria-label"] ?? ""} ${s?.text.slice(0, 200) ?? ""} ${s?.attrs.value ?? ""}`;
  const hit = DESTRUCTIVE_RE.exec(name);
  if (hit && verb === "click") throw new Error(`click refused: "${hit[0]}" looks destructive or transactional`);
  return node.id;
}

const label = (t: HarnessTarget) => (t.kind === "anchor" ? `anchor "${t.id}"` : t.kind === "ref" ? `ref ${t.ref}` : "tweak");

export async function runHarnessOp(jobId: string, files: TweakFiles, op: HarnessOp): Promise<unknown> {
  const tab = pageFor(jobId);
  // The site policy comes from the job record, never from the caller.
  const job = await jobRecord(jobId);
  if (!job || job.status !== "running") throw new Error("no running job with that id");
  const startUrl = job.startUrl;
  const { manifest } = files;
  switch (op.op) {
    case "mocks":
      setMocks(jobId, op.mocks ?? {});
      return null;
    case "calls":
      return spiesFor(jobId);
    case "reset": {
      resetSpies(jobId);
      // Fresh page + fresh draft for every test, registered at document_start like an installed tweak.
      const current = (await chrome.tabs.get(tab.tabId)).url;
      await loadWithDraft(jobId, tab, files, current && testTabMayLoad(jobId, startUrl, current) ? current : startUrl, startUrl);
      return null;
    }
    case "goto": {
      let allowed = false;
      try {
        allowed = testTabMayLoad(jobId, startUrl, op.url);
      } catch {}
      if (!allowed) throw new Error(`page.goto refused: ${op.url} is outside this tweak's sites`);
      await loadWithDraft(jobId, tab, files, op.url, startUrl);
      return null;
    }
    case "reload": {
      await loadWithDraft(jobId, tab, files, (await chrome.tabs.get(tab.tabId)).url ?? startUrl, startUrl);
      return null;
    }
    case "click":
      await tab.clickNode(await guardedTarget(tab, manifest, op.target, "click"), label(op.target));
      return null;
    case "hover":
      await tab.hoverNode(await guardedTarget(tab, manifest, op.target, "hover"), label(op.target));
      return null;
    case "type":
      await tab.focusNode(await guardedTarget(tab, manifest, op.target, "type"));
      await tab.type(op.text);
      return null;
    case "press": {
      const [key, code, keyCode] = keyFor(op.key);
      await tab.press(key, code, keyCode, Math.min(op.hold ?? 0, 10_000));
      return null;
    }
    case "state":
      return stateOf(tab, manifest, op.target, op.style);
    case "errors":
      return tab.consoleLog.filter((l) => l.startsWith("[uncaught]") || l.startsWith("[tweak error]"));
    case "postcondition": {
      const action = manifest.actions.find((a) => a.id === op.actionId);
      if (!action) throw new Error(`unknown action "${op.actionId}"`);
      return postconditionHolds(action.postcondition, await stateOf(tab, manifest, { kind: "anchor", id: action.postcondition.anchor }));
    }
  }
}

function sameOriginAs(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
