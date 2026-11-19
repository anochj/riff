import { expect, test } from "bun:test";
import { judgeHealth, updateStreak } from "../src/background/health.ts";
import type { HealthRecord } from "../src/shared/db.ts";

const now = 10_000_000;
const ev = (pageLoadId: string, subject: string, verdict: string, extra: Partial<HealthRecord> = {}): HealthRecord => ({
  tweakId: "twk_1", version: 2, kind: "anchor", subject, verdict, pageLoadId, page: "https://x.test/", at: now - 1000, ...extra,
});
const required = new Set(["toggle", "player"]);

test("streak counts settled page loads; promotion is decided when the next load begins", () => {
  let r = updateStreak(undefined, 1, "a", 2);
  expect(r.streak).toEqual({ selectorIndex: 1, loads: 1, lastLoadId: "a", version: 2 });
  r = updateStreak(r.streak, 1, "a", 2); // same load: no double count
  expect(r.streak?.loads).toBe(1);
  for (const id of ["b", "c", "d", "e"]) r = updateStreak(r.streak, 1, id, 2);
  expect(r.streak?.loads).toBe(5);
  expect(r.promoteNow).toBeUndefined(); // load "e" isn't settled yet
  const next = updateStreak(r.streak, 1, "f", 2);
  expect(next.promoteNow).toBe(1);
  expect(updateStreak(r.streak, 2, "f", 2).streak).toEqual({ selectorIndex: 2, loads: 1, lastLoadId: "f", version: 2 });
  expect(updateStreak(r.streak, 0, "f", 2).streak).toBeUndefined();
  expect(updateStreak(r.streak, 1, "f", 3).streak?.loads).toBe(1); // a new version starts over
});

test("healthy when required anchors resolve on the primary", () => {
  expect(judgeHealth([ev("l1", "toggle", "ok"), ev("l1", "player", "ok")], required, 2, now).status).toBe("healthy");
});

test("an early 'missing' is superseded by a later 'ok' in the same load", () => {
  expect(judgeHealth([ev("l1", "toggle", "missing"), ev("l1", "toggle", "ok")], required, 2, now).status).toBe("healthy");
});

test("adapted when a fallback or healed match carried the load", () => {
  expect(judgeHealth([ev("l1", "toggle", "fallback")], required, 2, now).status).toBe("adapted");
});

test("only final (deadline) misses count; provisional misses don't", () => {
  expect(judgeHealth([ev("l1", "toggle", "missing"), ev("l2", "toggle", "missing")], required, 2, now).status).toBe("healthy");
});

const fin = (pageLoadId: string, subject: string, verdict: string) => ev(pageLoadId, subject, verdict, { final: true });

test("one bad load is a warning; two are broken (SPEC §11.1)", () => {
  const one = [fin("l1", "toggle", "missing"), ev("l2", "toggle", "ok")];
  expect(judgeHealth(one, required, 2, now)).toMatchObject({ status: "warning", badLoads: 1 });
  const two = [fin("l1", "toggle", "missing"), fin("l2", "toggle", "uncertain")];
  const r = judgeHealth(two, required, 2, now);
  expect(r.status).toBe("broken");
  expect(r.detail).toContain('couldn\'t find "toggle"');
});

test("a single load with every required anchor missing is broken", () => {
  expect(judgeHealth([fin("l1", "toggle", "missing"), fin("l1", "player", "missing")], required, 2, now).status).toBe("broken");
});

test("failed postconditions and errors count; other versions and old events don't", () => {
  const r = judgeHealth(
    [
      ev("l1", "selectDub", "failed", { kind: "postcondition" }),
      ev("l2", "", "failed", { kind: "error", subject: undefined }),
      ev("l3", "toggle", "missing", { version: 1, final: true }),
      ev("l4", "toggle", "missing", { at: now - 2 * 24 * 60 * 60 * 1000, final: true }),
    ],
    required, 2, now,
  );
  expect(r.status).toBe("broken");
  expect(r.loads).toBe(2);
  expect(judgeHealth([], required, 2, now).status).toBe("unknown");
});

test("optional anchors don't make a tweak broken", () => {
  expect(judgeHealth([fin("l1", "menu", "missing"), fin("l2", "menu", "missing")], required, 2, now).status).toBe("healthy");
});

test("two clean loads after the bad ones mean the site recovered", () => {
  const at = (pageLoadId: string, t: number, verdict: string, final = false) => ev(pageLoadId, "toggle", verdict, { at: now - t, final });
  const both = (pageLoadId: string, t: number) => [at(pageLoadId, t, "ok"), ev(pageLoadId, "player", "ok", { at: now - t })];
  const broken = [at("b1", 5000, "missing", true), at("b2", 4000, "missing", true)];
  expect(judgeHealth([...broken, ...both("g1", 3000)], required, 2, now).status).toBe("broken");
  expect(judgeHealth([...broken, ...both("g1", 3000), ...both("g2", 2000)], required, 2, now)).toMatchObject({ status: "healthy", badLoads: 0 });
  // A load that didn't see the required anchors doesn't count as clean.
  expect(judgeHealth([...broken, ...both("g1", 3000), ev("g2", "other", "ok", { at: now - 2000 })], required, 2, now).status).toBe("broken");
  // Breaking again after recovering starts the count over: one bad load is a warning.
  expect(judgeHealth([...broken, ...both("g1", 3000), ...both("g2", 2000), at("b3", 1000, "missing", true)], required, 2, now).status).toBe("warning");
});

// Codex review: a load that saw only some required anchors doesn't prove the tweak recovered.
test("a clean load needs every required anchor", () => {
  const at = (pageLoadId: string, t: number, subject: string, verdict: string, final = false) => ev(pageLoadId, subject, verdict, { at: now - t, final });
  const broken = [at("b1", 5000, "player", "missing", true), at("b2", 4000, "player", "missing", true)];
  const onlyToggle = [at("g1", 3000, "toggle", "ok"), at("g2", 2000, "toggle", "ok")];
  expect(judgeHealth([...broken, ...onlyToggle], required, 2, now).status).toBe("broken");
});
