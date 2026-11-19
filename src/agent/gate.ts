/**
 * Safety gate wired into pi-agent-core's `beforeToolCall` (SPEC §5.7).
 * Pure decision logic; the agent host supplies the job state.
 */
import type { BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import { checkTweakCode } from "../checker/index.ts";
import { droppedAssertions } from "../checker/tests-lock.ts";
import { capabilityLockViolations, siteScopeIssues, type TweakManifest } from "../shared/manifest.ts";

export const DESTRUCTIVE_WORDS = [
  "buy", "pay", "checkout", "check out", "order", "purchase", "send", "post", "publish", "delete", "remove",
  "unsubscribe", "cancel subscription", "transfer", "confirm", "submit", "place order", "sign out", "log out",
];

export const DESTRUCTIVE_RE = new RegExp(`\\b(${DESTRUCTIVE_WORDS.map((w) => w.replace(/\s+/g, "\\s+")).join("|")})\\b`, "i");

export interface GateState {
  kind: "build" | "refine" | "repair";
  manifest: TweakManifest;
  /** Manifest of the installed version a refine or repair started from. */
  originalManifest?: TweakManifest;
  /** tests.js of that version, and of the current draft (repairs may not drop assertions). */
  originalTests?: string;
  currentTests?: string;
  /** The page the job started on: match patterns stay on its site. */
  startUrl: string;
  /** Hash of the draft that last passed run_tests, if any. */
  passedDraftHash?: string;
  currentDraftHash: string;
  budgetExhausted: boolean;
  /** Resolve a snapshot ref to the element's accessible name and nearby text. */
  describeRef(ref: string): { name?: string; nearbyText?: string } | undefined;
  /** True if `url` is covered by the tweak's match patterns' origins. */
  isAllowedUrl(url: string): boolean;
}

export function gate(tool: string, args: Record<string, unknown>, s: GateState): BeforeToolCallResult | undefined {
  const block = (reason: string): BeforeToolCallResult => ({ block: true, reason });
  if (s.budgetExhausted) return block("budget exhausted: stop and summarize what works and what does not");

  switch (tool) {
    case "input": {
      const ref = typeof args.ref === "string" ? args.ref : undefined;
      if (!ref) return undefined;
      const target = s.describeRef(ref);
      const label = `${target?.name ?? ""} ${target?.nearbyText ?? ""}`;
      const hit = DESTRUCTIVE_RE.exec(label);
      if (hit) return block(`input blocked: "${hit[0]}" looks destructive or transactional. Pick a non-destructive way to verify the tweak.`);
      return undefined;
    }
    case "reload": {
      const url = typeof args.url === "string" ? args.url : undefined;
      if (url && !s.isAllowedUrl(url)) return block(`navigation blocked: ${url} is outside this tweak's sites`);
      return undefined;
    }
    case "eval_in_page": {
      const issues = checkTweakCode(String(args.code ?? ""), { capabilities: s.manifest.capabilities, mode: "probe" });
      if (issues.length) return block(`probe rejected:\n${issues.map((i) => `${i.line}:${i.column} ${i.message}`).join("\n")}`);
      return undefined;
    }
    case "install": {
      if (!s.passedDraftHash || s.passedDraftHash !== s.currentDraftHash)
        return block("install refused: the current draft has not passed run_tests. Run the tests first.");
      const scope = siteScopeIssues(Array.isArray(s.manifest.matches) ? s.manifest.matches : [], s.startUrl, s.originalManifest?.matches);
      if (scope.length) return block(`install refused: ${scope.join("; ")}`);
      if (s.kind === "repair" && s.originalManifest) {
        const violations = capabilityLockViolations(s.originalManifest, s.manifest);
        if (violations.length) return block(`install refused (capability lock): ${violations.join("; ")}`);
        const dropped = s.originalTests !== undefined ? droppedAssertions(s.originalTests, s.currentTests ?? "") : [];
        if (dropped.length) return block(`install refused: a repair keeps every original assertion (only targets and expected text may change). Keep each test as a top-level test() call with no return, and each assertion as an \`await expect(...)\` statement directly in its body: ${dropped.join("; ")}`);
      }
      return undefined;
    }
  }
  return undefined;
}
