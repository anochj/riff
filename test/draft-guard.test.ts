import { expect, test } from "bun:test";
import { guardForMarker } from "../src/background/registry.ts";

// E2E M2: Chrome ignores includeGlobs for chrome.userScripts, so a draft registered for the job's
// origin ran in the person's own tabs. The registered code must check the marker itself.
const run = (search: string) => {
  let ran = false;
  const code = guardForMarker("ran();", "riff-test", "abc123");
  new Function("location", "ran", code)({ search }, () => (ran = true));
  return ran;
};

test("the guarded draft runs only with this job's marker", () => {
  expect(run("?riff-test=abc123")).toBe(true);
  expect(run("?x=1&riff-test=abc123&y=2")).toBe(true);
  expect(run("")).toBe(false);
  expect(run("?riff-test=other")).toBe(false);
  expect(run("?riff-test=abc1234")).toBe(false);
  expect(run("?q=riff-test%3Dabc123")).toBe(false);
});

test("marker values are embedded as JSON, not spliced into code", () => {
  expect(() => guardForMarker("x", "riff-test", '"); evil(); ("')).not.toThrow();
  expect(guardForMarker("x", "riff-test", '"); evil(); ("')).not.toContain('"); evil(); ("');
});
