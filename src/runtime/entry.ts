/**
 * runtime.js entry. SES may initialize only once per world (Codex review): probes and shared worlds
 * inject runtime.js again into a world that is already locked down, and re-running the SES shim
 * against frozen intrinsics throws. The runtime itself is safe to re-run (it re-defines __riff).
 */
import "./index.ts";

declare const require: (id: string) => unknown;
if (typeof (globalThis as { lockdown?: unknown }).lockdown !== "function") require("ses");
