import { runtimeIndex } from "../../shared/runtime-api.ts";
import template from "./system.md" with { type: "text" };

export type JobKind = "build" | "refine" | "repair";

const JOB_PREAMBLE: Record<JobKind, string> = {
  build: "This run: build a new tweak for the request below.",
  refine: "This run: change the existing tweak to satisfy the follow-up request. Keep everything else working; its existing tests must still pass.",
  repair:
    "This run: the tweak below stopped working because the site changed. Fix it so the ORIGINAL intent works again. " +
    "Keep the same or fewer capabilities and the same sites. Its tests may only change selectors, never drop assertions. " +
    "No person is watching; do not ask questions.",
};

export function systemPrompt(kind: JobKind): string {
  return `${template.replace("{{RUNTIME_INDEX}}", runtimeIndex())}\n\n# This job\n${JOB_PREAMBLE[kind]}`;
}
