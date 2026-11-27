import { PACKAGE_NAMES, packageIndex } from "../../shared/packages.ts";
import { runtimeIndex } from "../../shared/runtime-api.ts";
import design from "../docs/skills/design.md" with { type: "text" };
import explore from "../docs/skills/explore.md" with { type: "text" };
import lifecycle from "../docs/skills/lifecycle.md" with { type: "text" };
import nativeDesign from "../docs/skills/native-design.md" with { type: "text" };
import packages from "../docs/skills/packages.md" with { type: "text" };
import repairs from "../docs/skills/repairs.md" with { type: "text" };
import testing from "../docs/skills/testing.md" with { type: "text" };
import themes from "../docs/skills/themes.md" with { type: "text" };
import template from "./system.md" with { type: "text" };

export type JobKind = "build" | "refine" | "repair";

export interface Skill {
  name: string;
  description: string;
  body: string;
}

/** Skill files start with `---\nname: …\ndescription: …\n---`. */
export function parseSkill(text: string): Skill {
  const m = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(text);
  if (!m) throw new Error("skill file is missing its name/description header");
  return { name: m[1]!.trim(), description: m[2]!.trim(), body: text.slice(m[0].length).trim() };
}

export const SKILLS: Skill[] = [explore, lifecycle, testing, design, nativeDesign, themes, packages, repairs].map(parseSkill);

/** Paths under docs/ that the agent host loads into the VFS (/docs/skills/<name>.md). */
export const SKILL_DOCS = SKILLS.map((s) => `skills/${s.name}.md`);

/** One page per package, loaded into the VFS the same way. */
export const PACKAGE_DOCS = PACKAGE_NAMES.map((name) => `packages/${name}.md`);

const REPAIR_SKILL = "repairs";

/** One line per skill; repairs is inlined into repair jobs instead of listed. */
export function skillsIndex(): string {
  return SKILLS.filter((s) => s.name !== REPAIR_SKILL)
    .map((s) => `- \`/docs/skills/${s.name}.md\`: ${s.description}`)
    .join("\n");
}

const JOB_PREAMBLE: Record<JobKind, string> = {
  build: "This run: build a new tweak for the request below.",
  refine:
    "This run: change the existing tweak to satisfy the follow-up request. Change only what the follow-up asks, with no extras. " +
    "Keep everything else working; its existing tests must still pass.",
  repair:
    "This run: the tweak below stopped working because the site changed. Fix it so the ORIGINAL intent works again, exactly as it was, with no extras. " +
    "Keep the same or fewer capabilities and the same sites. Its tests may only change selectors, never drop assertions. " +
    "No person is watching; do not ask questions.",
};

export function systemPrompt(kind: JobKind): string {
  const base = template.replace("{{RUNTIME_INDEX}}", runtimeIndex()).replace("{{SKILLS_INDEX}}", skillsIndex()).replace("{{PACKAGES_INDEX}}", packageIndex());
  const repair = kind === "repair" ? `\n\n${SKILLS.find((s) => s.name === REPAIR_SKILL)!.body}` : "";
  return `${base}\n\n# This job\n${JOB_PREAMBLE[kind]}${repair}`;
}
