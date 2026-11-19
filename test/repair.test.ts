import { afterAll, expect, mock, setSystemTime, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

// Fresh fake IndexedDB and the Chrome APIs the repair loop touches, before any module opens its store.
(globalThis as any).indexedDB = new IDBFactory();
const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
const area = (bag: Record<string, unknown>) => ({
  get: async (k: string) => ({ [k]: bag[k] }),
  set: async (o: Record<string, unknown>) => void Object.assign(bag, o),
  remove: async (k: string) => void delete bag[k],
});
const notifications = new Map<string, any>();
const sent: any[] = [];
const badge = { text: "" };
(globalThis as any).chrome = {
  storage: { local: area(local), session: area(session) },
  userScripts: { configureWorld: mock(async () => {}), getScripts: async () => [], register: mock(async () => {}), update: mock(async () => {}), unregister: mock(async () => {}) },
  runtime: { id: "riff", getURL: (p: string) => `chrome-extension://riff/${p}`, sendMessage: async (m: any) => void sent.push(m) },
  alarms: { create: mock(async () => {}) },
  notifications: { create: async (id: string, o: any) => void notifications.set(id, o), clear: async (id: string) => notifications.delete(id) },
  action: { setBadgeText: async ({ text }: { text: string }) => void (badge.text = text), setBadgeBackgroundColor: async () => {} },
  tabs: { query: async () => [] },
};

const { evaluate, kick, retryNow, setEnvironment } = await import("../src/background/repair.ts");
const { finish, setJobFinishedHook, setAgentHostStarter } = await import("../src/background/jobs.ts");
const { onJobFinished } = await import("../src/background/repair.ts");
const { db } = await import("../src/background/tweaks.ts");
const { BACKOFF_MS } = await import("../src/background/repair-policy.ts");
import type { HealthRecord, RepairRecord, TweakRecord, VersionRecord } from "../src/shared/db.ts";
import type { JobRecord } from "../src/background/jobs.ts";

setAgentHostStarter(async () => {});
setJobFinishedHook(onJobFinished);
let idle: "active" | "idle" | "locked" = "idle";
let activeUrl: string | undefined;
const alarms: number[] = [];
setEnvironment({ idle: async () => idle, activeUrl: async () => activeUrl, signedIn: async () => true, hasAccess: async () => true, setAlarm: async (w) => void alarms.push(w) });

const T0 = Date.UTC(2026, 10, 18, 12);
setSystemTime(new Date(T0));
afterAll(() => setSystemTime());

const ID = "twk_rep";
const manifest = {
  id: ID, name: "Show full story", intent: "always expand the story", version: 1, runtimeVersion: "1.0.0", matches: ["*://news.test/*"], runAt: "document_idle", allFrames: false,
  world: "USER_SCRIPT", capabilities: ["dom.read", "input"], actions: [], policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 },
  anchors: [{ id: "more", description: "Show more", selectors: ["#more", "text=Show more"], required: true }],
} as any;

const miss = (load: string, at: number): HealthRecord => ({ tweakId: ID, version: 1, kind: "anchor", subject: "more", verdict: "missing", final: true, pageLoadId: load, page: "https://news.test/story", at });
const record = async () => (await db()).get<RepairRecord>("repairs", ID);
const jobs = async () => (await (await db()).all<JobRecord>("jobs")).filter((j) => j.kind === "repair").sort((a, b) => a.createdAt - b.createdAt);
/** The job the repair record points at, once the queue has started it. */
async function startedJob(tweakId = ID): Promise<JobRecord> {
  for (let i = 0; i < 200; i++) {
    const rec = await (await db()).get<RepairRecord>("repairs", tweakId);
    const job = rec?.jobId ? await (await db()).get<JobRecord>("jobs", rec.jobId) : undefined;
    if (job?.status === "running") return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the repair job never started");
}

test("a broken tweak is repaired in the background, backs off, gives up, and can be retried", async () => {
  const s = await db();
  await s.saveVersion({ id: ID, version: 1, manifest, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: T0 } as VersionRecord);
  await s.put("health", miss("load-1", T0 - 2000));
  await s.put("health", miss("load-2", T0 - 1000));

  // While the person is active elsewhere, the repair waits.
  idle = "active";
  activeUrl = "https://other.test/";
  await evaluate(ID);
  await kick();
  expect(await record()).toMatchObject({ state: "waiting", url: "https://news.test/story", detail: 'couldn\'t find "more"' });
  expect(await jobs()).toHaveLength(0);
  expect(alarms.at(-1)).toBeGreaterThan(T0);

  // On the site, it starts.
  activeUrl = "https://news.test/other";
  await kick();
  let job: JobRecord | undefined = await startedJob();
  let rec = await record();
  expect(rec?.state).toBe("queued");
  expect(await jobs()).toHaveLength(1);
  expect(job).toMatchObject({ kind: "repair", tweakId: ID, startUrl: "https://news.test/story" });
  const start = sent.find((m) => m.type === "riff.startJob" && m.job.id === job!.id);
  expect(start.job.prompt).toContain("always expand the story");
  expect(start.job.prompt).toContain('couldn\'t find "more"');

  // Two failures back off 1 h and 4 h; a third uses up the day's budget.
  for (let i = 0; i < 3; i++) {
    const current = await startedJob();
    await finish(current.id, false, "the fix didn't pass its tests");
    rec = await record();
    if (i < 2) {
      expect(rec).toMatchObject({ state: "waiting", failures: i + 1 });
      expect(rec!.notBefore - Date.now()).toBe(BACKOFF_MS[i]!);
      setSystemTime(new Date(rec!.notBefore + 1000));
      idle = "idle";
      await kick();
      expect((await record())?.state).toBe("queued");
    }
  }
  rec = await record();
  expect(rec).toMatchObject({ state: "failed", turnedOff: true });
  expect((await s.get<TweakRecord>("tweaks", ID))?.enabled).toBe(false);
  expect(notifications.get(`riff-repair:${ID}`)?.message).toContain("couldn't be fixed automatically");
  expect(badge.text).toBe("!");

  // Try again runs now, even while the person is active, and a success clears everything.
  idle = "active";
  activeUrl = undefined;
  await retryNow(ID);
  expect((await record())?.state).toBe("queued");
  expect(notifications.has(`riff-repair:${ID}`)).toBe(false);
  job = await startedJob();
  await finish(job.id, true, "fixed");
  expect(await record()).toMatchObject({ state: "idle", failures: 0 });
  expect(badge.text).toBe("");
});

test("a usage limit pauses the queue and doesn't use up the budget", async () => {
  const s = await db();
  const id = "twk_lim";
  await s.saveVersion({ id, version: 1, manifest: { ...manifest, id }, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: Date.now() } as VersionRecord);
  await s.put("health", { ...miss("l1", Date.now() - 2000), tweakId: id });
  await s.put("health", { ...miss("l2", Date.now() - 1000), tweakId: id });
  idle = "idle";
  await evaluate(id);
  await kick();
  const job = await startedJob(id);
  await finish(job.id, false, "429", "usage-limit");
  const rec = await s.get<RepairRecord>("repairs", id);
  expect(rec).toMatchObject({ state: "waiting", attempts: [] });
  expect(rec!.notBefore).toBeGreaterThan(Date.now() + 10 * 60 * 1000);
  // Nothing starts while paused.
  await kick();
  expect((await s.get<RepairRecord>("repairs", id))?.state).toBe("waiting");
});

/** A fresh tweak with two final misses on its current version. */
async function brokenTweak(id: string): Promise<void> {
  const s = await db();
  await s.saveVersion({ id, version: 1, manifest: { ...manifest, id }, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: Date.now() } as VersionRecord);
  await s.put("health", { ...miss("l1", Date.now() - 2000), tweakId: id, pageLoadId: `${id}-1` });
  await s.put("health", { ...miss("l2", Date.now() - 1000), tweakId: id, pageLoadId: `${id}-2` });
}

test("turning a tweak off cancels its repair, so the repair can't turn it back on", async () => {
  local["riff.usagePause"] = undefined; // the previous test paused the queue
  const { onToggledByPerson } = await import("../src/background/repair.ts");
  const { setEnabled } = await import("../src/background/tweaks.ts");
  const id = "twk_off";
  await brokenTweak(id);
  idle = "idle";
  await evaluate(id);
  await kick();
  const job = await startedJob(id);
  await setEnabled(id, false);
  await onToggledByPerson(id, false);
  expect((await (await db()).get<JobRecord>("jobs", job.id))?.status).toBe("cancelled");
  expect((await (await db()).get<RepairRecord>("repairs", id))?.state).toBe("idle");
  expect(sent.some((m) => m.type === "riff.abortJob" && m.jobId === job.id)).toBe(true);
  // install requires a running job, so a late install from the aborted agent is refused.
  const { installDraft } = await import("../src/background/tweaks.ts");
  await expect(installDraft(job.id, { manifest: "{}", code: "", tests: "" }, "x", "repair")).rejects.toThrow();
});

test("a repair waits for an empty queue, and starts when the person's job finishes", async () => {
  const { enqueue } = await import("../src/background/jobs.ts");
  const id = "twk_wait";
  await brokenTweak(id);
  await s_saveUserTweak();
  const userJob = await enqueue("refine", "make it bigger", "https://news.test/", "twk_user");
  for (let i = 0; i < 200 && (await (await db()).get<JobRecord>("jobs", userJob.id))?.status !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
  idle = "idle";
  await evaluate(id);
  await kick();
  expect((await (await db()).get<RepairRecord>("repairs", id))?.state).toBe("waiting");
  await finish(userJob.id, true, "done");
  const job = await startedJob(id);
  expect(job.kind).toBe("repair");
  await finish(job.id, true, "fixed");
});

async function s_saveUserTweak(): Promise<void> {
  await (await db()).saveVersion({ id: "twk_user", version: 1, manifest: { ...manifest, id: "twk_user" }, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: Date.now() } as VersionRecord);
}

test("a job that ended while the worker was gone is settled, and the retry gets an alarm", async () => {
  const s = await db();
  const id = "twk_gone";
  await brokenTweak(id);
  const jobId = "job-gone";
  await s.put<JobRecord>("jobs", { id: jobId, kind: "repair", status: "failed", request: "", startUrl: "https://news.test/story", tweakId: id, createdAt: Date.now(), updatedAt: Date.now() });
  await s.put<RepairRecord>("repairs", { tweakId: id, state: "running", version: 1, url: "https://news.test/story", detail: "x", attempts: [Date.now()], failures: 0, notBefore: 0, jobId, updatedAt: Date.now() });
  // Only this repair, so the alarm can't come from an earlier test's tweak.
  for (const r of await s.all<RepairRecord>("repairs")) if (r.tweakId !== id) await s.delete("repairs", r.tweakId);
  alarms.length = 0;
  await kick();
  const rec = await s.get<RepairRecord>("repairs", id);
  expect(rec).toMatchObject({ state: "waiting", failures: 1 });
  expect(alarms).toEqual([rec!.notBefore]);
});

test("a usage limit after a successful install still pauses the queue", async () => {
  const { pausedUntil, enqueue } = await import("../src/background/jobs.ts");
  local["riff.usagePause"] = undefined;
  const job = await enqueue("refine", "tweak it", "https://news.test/", "twk_user");
  for (let i = 0; i < 200 && (await (await db()).get<JobRecord>("jobs", job.id))?.status !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
  await finish(job.id, true, "installed", "usage-limit");
  expect(await pausedUntil()).toBeGreaterThan(Date.now());
  expect((await (await db()).get<JobRecord>("jobs", job.id))?.status).toBe("done");
});

// Codex review, second pass.
test("a waiting repair for a version that was since replaced is dropped", async () => {
  const s = await db();
  const id = "twk_old";
  await brokenTweak(id);
  idle = "active";
  activeUrl = undefined;
  await evaluate(id);
  expect((await s.get<RepairRecord>("repairs", id))?.state).toBe("waiting");
  // A refine installs v2 before the repair could run.
  await s.saveVersion({ id, version: 2, manifest: { ...manifest, id, version: 2 }, code: "log(2);", tests: "", reason: "refine", draftHash: "h2", createdAt: Date.now() } as VersionRecord);
  idle = "idle";
  await kick();
  expect((await s.get<RepairRecord>("repairs", id))?.state).toBe("idle");
  expect((await (await db()).all<JobRecord>("jobs")).some((j) => j.tweakId === id)).toBe(false);
});

test("an install waiting on the tweak lock is refused if its repair was cancelled meanwhile", async () => {
  const { withTweakLock, installDraft } = await import("../src/background/tweaks.ts");
  const { cancel } = await import("../src/background/jobs.ts");
  const { draftHash } = await import("../src/agent/vfs.ts");
  const s = await db();
  const id = "twk_race";
  await s.saveVersion({ id, version: 1, manifest: { ...manifest, id }, code: "log(1);", tests: "", reason: "build", draftHash: "h", createdAt: Date.now() } as VersionRecord);
  const jobId = "job-race";
  await s.put<JobRecord>("jobs", { id: jobId, kind: "repair", status: "running", request: "x", startUrl: "https://news.test/story", tweakId: id, createdAt: Date.now(), updatedAt: Date.now() });
  const raw = { manifest: JSON.stringify({ ...manifest, id }), code: "log(1);", tests: "" };
  let release!: () => void;
  const held = withTweakLock(id, () => new Promise<void>((r) => (release = r)));
  const install = installDraft(jobId, raw, await draftHash(raw), "repair");
  await new Promise((r) => setTimeout(r, 10)); // install passed its first check and waits for the lock
  await cancel(jobId, "stopped: you turned the tweak off");
  release();
  await held;
  await expect(install).rejects.toThrow("the job was stopped");
  expect(await s.latestVersionNumber(id)).toBe(1);
});
