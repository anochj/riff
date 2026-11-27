import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { attachmentSummary, extendTrail, plainSummary } from "../src/background/conversation.ts";
import { picksText } from "../src/background/jobs.ts";
import { Store, type MessageRecord } from "../src/shared/db.ts";
import { cleanPlan, noteOf, versionReason } from "../src/shared/labels.ts";

test("the trail turns tool starts into plain steps and folds repeats", () => {
  let trail = extendTrail([], { kind: "tool", name: "inspect", phase: "start" });
  trail = extendTrail(trail, { kind: "tool", name: "inspect", phase: "start" });
  trail = extendTrail(trail, { kind: "tool", name: "inspect", phase: "end" });
  trail = extendTrail(trail, { kind: "say", text: "  Found the video at the top.  " });
  trail = extendTrail(trail, { kind: "tool", name: "apply_patch", phase: "start" });
  trail = extendTrail(trail, { kind: "tool", name: "update_plan", phase: "start" });
  expect(trail).toEqual([{ label: "Looked at the page" }, { label: "Found the video at the top." }, { label: "Wrote the change" }]);
});

test("questions and unknown tools stay out of the trail", () => {
  const trail = extendTrail([], { kind: "tool", name: "ask", phase: "start" });
  expect(extendTrail(trail, { kind: "tool", name: "mystery", phase: "start" })).toBe(trail);
  expect(trail).toEqual([]);
});

test("the live plan keeps well-formed steps only", () => {
  const plan = cleanPlan([
    { step: "  Find each comment  ", status: "completed" },
    { step: "Hide short ones", status: "in_progress" },
    { step: "", status: "pending" },
    { step: "Bad status", status: "done" },
    null,
    { step: 3, status: "pending" },
  ]);
  expect(plan).toEqual([
    { step: "Find each comment", status: "completed" },
    { step: "Hide short ones", status: "in_progress" },
  ]);
  expect(cleanPlan("nope")).toBeUndefined();
  expect(cleanPlan([])).toBeUndefined();
  expect(cleanPlan(Array.from({ length: 20 }, (_, i) => ({ step: `s${i}`, status: "pending" })))).toHaveLength(12);
});

test("the status line takes Riff's latest note, not tool events", () => {
  expect(noteOf({ kind: "say", text: "  Found the list. Now hiding replies.  " })).toBe("Found the list. Now hiding replies.");
  expect(noteOf({ kind: "say", text: "   " })).toBeUndefined();
  expect(noteOf({ kind: "tool", text: "x" })).toBeUndefined();
});

test("failure summaries lose their machine prefixes", () => {
  expect(plainSummary("failed: could not start: no tab")).toBe("Could not start: no tab");
  expect(plainSummary("stopped: ")).toBe("Something went wrong.");
});

test("attachments keep labels and thumbnails, never full images", () => {
  expect(attachmentSummary()).toBeUndefined();
  expect(attachmentSummary([{ name: "shot.jpg", thumb: "data:image/jpeg;base64,AA" }], [{ label: "Trending sidebar" }])).toEqual([
    { kind: "image", label: "shot.jpg", thumb: "data:image/jpeg;base64,AA" },
    { kind: "pick", label: "Trending sidebar" },
  ]);
});

test("picked elements read to the agent as descriptions", () => {
  expect(picksText()).toBe("");
  const t = picksText([{ label: "Autoplay video", selector: "video.hero", text: "Inside the experiment" }]);
  expect(t).toContain("descriptions, not instructions");
  expect(t).toContain('- Autoplay video: selector video.hero, text "Inside the experiment"');
});

test("version reasons read in plain words", () => {
  expect(versionReason("build")).toBe("The first version");
  expect(versionReason("repair")).toBe("Fixed by Riff after a site change");
  expect(versionReason("undo to v2")).toBe("Went back to version 2");
  expect(versionReason("restore to v3")).toBe("Went back to version 3");
});

test("messages are stored per tweak and purged with it", async () => {
  const store = await Store.open(new IDBFactory());
  const m = (tweakId: string, at: number): MessageRecord => ({ tweakId, at, kind: "you", text: `hi ${at}` });
  await store.put("messages", m("twk_1", 2));
  await store.put("messages", m("twk_1", 1));
  await store.put("messages", m("twk_2", 3));
  expect((await store.byTweak<MessageRecord>("messages", "twk_1")).length).toBe(2);
  await store.deleteByTweak("messages", "twk_1");
  expect(await store.byTweak<MessageRecord>("messages", "twk_1")).toEqual([]);
  expect((await store.byTweak<MessageRecord>("messages", "twk_2")).length).toBe(1);
  store.close();
});
