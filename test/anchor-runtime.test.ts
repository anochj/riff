import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { fingerprintOf } from "../src/heal/extract.ts";
import { createAnchorResolver } from "../src/runtime/anchors.ts";
import { each, type RuntimeContext } from "../src/runtime/dom.ts";
import { querySelectorAllRiff } from "../src/runtime/query.ts";
import type { AnchorSpec } from "../src/shared/manifest.ts";

const disposers: (() => void)[] = [];
const pause = (ms = 160) => new Promise((r) => setTimeout(r, ms));
const spec = (id = "title", selectors = ["#title", "h1.title"]): AnchorSpec => ({ id, description: id, selectors, required: false });
const storedFor = (el: Element) => { const fp = fingerprintOf(el); return { golden: fp, latest: fp }; };
beforeAll(() => GlobalRegistrator.register({ url: "https://example.com/watch?v=first" }));
beforeEach(() => { document.body.innerHTML = '<main><h1 id="title" class="title">OMG NewJeans</h1></main>'; });
afterEach(() => { disposers.splice(0).reverse().forEach((d) => d()); });
afterAll(() => GlobalRegistrator.unregister());

test("direct title and container matches survive unrelated content, but control impostors fail", () => {
  const title = document.querySelector("h1")!;
  const stored = storedFor(title);
  const resolver = createAnchorResolver({ fingerprints: { title: stored }, report() {} });
  disposers.push(() => resolver.dispose());
  expect(resolver.resolve(spec())[0]?.el).toBe(title);
  title.textContent = "Jesus in LA — Alec Benjamin";
  // Read after write in the same task: cache invalidation must consume queued mutation records.
  expect(resolver.resolve(spec())[0]?.el).toBe(title);
  title.outerHTML = '<h1 id="title" class="title">A completely different song</h1>';
  expect(resolver.resolve(spec())[0]?.el).toBe(document.querySelector("h1")!);
  document.body.innerHTML = '<button id="more">Show more</button>';
  const control = document.querySelector("button")!;
  const controls = createAnchorResolver({ fingerprints: { more: storedFor(control) }, report() {} });
  disposers.push(() => controls.dispose());
  expect(controls.resolve(spec("more", ["#more"]))[0]?.el).toBe(control);
  control.textContent = "Show comments";
  expect(controls.resolve(spec("more", ["#more"]))).toEqual([]);
});

test("content links may change artist and href without weakening default control matching", () => {
  document.body.innerHTML = '<div id="channel"><a href="/@NewJeans">NewJeans</a></div>';
  const link = document.querySelector("a")!;
  const resolver = createAnchorResolver({ fingerprints: { owner: storedFor(link) }, report() {} });
  disposers.push(() => resolver.dispose());
  link.textContent = "Alec Benjamin"; link.setAttribute("href", "/@AlecBenjamin");
  expect(resolver.resolve({ ...spec("owner", ["#channel a"]), identity: "content" })[0]?.el).toBe(link);
});

test("nine subscriptions share one observer and skip unrelated attribute mutations", async () => {
  const native = globalThis.MutationObserver;
  let observers = 0, resolutions = 0;
  globalThis.MutationObserver = class extends native { constructor(fn: MutationCallback) { super(fn); observers++; } };
  const ctx: RuntimeContext = {
    caps: new Set(), connects: [], track(d) { disposers.push(d); return d; }, onError(_where, e) { throw e; },
    anchorSelectors: () => [".ready"],
    resolveAnchor() { resolutions++; return [...document.querySelectorAll(".ready")]; },
  };
  try {
    for (let i = 0; i < 9; i++) each(ctx, "@target" + i, () => {});
    expect(observers).toBe(1);
    const initial = resolutions;
    for (let i = 0; i < 1000; i++) document.body.setAttribute("data-progress", String(i));
    await pause();
    // An overflowing batch conservatively rescans once, never 1000 times.
    expect(resolutions - initial).toBeLessThanOrEqual(9);
    const before = resolutions;
    document.body.setAttribute("data-progress", "next");
    await pause();
    expect(resolutions).toBe(before);
    document.querySelector("h1")!.classList.add("ready");
    await pause();
    expect(resolutions).toBe(before + 9);
  } finally { globalThis.MutationObserver = native; }
});

test("missing anchors do not fingerprint the page synchronously or repeat recovery on every mutation", async () => {
  const stored = storedFor(document.querySelector("h1")!);
  document.body.innerHTML = '<div id="noise">noise</div>'.repeat(100);
  const walker = spyOn(document, "createTreeWalker");
  const resolver = createAnchorResolver({ fingerprints: { title: stored }, report() {} });
  disposers.push(() => resolver.dispose());
  try {
    for (let i = 0; i < 1000; i++) resolver.resolve(spec());
    expect(resolver.resolve(spec())).toEqual([]);
    // A walker is prepared, but none of the hundred elements have been fingerprinted.
    expect(walker.mock.calls.length).toBe(1);
    await pause(400);
    const traversals = walker.mock.calls.filter((c) => c[0] === document.body).length;
    expect(traversals).toBe(1);
    for (let i = 0; i < 10; i++) { document.body.setAttribute("data-progress", String(i)); resolver.resolve(spec()); }
    await pause();
    expect(walker.mock.calls.filter((c) => c[0] === document.body).length).toBe(1);
    // Backoff only applies to fuzzy recovery: a direct match is immediately discoverable.
    document.body.innerHTML = '<main><h1 id="title" class="title">Another track</h1></main>';
    expect(resolver.resolve(spec())[0]?.el).toBe(document.querySelector("h1")!);
  } finally { walker.mockRestore(); }
});

test("cooperative healing notifies subscriptions and rejects stale navigation results", async () => {
  const title = document.querySelector("h1")!;
  const resolver = createAnchorResolver({ fingerprints: { title: storedFor(title) }, report() {} });
  disposers.push(() => resolver.dispose());
  title.id = "new-title";
  const broken = spec("title", ["#title", ".previous-title"]);
  let changes = 0;
  disposers.push(resolver.onChange("title", () => changes++));
  expect(resolver.resolve(broken)).toEqual([]);
  await pause(400);
  expect(changes).toBe(1);
  expect(resolver.resolve(broken)[0]?.matchedBy).toBe("healed");
  title.remove();
  resolver.resolve(broken);
  history.pushState({}, "", "/watch?v=second");
  await pause();
  expect(resolver.resolve(spec())).toEqual([]);
  expect(changes).toBe(1);
});

test("fingerprinting bounds text collection without reading layout-dependent innerText", () => {
  const title = document.querySelector("h1")!;
  Object.defineProperty(title, "innerText", { get() { throw new Error("layout read"); } });
  title.append(...Array.from({ length: 1000 }, () => document.createTextNode("x".repeat(1000))));
  expect(fingerprintOf(title).name!.length).toBeLessThanOrEqual(200);
});

test("role queries keep native and explicit roles, exclude metadata, and reset regex state", () => {
  document.head.innerHTML = '<meta role="button" aria-label="Run">';
  document.body.innerHTML = '<button aria-label="Run"></button><input type="submit" aria-label="Run"><div role="button" aria-label="Run"></div><script role="button" aria-label="Run"></script>';
  expect(querySelectorAllRiff("role=button[name=/Run/g]", document).map((el) => el.localName)).toEqual(["button", "input", "div"]);
  expect(querySelectorAllRiff("meta[role=button]", document).length).toBe(1);
});
