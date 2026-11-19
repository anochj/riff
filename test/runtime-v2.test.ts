import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { TweakManifest } from "../src/shared/manifest.ts";

let riff: { boot(info: unknown, body: string): Promise<unknown>; dispose(): void };

const manifest = (capabilities: string[], extra: Partial<TweakManifest> = {}): TweakManifest =>
  ({
    id: "twk_rt",
    name: "rt",
    intent: "x",
    version: 1,
    runtimeVersion: "2.0.0",
    matches: ["https://example.com/*"],
    runAt: "document_start",
    allFrames: false,
    world: "USER_SCRIPT",
    capabilities,
    anchors: [{ id: "post", description: "posts", selectors: [".post", "role=article"], required: false, multiple: true }],
    actions: [],
    policy: { onBreak: "auto-fix", maxRepairsPerDay: 3 },
    ...extra,
  }) as TweakManifest;

const run = (caps: string[], body: string, extra?: Partial<TweakManifest>) => riff.boot({ id: "twk_rt", version: 1, manifest: manifest(caps, extra), token: "t" }, body);
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  GlobalRegistrator.register({ url: "https://example.com/feed" });
  (globalThis as any).__riffAllowNoSes = true;
  await import("../src/runtime/index.ts");
  riff = (globalThis as any).__riff;
});
afterAll(async () => {
  riff.dispose();
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  riff.dispose();
  document.head.innerHTML = '<title>Feed</title><link rel="icon" href="/favicon.ico">';
  document.body.innerHTML = '<div class="post" data-points="10">Low post</div><div class="post" data-points="90">High post</div><a id="out" href="/x">link</a>';
});

test("only granted capabilities are globals (host globals are hidden by SES: see ses.test.ts)", async () => {
  expect(await run([], "return [typeof $, typeof each, typeof el, typeof net];")).toEqual(["function", "function", "undefined", "undefined"]);
  expect(await run(["dom.write", "network"], "return [typeof el, typeof net];")).toEqual(["function", "object"]);
});

test("each() + per-element writes, all undone on cleanup", async () => {
  await run(["dom.write"], `each("@post", (p) => { if (Number(p.attr("data-points")) < 50) p.hide(); else p.addClass("hot"); });`);
  const [low, high] = [...document.querySelectorAll(".post")] as HTMLElement[];
  expect(low!.style.display).toBe("none");
  expect(high!.classList.contains("hot")).toBe(true);
  // Items that arrive later are handled too.
  document.body.insertAdjacentHTML("beforeend", '<div class="post" data-points="5">Late</div>');
  await tick(150);
  expect((document.querySelectorAll(".post")[2] as HTMLElement).style.display).toBe("none");
  riff.dispose();
  expect(low!.style.display).toBe("");
  expect(high!.classList.contains("hot")).toBe(false);
});

test("writes need dom.write even through a handle", async () => {
  await expect(run([], `$(".post").hide();`)).rejects.toThrow('requires the "dom.write" capability');
});

test("el/html sanitize and the URL policy holds", async () => {
  await expect(run(["dom.write"], `el("script");`)).rejects.toThrow("not allowed");
  await expect(run(["dom.write"], `el("img", { attrs: { src: "https://evil.example/p.png" } });`)).rejects.toThrow("URL policy");
  await expect(run(["dom.write"], `el("div", { attrs: { onclick: "alert(1)" } });`)).rejects.toThrow("event attributes");
  await run(["dom.write"], `$("#out").setAttr("href", "https://anywhere.example/page"); $(".post").insert("after", '<b>ok</b><img src="https://evil.example/x.png" onerror="alert(1)"><script>alert(1)</script>');`);
  expect(document.querySelector("#out")!.getAttribute("href")).toBe("https://anywhere.example/page");
  expect(document.querySelector("b")!.textContent).toBe("ok");
  const img = document.querySelector("img")!;
  expect(img.hasAttribute("src")).toBe(false);
  expect(img.hasAttribute("onerror")).toBe(false);
  expect(document.querySelector("script")).toBeNull();
});

test("page: title and favicon, restored on cleanup", async () => {
  await run(["dom.write"], `page.title = "(3) Feed"; page.icon = "data:image/png;base64,AAAA";`);
  expect(document.title).toBe("(3) Feed");
  expect(document.querySelector("link[rel=icon]")!.getAttribute("href")).toBe("data:image/png;base64,AAAA");
  await expect(run(["dom.write"], `page.icon = "https://evil.example/i.png";`)).rejects.toThrow("page.icon");
  riff.dispose();
  expect(document.title).toBe("Feed");
  expect(document.querySelector("link[rel=icon]")!.getAttribute("href")).toContain("favicon.ico");
});

test("view() re-renders on set", async () => {
  await run(["dom.write"], `const root = el("div", { attrs: { id: "v" } }); $(".post").insert("after", root); const v = view(root, { n: 1 }, (s) => el("span", null, "n=" + s.n)); v.set({ n: 2 });`);
  await tick(0);
  expect(document.querySelector("#v")!.textContent).toBe("n=2");
});

test("timers are cleared when the tweak turns off; strings are refused", async () => {
  (globalThis as any).__ticks = 0;
  await run([], `const g = globalThis; setInterval(() => g.__ticks++, 20);`);
  await tick(80);
  riff.dispose();
  const n = (globalThis as any).__ticks;
  expect(n).toBeGreaterThan(0);
  await tick(80);
  expect((globalThis as any).__ticks).toBe(n);
  await expect(run([], `setTimeout("alert(1)", 1);`)).rejects.toThrow("needs a function");
});

test("parse() gives read-only handles", async () => {
  expect(await run(["dom.write"], `const d = parse("<ul><li>a</li><li>b</li></ul>"); return d.$$("li").map((li) => li.text());`)).toEqual(["a", "b"]);
  await expect(run(["dom.write"], `parse("<p>x</p>").$("p").setText("y");`)).rejects.toThrow("read-only");
});

test("libs and settings defaults", async () => {
  expect(await run([], `return [libs.csv.parse("a,b")[0], settings.get("min")];`, { settings: [{ id: "min", label: "Min", type: "number", default: 50 }] })).toEqual([["a", "b"], 50]);
});

test("destructive-looking controls refuse a plain click()", async () => {
  document.body.insertAdjacentHTML("beforeend", '<button id="buy">Buy now</button>');
  await expect(run(["input"], `$("#buy").click();`)).rejects.toThrow("looks destructive");
});
