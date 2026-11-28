/**
 * The message box: text, attachments behind "+", the model pill, and the orange send arrow. While
 * Riff works and the box is empty, the arrow becomes Stop; typing turns it back into Send (a note to Riff).
 */
import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { imageAttachment, pickOnPage, plainError, readFile, screenshot, type DraftAttachment, type Site } from "./data.ts";
import { choiceLabel, hasChoice } from "../shared/model-choice.ts";
import { Icon } from "./icons.tsx";
import { ModelMenu, type ModelPicker } from "./model-menu.tsx";

export interface ComposerProps {
  value: string;
  onChange(value: string): void;
  attachments: DraftAttachment[];
  onAttachments(list: DraftAttachment[]): void;
  onSend(): void;
  /** Given while a job can be stopped: shows Stop in place of Send when there's nothing to send. */
  onStop?(): void;
  placeholder: string;
  site?: Site;
  onError(message: string): void;
  autoFocus?: boolean;
  /** Which model Riff uses; the pill only shows when the plan offers a choice. */
  picker?: ModelPicker;
}

export function Composer({ value, onChange, attachments, onAttachments, onSend, onStop, placeholder, site, onError, autoFocus, picker }: ComposerProps) {
  const [menu, setMenuState] = useState<"add" | "model" | null>(null);
  const setMenu = (open: false | "add" | "model") => setMenuState(open || null);
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const latest = useRef(attachments);
  latest.current = attachments;

  useEffect(() => {
    if (autoFocus) input.current?.focus();
  }, [autoFocus]);

  // Grow with the text, up to a few lines.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  }, [value]);

  // Close the menu on an outside click or Escape.
  useEffect(() => {
    if (!menu) return;
    const away = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenu(false);
      input.current?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);

  const add = (a: DraftAttachment) => onAttachments([...latest.current, a]);
  const attempt = (fn: () => Promise<void>) => fn().catch((e: unknown) => onError(plainError(e)));

  const takeScreenshot = () => {
    setMenu(false);
    if (!site) return onError("Open a website to take a screenshot of it.");
    // Ask for the site inside the click, so Chrome treats it as the person's gesture.
    const granted = chrome.permissions.request({ origins: [`${site.origin}/*`] });
    void attempt(async () => {
      if (!(await granted)) throw new Error(`Riff needs access to ${site.host} to see it.`);
      add(await screenshot(site));
    });
  };

  const pick = () => {
    setMenu(false);
    if (!site) return onError("Open a website to pick something on it.");
    const granted = chrome.permissions.request({ origins: [`${site.origin}/*`] });
    void attempt(async () => {
      if (!(await granted)) throw new Error(`Riff needs access to ${site.host} to see it.`);
      const picked = await pickOnPage(site);
      if (picked) add(picked);
      input.current?.focus();
    });
  };

  const choosePhoto = () => {
    setMenu(false);
    file.current?.click();
  };

  const onFiles = (files: FileList | null) =>
    void attempt(async () => {
      for (const f of [...(files ?? [])].filter((f) => f.type.startsWith("image/")).slice(0, 4)) add(await imageAttachment(await readFile(f), f.name));
      if (file.current) file.current.value = "";
    });

  const onPaste = (e: ClipboardEvent) => {
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    e.preventDefault();
    void attempt(async () => {
      for (const f of images.slice(0, 4)) add(await imageAttachment(await readFile(f), "Pasted image"));
    });
  };

  const canSend = value.trim().length > 0;
  const showStop = Boolean(onStop) && !canSend && attachments.length === 0;

  return (
    <div className="field" ref={wrap}>
      {attachments.length > 0 && (
        <div className="thumbs">
          {attachments.map((a) => (
            <span className="thumb" key={a.id}>
              {a.kind === "image" ? <img className="shot" src={a.thumb} alt="" /> : <span className="picked" aria-hidden="true"><Icon.pick size={14} /></span>}
              <span className="thumb-label">{a.kind === "image" ? a.name : a.label}</span>
              <button className="x" aria-label={`Remove ${a.kind === "image" ? a.name : a.label}`} onClick={() => onAttachments(attachments.filter((x) => x.id !== a.id))}>
                <Icon.close />
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={input}
        className="input"
        rows={1}
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onPaste={onPaste}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (canSend) onSend();
          }
        }}
      />
      <div className="frow">
        <div className="fl">
          <button className={`add${menu === "add" ? " on" : ""}`} aria-label="Add a photo or pick something on the page" aria-expanded={menu === "add"} onClick={() => setMenu(menu === "add" ? false : "add")}>
            <Icon.plus />
          </button>
          {picker && hasChoice(picker.models) && (
            <button className={`mpill${menu === "model" ? " on" : ""}`} aria-label={`Model: ${choiceLabel(picker.models, picker.choice)}`} aria-haspopup="menu" aria-expanded={menu === "model"} onClick={() => setMenu(menu === "model" ? false : "model")}>
              <span className="mpill-l">{choiceLabel(picker.models, picker.choice)}</span>
              <Icon.down />
            </button>
          )}
        </div>
        {showStop ? (
          <button className="send stop" aria-label="Stop" title="Stop" onClick={onStop}>
            <Icon.stop />
          </button>
        ) : (
          <button className="send" aria-label="Send" disabled={!canSend} onClick={onSend}>
            <Icon.send />
          </button>
        )}
      </div>
      {menu === "model" && picker && (
        <ModelMenu
          models={picker.models}
          choice={picker.choice}
          onChoose={(choice) => {
            picker.onChoose(choice);
            setMenu(false);
            input.current?.focus();
          }}
        />
      )}
      {menu === "add" && (
        <div className="menu up" role="menu">
          <button className="mi" role="menuitem" onClick={takeScreenshot}><Icon.camera />Screenshot this page</button>
          <button className="mi" role="menuitem" onClick={choosePhoto}><Icon.photo />Choose a photo</button>
          <button className="mi" role="menuitem" onClick={pick}><Icon.pick />Pick something on the page</button>
        </div>
      )}
      <input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => onFiles(e.target.files)} />
    </div>
  );
}
