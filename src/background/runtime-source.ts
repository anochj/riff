/**
 * runtime.js as text, for scripts registered with chrome.userScripts.
 *
 * Registered scripts must carry the runtime as `code`, never `{ file: "runtime.js" }`: Chrome injects
 * a registered *file* once per frame per extension, whatever the world. With several scripts on one
 * page the first got the runtime and the others' worlds stayed empty (seen on Chrome 141–157).
 * Inline code is not de-duplicated, and neither is chrome.userScripts.execute, which may use the file.
 */
export async function runtimeSource(): Promise<string> {
  const r = await fetch(chrome.runtime.getURL("runtime.js"));
  if (!r.ok) throw new Error("runtime.js is missing from this build of Riff");
  return r.text();
}

/** The `js` of a registered user-script-world script: the runtime, then the wrapped body. */
export const runtimeThen = (runtime: string, body: string): chrome.userScripts.ScriptSource[] => [{ code: runtime }, { code: body }];
