/**
 * Sign-in self-test (spikes S1/S2). Each step runs only if the previous one passed.
 * Never includes token values in its output.
 */
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { catalogCandidates, describeModel, listModels, pickChatModel, smokeResponse } from "../auth/openai.ts";
import type { SelfTestStep } from "../shared/rpc.ts";
import { accessToken, isSignedIn, lastSignIn } from "./auth.ts";

export async function selfTest(): Promise<SelfTestStep[]> {
  const steps: SelfTestStep[] = [];
  const step = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    const started = performance.now();
    try {
      const detail = await fn();
      steps.push({ name, ok: true, detail, ms: Math.round(performance.now() - started) });
      return true;
    } catch (err) {
      steps.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err), ms: Math.round(performance.now() - started) });
      return false;
    }
  };

  let token = "";
  let candidates: string[] = [];
  let source = "";

  (await step("Signed in", async () => {
    if (!(await isSignedIn())) throw new Error("not signed in");
    const last = await lastSignIn();
    return last ? `callback captured via ${last.via}` : "credential present";
  })) &&
    (await step("Refresh token (rotation)", async () => {
      token = await accessToken({ forceRefresh: true });
      return "got a new access token";
    })) &&
    (await step("Find models", async () => {
      // Informational: an empty or odd /v1/models doesn't fail the check; we fall back to pi-ai's catalog.
      const listing = await listModels(token);
      const shape = `/v1/models: ${listing.total} returned, ${listing.models.length} usable · body keys: ${listing.bodyKeys.join(", ") || "n/a"} · visibility: ${listing.visibilities.join(", ") || "n/a"}`;
      const picked = pickChatModel(listing.models);
      if (picked) {
        // Try the top few usable models, highest priority first.
        candidates = [picked.id, ...listing.models.map((m) => m.id).filter((id) => id !== picked.id)].slice(0, 3);
        source = "/v1/models";
        return `${shape}\n${listing.models.map(describeModel).join("\n")}`;
      }
      candidates = catalogCandidates(Object.values(OPENAI_MODELS)).slice(0, 4);
      source = "pi-ai catalog";
      return `${shape}\nraw: ${listing.bodySample || "(empty body)"}\nfalling back to pi-ai catalog: ${candidates.join(", ")}`;
    })) &&
    (await step("Streaming Responses call", async () => {
      if (!candidates.length) throw new Error("no candidate models");
      const rejected: string[] = [];
      for (const model of candidates) {
        try {
          const result = await smokeResponse(token, model);
          const usage = result.usage ? ` usage=${JSON.stringify(result.usage)}` : "";
          const others = rejected.length ? `\nrejected first: ${rejected.join("; ")}` : "";
          return `${model} (from ${source}) replied "${result.text.slice(0, 40)}" (${result.events} events)${usage}${others}`;
        } catch (err) {
          rejected.push(`${model}: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
          // A usage limit applies to every model; stop instead of burning attempts.
          if ((err as { usageLimit?: boolean }).usageLimit) break;
        }
      }
      throw new Error(rejected.join("\n"));
    }));

  return steps;
}
