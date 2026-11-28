/**
 * The model picker: Auto (recommended) and the plan's top few models by name. It opens up from the
 * pill in the message box; Settings shows the same choices as a list.
 */
import { useEffect, useRef, type KeyboardEvent } from "react";
import type { ListedModel } from "../auth/openai.ts";
import { modelOptions } from "../shared/model-choice.ts";
import { Icon } from "./icons.tsx";

export interface ModelPicker {
  models: ListedModel[];
  choice: string;
  onChoose(choice: string): void;
}

export function ModelMenu({ models, choice, onChoose }: ModelPicker) {
  const list = useRef<HTMLDivElement>(null);
  const rows = () => [...(list.current?.querySelectorAll<HTMLButtonElement>(".mchoice") ?? [])];

  // Start on the current choice, so the keyboard picks up where the person is.
  useEffect(() => {
    rows().find((r) => r.getAttribute("aria-checked") === "true")?.focus({ preventScroll: true });
  }, []);

  // Up and down move between choices, like a list.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    all[(at + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
  };

  return (
    <div className="menu up models" role="menu" aria-label="Model" ref={list} onKeyDown={onKey}>
      {modelOptions(models, choice).map((o) => (
        <button key={o.id} className="choice mchoice" role="menuitemradio" aria-checked={o.id === choice} onClick={() => onChoose(o.id)}>
          <span className="choice-text">
            <span className="choice-l">
              {o.label}
              {o.recommended && <span className="choice-rec">Recommended</span>}
            </span>
            {o.detail && <span className="choice-d">{o.detail}</span>}
          </span>
          <span className="choice-go">{o.id === choice && <Icon.check />}</span>
        </button>
      ))}
    </div>
  );
}
