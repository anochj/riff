/**
 * Build pi-ai models from the live SIWC /v1/models listing (SPEC §4.1 step 5).
 * pi-ai's static catalog supplies compat/thinking metadata when it knows the model;
 * the listing's own values (context window, modalities) win.
 */
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import type { ListedModel } from "../auth/openai.ts";

type ResponsesModel = Model<"openai-responses">;

const FALLBACK_THINKING: ResponsesModel["thinkingLevelMap"] = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/** `supported_reasoning_levels` shape varies; accept strings or { effort } objects. */
function reasoningLevels(entry: ListedModel): string[] | undefined {
  const raw = entry.supported_reasoning_levels;
  if (!Array.isArray(raw)) return undefined;
  const levels = raw
    .map((l) => (typeof l === "string" ? l : typeof l === "object" && l && "effort" in l ? String((l as { effort: unknown }).effort) : undefined))
    .filter((l): l is string => Boolean(l));
  return levels.length ? levels : undefined;
}

export function modelFromListing(entry: ListedModel): ResponsesModel {
  const known = (OPENAI_MODELS as Record<string, ResponsesModel | undefined>)[entry.id];
  const levels = reasoningLevels(entry);
  const thinkingLevelMap = levels
    ? (Object.fromEntries(
        (["off", "minimal", "low", "medium", "high", "xhigh", "max"] as ThinkingLevel[]).map((level) => [level, levels.includes(level) ? level : null]),
      ) as ResponsesModel["thinkingLevelMap"])
    : (known?.thinkingLevelMap ?? FALLBACK_THINKING);
  const modalities = Array.isArray(entry.input_modalities) ? (entry.input_modalities as string[]) : undefined;
  return {
    ...(known ?? {}),
    id: entry.id,
    name: entry.display_name ?? known?.name ?? entry.id,
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    type: "chat",
    reasoning: true,
    input: modalities ? (modalities.filter((m) => m === "text" || m === "image") as ResponsesModel["input"]) : (known?.input ?? ["text"]),
    cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: entry.context_window ?? known?.contextWindow ?? 272_000,
    maxTokens: known?.maxTokens ?? 128_000,
    thinkingLevelMap,
  };
}

/** The listing's default reasoning level, mapped onto pi's levels. */
export function defaultThinking(entry: ListedModel): ThinkingLevel {
  const level = entry.default_reasoning_level;
  return level === "low" || level === "medium" || level === "high" || level === "xhigh" || level === "minimal" ? level : "medium";
}
