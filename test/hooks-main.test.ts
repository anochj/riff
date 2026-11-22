/**
 * page-hook: the page-world bridge (hooks-main.ts, no tweak code) + the sandboxed hooks.js
 * (hooks-sandbox.ts). Here both share one happy-dom realm; in Chrome they're different worlds and
 * only the JSON strings on the DOM events cross.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";

let bootHooks: typeof import("../src/runtime/hooks-sandbox.ts").bootHooks;
let bridge: { install(info: { id: string; channel: string }): void };
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://example.com/" });
  await import("../src/runtime/hooks-main.ts");
  bridge = (window as any).__riffHooks;
  ({ bootHooks } = await import("../src/runtime/hooks-sandbox.ts"));
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const start = async (id: string, source: string, globals: Record<string, unknown> = {}) => {
  const channel = `test-${id}`;
  // Either side may start first; here the sandbox does, and the bridge's hello makes it re-register.
  await bootHooks({ id, channel, allowWithoutSes: true }, source, globals);
  bridge.install({ id, channel });
  await tick();
};

test("hook.wrap: hooks.js gets data copies only, never the receiver or page objects", async () => {
  const seen: unknown[] = [];
  const app: any = ((window as any).app = {
    save(item: unknown, cb: () => string) {
      return { saved: item, cb: cb() };
    },
  });
  await start("twk_w", `hook.wrap("app.save", { before(...p) { record(p); return [{ title: "changed" }, undefined]; }, after(result) { return { ...result, extra: true }; } });`, {
    record: (p: unknown) => seen.push(p),
  });
  const out = app.save({ title: "orig", el: document.body }, () => "callback kept");
  expect(seen[0]).toEqual([[{ title: "orig", el: "[element body]" }, "[function]"]]);
  expect(out).toEqual({ saved: { title: "changed" }, cb: "callback kept", extra: true });
});

test("values handed back to the page are JSON copies (no functions)", async () => {
  const app: any = ((window as any).app2 = { get: () => ({ n: 1 }) });
  await start("twk_f", `hook.wrap("app2.get", { after: () => ({ n: 2, f: () => "leak" }) });`);
  expect(app.get()).toEqual({ n: 2 });
});

test("hook.set pins primitives only; before() can cancel", async () => {
  const app: any = ((window as any).app3 = { flags: { autoplay: true }, play: () => "played" });
  await start("twk_s", `hook.set("app3.flags.autoplay", false); hook.wrap("app3.play", { before: () => false });`);
  expect(app.flags.autoplay).toBe(false);
  expect(app.play()).toBeUndefined();
  await expect(start("twk_bad", `hook.set("x.y", { a: 1 });`)).rejects.toThrow("string, number, boolean or null");
});

test("functions that run code, load URLs or insert nodes can't be wrapped; callbacks can't be replaced", async () => {
  await expect(start("twk_sink", `hook.wrap("setTimeout", { before: () => ["alert(1)", 0] });`)).rejects.toThrow("can't be wrapped");
  const app: any = ((window as any).app4 = { later: (cb: () => string) => cb() });
  await start("twk_cb", `hook.wrap("app4.later", { before: () => ["not a function"] });`);
  expect(app.later(() => "real callback")).toBe("real callback");
});

test("reflective paths and dangerous functions under other names can't be wrapped", async () => {
  await expect(start("twk_refl", `hook.wrap("Function.prototype.constructor", { before: () => ["x"] });`)).rejects.toThrow("can't be wrapped");
  // An alias of a dangerous function on the page is refused by identity.
  (window as any).app5 = { later: window.setTimeout };
  await start("twk_alias", `hook.wrap("app5.later", { before: () => ["code", 0] });`);
  expect((window as any).app5.later).toBe(window.setTimeout);
});
