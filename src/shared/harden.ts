/**
 * Freeze the standard built-ins and their prototypes so untrusted code in the same realm can't
 * poison them (M1 review: tests.js could replace Promise.race and fake a pass). A light "lockdown".
 */
export function hardenIntrinsics(): void {
  const g = globalThis as Record<string, unknown>;
  const names = [
    "Object", "Function", "Array", "Promise", "JSON", "Math", "Date", "Number", "String", "Boolean", "Symbol",
    "Map", "Set", "WeakMap", "WeakSet", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
    "Intl", "Reflect", "ArrayBuffer", "DataView", "Uint8Array", "Int8Array", "Uint16Array", "Int16Array", "Uint32Array",
    "Int32Array", "Float32Array", "Float64Array", "BigInt", "Proxy", "Atomics",
  ];
  const freeze = (v: unknown) => {
    if ((typeof v === "object" && v !== null) || typeof v === "function") Object.freeze(v);
  };
  for (const name of names) {
    const v = g[name] as { prototype?: unknown } | undefined;
    freeze(v);
    if (v && typeof v === "function") freeze(v.prototype);
    // Also pin the global binding, so `Promise = Fake` can't swap it out (M1 review).
    try {
      Object.defineProperty(globalThis, name, { value: v, writable: false, configurable: false });
    } catch {}
  }
  // Intrinsics without global names.
  for (const f of [async function () {}, function* () {}, async function* () {}, () => {}]) {
    freeze(Object.getPrototypeOf(f));
    freeze(Object.getPrototypeOf(f).prototype);
  }
  freeze(Object.getPrototypeOf([][Symbol.iterator]()));
  freeze(Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())));
}
