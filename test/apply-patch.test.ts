import { expect, test } from "bun:test";
import { PatchError, applyPatch, parsePatch, seekSequence } from "../src/agent/apply-patch.ts";
import { memoryVfs } from "../src/agent/vfs.ts";

const patch = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;

test("add, update with context, and delete in one patch", () => {
  const vfs = memoryVfs({ "/t/a.js": "const a = 1;\nconst b = 2;\nconst c = 3;\n", "/t/old.js": "x\n" });
  const r = applyPatch(
    vfs,
    patch(`*** Add File: /t/new.js
+hello
+world
*** Update File: /t/a.js
@@
 const a = 1;
-const b = 2;
+const b = 20;
 const c = 3;
*** Delete File: /t/old.js`),
  );
  expect(r).toEqual({ added: ["/t/new.js"], updated: ["/t/a.js"], deleted: ["/t/old.js"], moved: [] });
  expect(vfs.read("/t/new.js")).toBe("hello\nworld\n");
  expect(vfs.read("/t/a.js")).toBe("const a = 1;\nconst b = 20;\nconst c = 3;\n");
  expect(vfs.read("/t/old.js")).toBeUndefined();
});

test("@@ anchor disambiguates repeated context", () => {
  const vfs = memoryVfs({ "/f.js": "function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n" });
  applyPatch(vfs, patch(`*** Update File: /f.js\n@@ function b() {\n-  return 1;\n+  return 2;`));
  expect(vfs.read("/f.js")).toBe("function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n");
});

test("multiple hunks apply in order", () => {
  const vfs = memoryVfs({ "/f.js": "a\nb\nc\nd\ne\n" });
  applyPatch(vfs, patch(`*** Update File: /f.js\n@@\n-a\n+A\n@@\n d\n-e\n+E`));
  expect(vfs.read("/f.js")).toBe("A\nb\nc\nd\nE\n");
});

test("whitespace-tolerant matching like Codex seek_sequence", () => {
  expect(seekSequence(["  foo  ", "bar"], ["foo", "bar"], 0, false)).toBe(0);
  expect(seekSequence(["x", "foo   "], ["foo"], 0, false)).toBe(1);
  expect(seekSequence(["a", "b"], ["c"], 0, false)).toBe(-1);
});

test("End of File anchors the hunk at the end", () => {
  const vfs = memoryVfs({ "/f.js": "x\ny\nx\n" });
  applyPatch(vfs, patch(`*** Update File: /f.js\n@@\n-x\n+z\n*** End of File`));
  expect(vfs.read("/f.js")).toBe("x\ny\nz\n");
});

test("move renames with edits", () => {
  const vfs = memoryVfs({ "/a.js": "1\n" });
  const r = applyPatch(vfs, patch(`*** Update File: /a.js\n*** Move to: /b.js\n@@\n-1\n+2`));
  expect(r.moved).toEqual([{ from: "/a.js", to: "/b.js" }]);
  expect(vfs.read("/a.js")).toBeUndefined();
  expect(vfs.read("/b.js")).toBe("2\n");
});

test("all-or-nothing: a failing hunk writes nothing", () => {
  const vfs = memoryVfs({ "/a.js": "1\n", "/b.js": "2\n" });
  expect(() => applyPatch(vfs, patch(`*** Update File: /a.js\n@@\n-1\n+one\n*** Update File: /b.js\n@@\n-nope\n+x`))).toThrow(PatchError);
  expect(vfs.read("/a.js")).toBe("1\n");
});

test("helpful errors", () => {
  const vfs = memoryVfs({ "/docs/runtime.d.ts": "x\n", "/a.js": "1\n" });
  expect(() => parsePatch("*** Update File: /a.js")).toThrow("must start with");
  expect(() => applyPatch(vfs, patch(`*** Add File: /a.js\n+x`))).toThrow("already exists");
  expect(() => applyPatch(vfs, patch(`*** Update File: /missing.js\n@@\n-1\n+2`))).toThrow("does not exist");
  expect(() => applyPatch(vfs, patch(`*** Update File: /docs/runtime.d.ts\n@@\n-x\n+y`))).toThrow("read-only");
  expect(() => applyPatch(vfs, patch(`*** Add File: relative.js\n+x`))).toThrow("absolute");
  expect(() => applyPatch(vfs, patch(`*** Update File: /a.js\n@@\n-2\n+3`))).toThrow("could not find");
  expect(() => applyPatch(vfs, patch(`*** Add File: /c.js\nno plus`))).toThrow('must start with "+"');
});

test("tolerates CRLF and surrounding blank lines", () => {
  const vfs = memoryVfs({});
  applyPatch(vfs, `\n\r\n*** Begin Patch\r\n*** Add File: /x.js\r\n+ok\r\n*** End Patch\r\n\n`);
  expect(vfs.read("/x.js")).toBe("ok\n");
});

test("edits get checker and manifest feedback", async () => {
  const { lintAfterEdit } = await import("../src/agent/tools.ts");
  const vfs = memoryVfs({ "/tweaks/t/manifest.json": JSON.stringify({ capabilities: ["dom.read"] }), "/tweaks/t/tweak.js": "act('x'); fetch('/');" });
  const notes = lintAfterEdit(vfs, ["/tweaks/t/tweak.js", "/tweaks/t/manifest.json"]);
  expect(notes).toContain('`act` requires the "input" capability');
  expect(notes).toContain("`fetch` is not available in tweaks");
  expect(notes).toContain("/tweaks/t/manifest.json:");
  expect(lintAfterEdit(memoryVfs({ "/tweaks/t/tweak.js": "log(1);" }), ["/tweaks/t/tweak.js"])).toBe("");
});
