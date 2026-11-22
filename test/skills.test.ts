import { expect, test } from "bun:test";
import { parseSkill, SKILL_DOCS, SKILLS, systemPrompt } from "../src/agent/prompt/index.ts";

test("every skill has a name matching its file and a one-line description", () => {
  expect(SKILLS.map((s) => s.name).sort()).toEqual(["design", "explore", "lifecycle", "native-design", "packages", "repairs", "testing", "themes"]);
  for (const s of SKILLS) {
    expect(s.description.length).toBeGreaterThan(40);
    expect(s.description.length).toBeLessThan(400);
    expect(s.body.startsWith("# ")).toBe(true);
  }
  expect(SKILL_DOCS).toContain("skills/explore.md");
});

test("skill links point at skills that exist", () => {
  const names = new Set(SKILLS.map((s) => s.name));
  for (const s of SKILLS) for (const [, name] of s.body.matchAll(/\/docs\/skills\/([a-z-]+)\.md/g)) expect(names.has(name!)).toBe(true);
});

test("build prompts list the skills; repair prompts inline the repair playbook", () => {
  const build = systemPrompt("build");
  expect(build).not.toContain("{{");
  expect(build).toContain("/docs/skills/themes.md");
  expect(build).not.toContain("/docs/skills/repairs.md");
  expect(build).not.toContain("# Repairing a tweak");
  expect(systemPrompt("repair")).toContain("# Repairing a tweak");
});

test("parseSkill rejects a file without its header", () => {
  expect(() => parseSkill("# no header")).toThrow();
});
