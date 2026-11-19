/**
 * Test harness, running in a sandboxed extension page (null origin, no chrome.* APIs, CSP with
 * connect-src 'none'). It evaluates the agent's tests.js and turns page/expect calls into ops
 * that the agent host forwards to the job's test tab (SPEC §9.1). API: /docs/testing.d.ts.
 */
import { hardenIntrinsics } from "../shared/harden.ts";

type Target = { kind: "anchor"; id: string } | { kind: "ref"; ref: string } | { kind: "tweak" };
type State =
  | { exists: false }
  | { exists: true; visible: boolean; text: string; attrs: Record<string, string>; style: Record<string, string>; media: { playbackRate: number; paused: boolean; muted: boolean } | null };

export interface TestResult {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
}

const ASSERT_MS = 5_000;
const TEST_MS = 30_000;
const MAX_TESTS = 20;

type Op = (o: Record<string, unknown>) => Promise<any>;
let nextId = 1;
const pending = new Map<number, { runId: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();

/**
 * An op function sealed to one run: its runId and secret live in this closure, so leftover work
 * from an earlier (timed-out) run can never act under a later run's credentials (M1 review).
 */
function makeOp(runId: string, secret: string): Op {
  return (o) => {
    const id = nextId++;
    parent.postMessage({ type: "riff.harnessOp", runId, secret, id, op: o }, "*");
    return new Promise((resolve, reject) => pending.set(id, { runId, resolve, reject }));
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const describe = (t: Target) => (t.kind === "anchor" ? `anchor("${t.id}")` : t.kind === "ref" ? `ref("${t.ref}")` : "tweak");
const show = (v: unknown) => (v instanceof RegExp ? String(v) : JSON.stringify(v));
const matchText = (actual: string, expected: string | RegExp, exact: boolean) =>
  expected instanceof RegExp ? expected.test(actual) : exact ? norm(actual) === norm(expected) : norm(actual).includes(norm(expected));

/** Poll until `check` passes (or fails, when negated) or the assertion times out. */
async function poll(op: Op, target: Target, what: string, negate: boolean, check: (s: State) => boolean, style: string[] = []): Promise<void> {
  const deadline = Date.now() + ASSERT_MS;
  let last: State = { exists: false };
  for (;;) {
    last = (await op({ op: "state", target, style })) as State;
    if (check(last) !== negate) return;
    if (Date.now() >= deadline) break;
    await sleep(150);
  }
  const got = !last.exists ? "element not found" : `text=${show(last.text.slice(0, 120))} attrs=${show(last.attrs)}${last.media ? ` media=${show(last.media)}` : ""}`;
  throw new Error(`expect(${describe(target)})${negate ? ".not" : ""}.${what} failed after ${ASSERT_MS / 1000}s; got ${got}`);
}

function matchers(op: Op, target: Target, negate = false): Record<string, unknown> {
  const m = {
    toExist: () => poll(op, target, "toExist()", negate, (s) => s.exists),
    toBeHidden: () => poll(op, target, "toBeHidden()", negate, (s) => !s.exists || !s.visible),
    toBeVisible: () => poll(op, target, "toBeVisible()", negate, (s) => s.exists && s.visible),
    toHaveText: (e: string | RegExp) => poll(op, target, `toHaveText(${show(e)})`, negate, (s) => s.exists && matchText(s.text, e, true)),
    toContainText: (e: string | RegExp) => poll(op, target, `toContainText(${show(e)})`, negate, (s) => s.exists && matchText(s.text, e, false)),
    toHaveAttr: (name: string, e?: string | RegExp) =>
      poll(op, target, `toHaveAttr(${show(name)}${e === undefined ? "" : `, ${show(e)}`})`, negate, (s) => {
        if (!s.exists || s.attrs[name] === undefined) return false;
        return e === undefined || matchText(s.attrs[name]!, e, true);
      }),
    toHaveStyle: (prop: string, e: string | RegExp) => poll(op, target, `toHaveStyle(${show(prop)}, ${show(e)})`, negate, (s) => s.exists && matchText(s.style[prop] ?? "", e, true), [prop]),
    toHaveMedia: (e: { playbackRate?: number; paused?: boolean; muted?: boolean }) =>
      poll(op, target, `toHaveMedia(${show(e)})`, negate, (s) => {
        if (!s.exists || !s.media) return false;
        if (e.playbackRate !== undefined && Math.abs(s.media.playbackRate - e.playbackRate) > 0.01) return false;
        if (e.paused !== undefined && s.media.paused !== e.paused) return false;
        return e.muted === undefined || s.media.muted === e.muted;
      }),
    toHaveNoErrors: async () => {
      await sleep(300);
      const errors = (await op({ op: "errors" })) as string[];
      if ((errors.length === 0) === negate) throw new Error(negate ? "expected errors but there were none" : `the tweak or page threw:\n${errors.slice(0, 5).join("\n")}`);
    },
    /** expect(tweak).toHaveCalled("notify", { title: /done/i }): an outward call the draft made (recorded, not performed). */
    toHaveCalled: async (api: string, partial?: Record<string, unknown>) => {
      const deadline = Date.now() + ASSERT_MS;
      let calls: { api: string; args: unknown }[] = [];
      const fits = (args: unknown) =>
        !partial || (typeof args === "object" && args !== null && Object.entries(partial).every(([k, v]) => {
          const actual = (args as Record<string, unknown>)[k];
          return v instanceof RegExp ? v.test(String(actual ?? "")) : JSON.stringify(actual) === JSON.stringify(v);
        }));
      for (;;) {
        calls = (await op({ op: "calls" })) as { api: string; args: unknown }[];
        if (calls.some((c) => c.api === api && fits(c.args)) !== negate) return;
        if (Date.now() >= deadline) break;
        await sleep(150);
      }
      throw new Error(`expect(tweak)${negate ? ".not" : ""}.toHaveCalled(${show(api)}${partial ? `, ${show(partial)}` : ""}) failed; calls: ${show(calls.slice(-8))}`);
    },
    toSatisfyPostcondition: async (actionId: string) => {
      const deadline = Date.now() + ASSERT_MS;
      for (;;) {
        if (((await op({ op: "postcondition", actionId })) as boolean) !== negate) return;
        if (Date.now() >= deadline) throw new Error(`expect(...)${negate ? ".not" : ""}.toSatisfyPostcondition(${show(actionId)}) failed after ${ASSERT_MS / 1000}s`);
        await sleep(150);
      }
    },
  };
  return negate ? m : { ...m, not: matchers(op, target, true) };
}

const makePage = (op: Op) => ({
  goto: (url: string) => op({ op: "goto", url }),
  reload: () => op({ op: "reload" }),
  click: (t: Target) => op({ op: "click", target: t }),
  hover: (t: Target) => op({ op: "hover", target: t }),
  type: (t: Target, text: string) => op({ op: "type", target: t, text }),
  press: (key: string, options?: { hold?: number }) => op({ op: "press", key, hold: options?.hold }),
  waitFor: async (t: Target, options?: { state?: "present" | "absent" | "visible"; timeout?: number }) => {
    const state = options?.state ?? "present";
    const deadline = Date.now() + (options?.timeout ?? ASSERT_MS);
    for (;;) {
      const s = (await op({ op: "state", target: t })) as State;
      if (state === "present" ? s.exists : state === "absent" ? !s.exists : s.exists && s.visible) return;
      if (Date.now() >= deadline) throw new Error(`page.waitFor(${describe(t)}, ${state}) timed out`);
      await sleep(150);
    }
  },
});

async function run(code: string, op: Op): Promise<{ results: TestResult[]; loadError?: string; timedOut?: boolean }> {
  const tests: { name: string; fn: (ctx: unknown) => Promise<void>; timeout: number }[] = [];
  const test = (name: string, fn: (ctx: unknown) => Promise<void>, options?: { timeout?: number }) => {
    if (tests.length >= MAX_TESTS) throw new Error(`at most ${MAX_TESTS} tests`);
    if (tests.some((t) => t.name === name)) throw new Error(`duplicate test name ${show(name)}`);
    tests.push({ name: String(name), fn, timeout: Math.min(options?.timeout ?? TEST_MS, 60_000) });
  };
  const expect = (target: Target) => matchers(op, target);
  const page = makePage(op);
  // Test doubles for outward calls (registered at load time, applied before every test).
  const doubles: { net: { pattern: string; response: { status?: number; body: unknown } }[]; site: Record<string, { status?: number; body: unknown }>; ask: unknown[] } = { net: [], site: {}, ask: [] };
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));
  const mock = Object.freeze({
    net: (pattern: string, response: { status?: number; body: unknown }) => void doubles.net.push({ pattern: String(pattern), response: plain(response) }),
    site: (actionId: string, response: { status?: number; body: unknown }) => void (doubles.site[String(actionId)] = plain(response)),
    ask: (...answers: unknown[]) => void doubles.ask.push(...answers.map(plain)),
  });
  try {
    // Defense in depth behind the checker: shadow the globals that reach the host.
    const shadowed = ["parent", "top", "window", "self", "globalThis", "frames", "opener", "postMessage", "addEventListener", "location", "document", "fetch"];
    new Function("test", "expect", "mock", ...shadowed, `"use strict";\n${code}`)(test, expect, mock, ...shadowed.map(() => undefined));
  } catch (err) {
    return { results: [], loadError: `tests.js failed to load: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!tests.length) return { results: [], loadError: "tests.js defines no tests" };

  const ctx = { page, tweak: { kind: "tweak" } as Target, anchor: (id: string) => ({ kind: "anchor", id }) as Target, ref: (r: string) => ({ kind: "ref", ref: r }) as Target };
  const results: TestResult[] = [];
  let timedOut = false;
  for (const t of tests) {
    if (timedOut) {
      // A timed-out test may still be running; nothing else may share its page (M1 review).
      results.push({ name: t.name, ok: false, ms: 0, error: "skipped: an earlier test timed out" });
      continue;
    }
    const started = Date.now();
    try {
      await op({ op: "mocks", mocks: doubles });
      await op({ op: "reset" });
      await Promise.race([
        t.fn(ctx),
        sleep(t.timeout).then(() => {
          timedOut = true;
          return Promise.reject(new Error(`test timed out after ${t.timeout / 1000}s`));
        }),
      ]);
      results.push({ name: t.name, ok: true, ms: Date.now() - started });
    } catch (err) {
      results.push({ name: t.name, ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { results, timedOut };
}

window.addEventListener("message", (e: MessageEvent) => {
  if (e.source !== parent) return;
  const m = e.data as { type?: string; runId?: string; secret?: string; id?: number; ok?: boolean; value?: unknown; error?: string; code?: string };
  if (m?.type === "riff.harnessReply" && typeof m.id === "number") {
    const p = pending.get(m.id);
    if (!p || p.runId !== m.runId) return;
    pending.delete(m.id);
    if (m.ok) p?.resolve(m.value);
    else p?.reject(new Error(m.error ?? "harness op failed"));
  } else if (m?.type === "riff.runTests" && typeof m.runId === "string" && typeof m.code === "string" && typeof m.secret === "string") {
    const { runId, secret } = m as { runId: string; secret: string };
    void run(m.code, makeOp(runId, secret)).then((r) => parent.postMessage({ type: "riff.testResults", runId, secret, ...r }, "*"));
  }
});
// Before any test code exists in this realm.
hardenIntrinsics();
parent.postMessage({ type: "riff.harnessReady" }, "*");
