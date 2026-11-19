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
