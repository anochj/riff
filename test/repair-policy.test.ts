import { expect, test } from "bun:test";
import { BACKOFF_MS, DAY_MS, mayStartNow, onAttemptEnd, onAttemptStart, onBreak, onRecovered, onRetryRequested, RESTART_DELAY_MS } from "../src/background/repair-policy.ts";
import type { RepairRecord } from "../src/shared/db.ts";

const H = 60 * 60 * 1000;
const brk = { tweakId: "twk_a", version: 2, url: "https://x.test/a", detail: 'couldn\'t find "btn"', policy: { onBreak: "auto-fix" as const, maxRepairsPerDay: 3 } };

test("a break schedules a repair right away", () => {
  const d = onBreak(undefined, brk, 1000);
  expect(d.kind).toBe("schedule");
  if (d.kind !== "schedule") return;
  expect(d.record).toMatchObject({ state: "waiting", notBefore: 1000, failures: 0, attempts: [] });
});

test("the same break isn't scheduled twice, and nothing interrupts a running repair", () => {
  const waiting = (onBreak(undefined, brk, 0) as { record: RepairRecord }).record;
  expect(onBreak(waiting, brk, 10).kind).toBe("ignore");
  expect(onBreak({ ...waiting, state: "running" }, { ...brk, version: 3 }, 10).kind).toBe("ignore");
  expect(onBreak({ ...waiting, state: "failed" }, brk, 10).kind).toBe("ignore");
  // A later version breaking again is a new break.
  expect(onBreak({ ...waiting, state: "idle" }, { ...brk, version: 3 }, 10).kind).toBe("schedule");
});

test("policy: notify and disable give up at once; notify leaves the tweak on", () => {
  const n = onBreak(undefined, { ...brk, policy: { onBreak: "notify", maxRepairsPerDay: 3 } }, 0);
  expect(n.kind === "give-up" && n.record.turnedOff).toBe(false);
  const d = onBreak(undefined, { ...brk, policy: { onBreak: "disable", maxRepairsPerDay: 3 } }, 0);
  expect(d.kind === "give-up" && d.record.turnedOff).toBe(true);
  const zero = onBreak(undefined, { ...brk, policy: { onBreak: "auto-fix", maxRepairsPerDay: 0 } }, 0);
  expect(zero.kind).toBe("give-up");
});

test("failures back off 1 h → 4 h, then the daily budget gives up and turns it off", () => {
  let rec = (onBreak(undefined, brk, 0) as { record: RepairRecord }).record;
  let now = 0;
  const steps: Array<RepairRecord["state"]> = [];
  for (let i = 0; i < 3; i++) {
    rec = onAttemptStart(rec, `job${i}`, now);
    expect(rec.state).toBe("queued");
    now += 10 * 60 * 1000;
    rec = onAttemptEnd(rec, { ok: false }, 3, now);
    steps.push(rec.state);
    if (rec.state === "waiting") {
      expect(rec.notBefore - now).toBe(BACKOFF_MS[i]!);
      now = rec.notBefore;
    }
  }
  expect(steps).toEqual(["waiting", "waiting", "failed"]);
  expect(rec.turnedOff).toBe(true);
  expect(rec.reason).toContain("3 times");
});

test("attempts older than a day stop counting", () => {
  const old: RepairRecord = { ...(onBreak(undefined, brk, 0) as { record: RepairRecord }).record, state: "idle", attempts: [0, 1, 2] };
  expect(onBreak(old, { ...brk, version: 3 }, 1000).kind).toBe("give-up");
  expect(onBreak(old, { ...brk, version: 3 }, DAY_MS + 10).kind).toBe("schedule");
});

test("usage limits, restarts and a busy host don't use up the budget", () => {
  const rec = onAttemptStart((onBreak(undefined, brk, 0) as { record: RepairRecord }).record, "j", 0);
  const later = onAttemptEnd(rec, { ok: false, cause: "usage-limit" }, 3, 100, 5 * H);
  expect(later).toMatchObject({ state: "waiting", attempts: [], notBefore: 5 * H, failures: 0 });
  expect(onAttemptEnd(rec, { ok: false, cause: "interrupted" }, 3, 100).notBefore).toBe(100 + RESTART_DELAY_MS);
});

test("a capability-lock violation gives up immediately", () => {
  const rec = onAttemptStart((onBreak(undefined, brk, 0) as { record: RepairRecord }).record, "j", 0);
  expect(onAttemptEnd(rec, { ok: false, cause: "lock" }, 3, 1)).toMatchObject({ state: "failed", turnedOff: true });
});

test("success goes idle but keeps today's attempts for the budget", () => {
  const rec = onAttemptStart((onBreak(undefined, brk, 0) as { record: RepairRecord }).record, "j", 0);
  expect(onAttemptEnd(rec, { ok: true }, 3, 1)).toMatchObject({ state: "idle", attempts: [0], jobId: undefined });
});

test("recovery cancels a waiting repair and clears a notify-only alert, not a turned-off tweak", () => {
  const waiting = (onBreak(undefined, brk, 0) as { record: RepairRecord }).record;
  expect(onRecovered(waiting, 1)?.state).toBe("idle");
  expect(onRecovered({ ...waiting, state: "failed", turnedOff: false }, 1)?.state).toBe("idle");
  expect(onRecovered({ ...waiting, state: "failed", turnedOff: true }, 1)).toBeUndefined();
  expect(onRecovered({ ...waiting, state: "running" }, 1)).toBeUndefined();
});

test("try again runs now and skips the idle rule", () => {
  const failed: RepairRecord = { ...(onBreak(undefined, brk, 0) as { record: RepairRecord }).record, state: "failed", attempts: [0, 1, 2], turnedOff: true };
  const r = onRetryRequested(failed, brk, 50)!;
  expect(r).toMatchObject({ state: "waiting", manual: true, notBefore: 50 });
  expect(mayStartNow(r, { idle: "active", onSite: false })).toBe(true);
  expect(mayStartNow({ ...r, manual: undefined }, { idle: "active", onSite: false })).toBe(false);
  expect(mayStartNow({ ...r, manual: undefined }, { idle: "active", onSite: true })).toBe(true);
  expect(mayStartNow({ ...r, manual: undefined }, { idle: "locked", onSite: false })).toBe(true);
  expect(onRetryRequested({ ...failed, state: "running" }, brk, 50)).toBeUndefined();
});

test("classifyFailure spots usage limits and lock refusals", async () => {
  const { classifyFailure } = await import("../src/background/repair-policy.ts");
  expect(classifyFailure('429 {"error":{"code":"subscription_sharing_usage_limit_exceeded"}}', false)).toBe("usage-limit");
  expect(classifyFailure("subscription_sharing_workplace_individual_usage_limit_exceeded", false)).toBe("usage-limit");
  expect(classifyFailure(undefined, true)).toBe("lock");
  expect(classifyFailure("tests failed", false)).toBeUndefined();
});
