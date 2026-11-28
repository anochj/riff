/**
 * Which model Riff builds with. "auto" (the default) is the newest Sol model on the person's plan,
 * the workhorse with reasonable limits; anything else is a model id they picked. Picks are matched
 * against the live listing, never hard-coded, so a new Sol release becomes Auto on its own.
 */
import { NON_CHAT, pickChatModel, type ListedModel } from "../auth/openai.ts";

/** chrome.storage.local key holding "auto" or a model id. */
export const MODEL_KEY = "riff.model";
export const AUTO = "auto";

const SOL = /^gpt-(\d+(?:\.\d+)*)-sol$/i;

function isChat(m: ListedModel): boolean {
  return /^(gpt-|o\d|chat-)/i.test(m.id) && !NON_CHAT.test(m.id);
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Auto: the newest plain `gpt-N-sol`, else the top chat model by listing priority. */
export function pickAutoModel(models: ListedModel[]): ListedModel | undefined {
  const sols = models.map((m) => ({ m, v: SOL.exec(m.id)?.[1] })).filter((x): x is { m: ListedModel; v: string } => Boolean(x.v));
  sols.sort((a, b) => compareVersions(b.v, a.v));
  return sols[0]?.m ?? pickChatModel(models);
}

/** The few models offered by name, in listing (priority) order. */
export function topModels(models: ListedModel[], count = 3): ListedModel[] {
  return models.filter(isChat).slice(0, count);
}

/** The model a choice runs on. A pick that's no longer on the plan falls back to Auto. */
export function resolveChoice(models: ListedModel[], choice: string | undefined): ListedModel | undefined {
  if (choice && choice !== AUTO) {
    const picked = models.find((m) => m.id === choice);
    if (picked) return picked;
  }
  return pickAutoModel(models);
}

/** Whether a stored choice still names something on the plan (Auto always does). */
export function choiceAvailable(models: ListedModel[], choice: string | undefined): boolean {
  return !choice || choice === AUTO || models.some((m) => m.id === choice);
}

/** "GPT-6.2 Sol" from the listing's display name, or from the id ("gpt-6.2-sol"). */
export function modelLabel(m: ListedModel): string {
  if (m.display_name?.trim()) return m.display_name.trim();
  const parts = m.id.split("-");
  const head = parts.shift() ?? m.id;
  const lead = /^gpt$/i.test(head) && parts.length ? `GPT-${parts.shift()}` : head;
  return [lead, ...parts.map((p) => (/^\d/.test(p) ? p : p[0]!.toUpperCase() + p.slice(1)))].join(" ");
}

/** A plain one-line note, only where we're sure of it. */
export function modelNote(m: ListedModel): string | undefined {
  if (/-pro\b/i.test(m.id)) return "Most capable. Uses your limits faster.";
  if (/-(mini|nano)\b/i.test(m.id)) return "Quicker and lighter. Best for small changes.";
  return undefined;
}

/** Worth offering a choice only when the plan has more than one chat model. */
export function hasChoice(models: ListedModel[]): boolean {
  return topModels(models, 2).length > 1;
}

/** What the composer's pill says: "Auto", or the picked model's name. */
export function choiceLabel(models: ListedModel[], choice: string): string {
  const picked = choice === AUTO ? undefined : models.find((m) => m.id === choice);
  return picked ? modelLabel(picked) : "Auto";
}

export interface ModelOption {
  id: string;
  label: string;
  detail?: string;
  recommended?: boolean;
}

/** Auto first, then the top models, plus a pick that has slipped out of them. */
export function modelOptions(models: ListedModel[], choice: string): ModelOption[] {
  const top = topModels(models);
  const picked = choice === AUTO ? undefined : models.find((m) => m.id === choice);
  const list = picked && !top.includes(picked) ? [...top, picked] : top;
  return [
    { id: AUTO, label: "Auto", recommended: true },
    ...list.map((m) => ({ id: m.id, label: modelLabel(m), detail: modelNote(m) })),
  ];
}
