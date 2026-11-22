/**
 * "About this tweak" in a tweak's conversation (docs/RUNTIME_EXPANSION.md §10): what it can do
 * beyond the page, the person's settings for it, its own page, and site access for the services
 * it calls.
 */
import { useEffect, useState } from "react";
import type { SettingSpec } from "../shared/manifest.ts";
import { call } from "../shared/rpc.ts";
import { plainError } from "./data.ts";

export function TweakAbout({ id, onError, onClose }: { id: string; onError(message: string): void; onClose(): void }) {
  const [info, setInfo] = useState<{ specs: SettingSpec[]; values: Record<string, unknown>; disclosures: string[]; hasPage: boolean; origins: string[] }>();
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [saved, setSaved] = useState(false);
  const [access, setAccess] = useState<boolean | undefined>();

  useEffect(() => {
    void call("tweaks.settings", { id }).then(
      async (r) => {
        setInfo(r);
        // A choice without a saved value or default shows its first option, so it saves as that.
        setValues(Object.fromEntries(r.specs.map((s) => [s.id, s.type === "secret" ? "" : s.type === "choice" && (r.values[s.id] === null || r.values[s.id] === undefined) ? (s.options?.[0] ?? "") : r.values[s.id]])));
        if (r.origins.length) setAccess(await chrome.permissions.contains({ origins: r.origins }));
      },
      (e: unknown) => onError(plainError(e)),
    );
  }, [id]);

  if (!info) return null;
  const save = async () => {
    // Empty secret fields mean "keep the saved key".
    const out = Object.fromEntries(Object.entries(values).filter(([k, v]) => info.specs.find((s) => s.id === k)?.type !== "secret" || v !== ""));
    try {
      await call("tweaks.saveSettings", { id, values: out });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e) {
      onError(plainError(e));
    }
  };
  const allow = async () => {
    // A user gesture in the panel: Chrome only grants host access from here.
    setAccess(await chrome.permissions.request({ origins: info.origins }));
  };

  return (
    <div className="about">
      <div className="about-head">
        <b>About this tweak</b>
        <button className="link small" onClick={onClose}>Close</button>
      </div>
      {info.disclosures.length > 0 ? (
        <ul className="about-list">
          {info.disclosures.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      ) : (
        <p className="about-muted">It only changes this site's pages.</p>
      )}
      {info.origins.length > 0 && access === false && (
        <p className="about-muted">
          It needs access to {[...new Set(info.origins.map((o) => o.replace(/^(\*|https?):\/\//, "").replace(/\/.*$/, "")))].join(", ")}.{" "}
          <button className="link koi" onClick={() => void allow()}>Allow</button>
        </p>
      )}
      {info.hasPage && (
        <p>
          <button className="link koi" onClick={() => void call("tweaks.openPage", { id }).catch((e: unknown) => onError(plainError(e)))}>Open its page</button>
        </p>
      )}
      {info.specs.length > 0 && (
        <form
          className="about-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {info.specs.map((s) => (
            <label key={s.id} className="about-field">
              <span>{s.label}</span>
              {s.type === "boolean" ? (
                <input type="checkbox" checked={Boolean(values[s.id])} onChange={(e) => setValues({ ...values, [s.id]: e.target.checked })} />
              ) : s.type === "choice" ? (
                <select value={String(values[s.id] ?? "")} onChange={(e) => setValues({ ...values, [s.id]: e.target.value })}>
                  {(s.options ?? []).map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              ) : (
                <input
                  type={s.type === "number" ? "number" : s.type === "secret" ? "password" : "text"}
                  value={String(values[s.id] ?? "")}
                  placeholder={s.type === "secret" ? (info.values[s.id] ? "Saved — type to replace" : "Paste the key") : ""}
                  onChange={(e) => setValues({ ...values, [s.id]: e.target.value })}
                />
              )}
            </label>
          ))}
          <div className="acts">
            <button className="link koi" type="submit">Save</button>
            {saved && <span className="about-muted">Saved. It applies next time the page loads.</span>}
          </div>
        </form>
      )}
    </div>
  );
}
