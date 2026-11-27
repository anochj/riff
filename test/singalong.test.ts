/** The installable example runs through the checker and real SDK, without a live lyrics service. */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { checkTweakCode } from "../src/checker/index.ts";
import { validateManifest } from "../src/shared/manifest.ts";

const exported = await Bun.file(new URL("../examples/youtube-sing-along-lyrics.riff.json", import.meta.url)).json();
const tweak = exported.tweaks[0];
let riff: { boot(info: unknown, body: string): Promise<unknown>; dispose(): void };
const originalChrome = (globalThis as any).chrome;
let previousRiff: unknown, previousAllowNoSes: unknown;
const pause = (ms = 300) => new Promise((r) => setTimeout(r, ms));
beforeAll(async () => {
  previousRiff = (globalThis as any).__riff;
  previousAllowNoSes = (globalThis as any).__riffAllowNoSes;
  GlobalRegistrator.register({ url: "https://www.youtube.com/results?search_query=music" });
  (globalThis as any).__riffAllowNoSes = true;
  (globalThis as any).chrome = { runtime: { sendMessage: async (message: any) => {
    if (message.type === "riff.getFingerprints") return {};
    if (message.type === "riff.call" && message.op === "net") {
      const params = new URL(message.args.url).searchParams;
      return { ok: true, value: { body: [{ trackName: params.get("track_name"), artistName: params.get("artist_name"), syncedLyrics: "[00:00.00]First line\n[00:01.00]Second line\n[00:02.00]Third line\n[00:03.00]Fourth line\n[00:04.00]Fifth line\n[00:05.00]Sixth line" }] } };
    }
    return { ok: true };
  } } };
  await import(`../src/runtime/index.ts?${"singalong"}`);
  riff = (globalThis as any).__riff;
});
afterAll(async () => {
  riff.dispose(); (globalThis as any).chrome = originalChrome;
  (globalThis as any).__riff = previousRiff;
  (globalThis as any).__riffAllowNoSes = previousAllowNoSes;
  await GlobalRegistrator.unregister();
});

test("the updated export passes manifest and code checks", () => {
  expect(validateManifest(tweak.manifest)).toEqual([]);
  expect(checkTweakCode(tweak.code, { capabilities: tweak.manifest.capabilities })).toEqual([]);
  expect(checkTweakCode(tweak.tests, { capabilities: tweak.manifest.capabilities, mode: "tests" })).toEqual([]);
});

function watch(id: string, title: string) {
  history.pushState({}, "", "/watch?v=" + id);
  document.body.innerHTML = `<ytd-watch-flexy video-id="${id}"><div id="movie_player"><video class="html5-main-video"></video></div><div id="below"><ytd-watch-metadata video-id="${id}"><div id="title-row"><div id="title"><h1>${title}</h1></div></div><div id="channel-name">Artist</div></ytd-watch-metadata></div></ytd-watch-flexy>`;
}

test("search → video → another video → search keeps lyrics functional and releases discovery", async () => {
  document.body.innerHTML = '<main>Search results</main>';
  await riff.boot({ id: tweak.manifest.id, version: 3, manifest: tweak.manifest, token: "test" }, tweak.code);
  await pause();
  expect(document.querySelector("#riff-lyrics-toggle")).toBeNull();
  watch("first", "NewJeans - OMG (Official Music Video)");
  await pause(800);
  expect(document.querySelector("#riff-lyrics-song")?.textContent).toBe("OMG · NewJeans");
  expect(document.querySelectorAll(".riff-lyrics-line").length).toBe(6);
  const toggle = document.querySelector<HTMLButtonElement>("#riff-lyrics-toggle")!;
  toggle.click();
  expect(document.querySelector("#riff-singalong")!.hasAttribute("hidden")).toBe(true);
  toggle.click();
  expect(document.querySelector("#riff-singalong")!.hasAttribute("hidden")).toBe(false);
  const video = document.querySelector("video")!;
  video.currentTime = 2.5; video.dispatchEvent(new Event("timeupdate"));
  expect(document.querySelector('[aria-current="true"]')?.textContent).toBe("Third line");
  document.querySelector<HTMLButtonElement>("#riff-lyrics-all")!.click();
  expect(document.querySelectorAll(".riff-lyrics-line[hidden]").length).toBe(0);
  document.querySelector<HTMLButtonElement>("#riff-lyrics-all")!.click();
  expect(document.querySelectorAll(".riff-lyrics-line[hidden]").length).toBe(1);
  // YouTube also reuses its watch tree; test content changes without replacing the elements.
  history.pushState({}, "", "/watch?v=second");
  document.querySelector("ytd-watch-flexy")!.setAttribute("video-id", "second");
  document.querySelector("ytd-watch-metadata")!.setAttribute("video-id", "second");
  document.querySelector("h1")!.textContent = "Alec Benjamin - Jesus in LA (Official Music Video)";
  await pause(800);
  expect(document.querySelector("#riff-lyrics-song")?.textContent).toBe("Jesus in LA · Alec Benjamin");
  expect(document.querySelectorAll("#riff-singalong").length).toBe(1);
  history.pushState({}, "", "/results?search_query=music");
  await pause(650);
  expect(document.querySelector("#riff-singalong")).toBeNull();
  expect(document.querySelector("#riff-lyrics-toggle")).toBeNull();
  riff.dispose();
});
