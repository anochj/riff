/**
 * A tweak's conversation: what the person asked, what Riff did, and what happened since.
 * The service worker is the only writer. Messages are plain records; the panel lays them out.
 */
import type { MessageAttachment, MessageRecord, TrailStep } from "../shared/db.ts";
import { extendTrail } from "../shared/labels.ts";

export { extendTrail };
import { db } from "./tweaks.ts";

export async function addMessage(m: Omit<MessageRecord, "id" | "at"> & { at?: number }): Promise<void> {
  await (await db()).put<MessageRecord>("messages", { ...m, at: m.at ?? Date.now() });
}

/** The tweak's messages, oldest first. */
export async function threadFor(tweakId: string): Promise<MessageRecord[]> {
  const all = await (await db()).byTweak<MessageRecord>("messages", tweakId);
  return all.sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0));
}

/** The last message, so repeated background events don't stack up ("Being fixed" on every retry). */
export async function lastMessage(tweakId: string): Promise<MessageRecord | undefined> {
  return (await threadFor(tweakId)).at(-1);
}

/** Labels only, for the stored conversation: thumbnails stay, full-size images don't. */
export function attachmentSummary(images: { name: string; thumb?: string }[] = [], picks: { label: string }[] = []): MessageAttachment[] | undefined {
  const atts: MessageAttachment[] = [
    ...images.map((i) => ({ kind: "image" as const, label: i.name, thumb: i.thumb })),
    ...picks.map((p) => ({ kind: "pick" as const, label: p.label })),
  ];
  return atts.length ? atts : undefined;
}

/** Riff's failure summaries carry machine prefixes ("failed: …", "stopped: …"); people don't need them. */
export function plainSummary(summary: string): string {
  const s = summary.replace(/^(failed|stopped|interrupted):\s*/i, "").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Something went wrong.";
}
