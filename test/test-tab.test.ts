import { expect, test } from "bun:test";
import { parse } from "acorn";
import { CHILD_POST, GUARD_PROBE, INPUT_FIXTURE, THROTTLE_PROBE, mediaProbe } from "../src/background/testtab-self-test.ts";
import { allowKey, guardDecision, isBlank, pausedBody, sha256 } from "../src/background/test-tab.ts";

test("guard passes safe methods and blocks the rest unless that exact request was approved", async () => {
  const url = "https://example.com/graphql";
  const approved = await sha256('{"query":"{ me { name } }"}');
  const mutation = await sha256('{"query":"mutation { deleteAccount }"}');
  const allow = new Set([allowKey("POST", url, approved)]);
  expect(guardDecision("GET", url, undefined, allow)).toBe("continued");
  expect(guardDecision("head", url, undefined, allow)).toBe("continued");
  expect(guardDecision("OPTIONS", url, undefined, allow)).toBe("continued");
  expect(guardDecision("DELETE", url, undefined, allow)).toBe("blocked");
  expect(guardDecision("post", url, approved, allow)).toBe("allowed");
  // Same method and URL, different body: the approval must not transfer.
  expect(guardDecision("POST", url, mutation, allow)).toBe("blocked");
  expect(guardDecision("POST", url, undefined, allow)).toBe("blocked");
});

test("paused request bodies", () => {
  expect(pausedBody({ postData: "a=1" })).toBe("a=1");
  expect(pausedBody({ postDataEntries: [{ bytes: "YQ==" }, { bytes: "Yg==" }] })).toBe("YQ==Yg==");
  expect(pausedBody({ hasPostData: true })).toBe("<unavailable>");
  expect(pausedBody({})).toBeUndefined();
});

test("blank detection", () => {
  const flat = new Uint8ClampedArray(4 * 1000).fill(255);
  expect(isBlank(flat)).toBe(true);
  const varied = flat.slice();
  varied[4 * 97 * 3] = 0;
  expect(isBlank(varied)).toBe(false);
  expect(isBlank(new Uint8ClampedArray(0))).toBe(true);
});

test("page scripts parse", () => {
  for (const code of [THROTTLE_PROBE, INPUT_FIXTURE, GUARD_PROBE, CHILD_POST, mediaProbe(true), mediaProbe(false), mediaProbe(true, true)]) {
    expect(() => parse(code, { ecmaVersion: "latest" })).not.toThrow();
  }
  expect(mediaProbe(true)).toContain("audio.muted = true");
});

test("test-tab URLs carry a per-job marker that ordinary tabs never have", async () => {
  const { hasMarker, markUrl, TEST_MARKER } = await import("../src/background/pages.ts");
  const job = "0b7f3c1e-8d2a-4f6b-9c3d-2e1f0a9b8c7d";
  const marked = markUrl("https://hianime.to/watch/x?ep=3#t=1", job);
  expect(new URL(marked).searchParams.get(TEST_MARKER)).toBe("0b7f3c1e8d2a4f6b");
  expect(new URL(marked).searchParams.get("ep")).toBe("3");
  expect(new URL(marked).hash).toBe("#t=1");
  expect(hasMarker(marked, job)).toBe(true);
  expect(hasMarker("https://hianime.to/watch/x?ep=3", job)).toBe(false);
  expect(hasMarker(markUrl(marked, job), job)).toBe(true); // idempotent
  expect(markUrl(marked, job)).toBe(marked);
});

test("screenshot zoom: padded, clamped to the viewport, enlarged to fit", async () => {
  const { quadsBox, zoomClip } = await import("../src/background/test-tab.ts");
  const vp = { width: 1280, height: 800 };
  // An inline element over two lines: the box covers both quads.
  expect(quadsBox([[10, 20, 60, 20, 60, 40, 10, 40], [0, 40, 30, 40, 30, 60, 0, 60]])).toEqual({ x: 0, y: 20, width: 60, height: 40 });
  expect(quadsBox([])).toBeNull();
  expect(quadsBox([[1, 2, 3]])).toBeNull();
  // A small badge: 16px padding, capped at 4×.
  expect(zoomClip({ x: 100, y: 100, width: 40, height: 16 }, vp, 16)).toEqual({ clip: { x: 84, y: 84, width: 72, height: 48 }, scale: 4, cropped: false });
  // A wide toolbar: the scale fills about 1280 px across, in quarter steps.
  expect(zoomClip({ x: 0, y: 0, width: 600, height: 50 }, vp)).toEqual({ clip: { x: 0, y: 0, width: 600, height: 50 }, scale: 2, cropped: false });
  expect(zoomClip({ x: 0, y: 0, width: 500, height: 50 }, vp)!.scale).toBe(2.5);
  // Bigger than a screenshot: never shrunk.
  expect(zoomClip({ x: 0, y: 0, width: 1280, height: 800 }, vp)!.scale).toBe(1);
  // Partly off screen: cropped to what is visible, and says so.
  expect(zoomClip({ x: 1200, y: 700, width: 200, height: 200 }, vp)).toEqual({ clip: { x: 1200, y: 700, width: 80, height: 100 }, scale: 4, cropped: true });
  // Nothing visible, empty, or not numbers.
  expect(zoomClip({ x: 2000, y: 0, width: 50, height: 50 }, vp)).toBeNull();
  expect(zoomClip({ x: 0, y: 0, width: 0, height: 10 }, vp)).toBeNull();
  expect(zoomClip({ x: Number.NaN, y: 0, width: 10, height: 10 }, vp)).toBeNull();
});
