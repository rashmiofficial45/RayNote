import { useState } from "react";
import { ArrowRight, Check, ChevronLeft, Plus } from "lucide-react";
import { getCommandHotkey, splitHotkeyToKeys, useCommandsConfig } from "../lib/commandsConfig";
import "./Onboarding.css";

export function Onboarding({ onCreate, onSkip }: { onCreate: () => void; onSkip: () => void }) {
  const [step, setStep] = useState(0);
  const [checked, setChecked] = useState(false);
  const [creating, setCreating] = useState(false);
  const commands = useCommandsConfig();
  const toggle = getCommandHotkey(commands, "toggle");
  const browse = getCommandHotkey(commands, "browse");
  const shortcut = toggle.enabled && toggle.hotkey;
  const pages = [
    {
      title: "Hello, RayNote.",
      description: "Jot down a thought without leaving your work. RayNote saves your notes automatically on this Mac.",
      art: <img src="/app-icon.png" alt="" width="112" height="112" />,
    },
    {
      title: "Always within reach",
      description: shortcut
        ? "Press this shortcut to bring RayNote over your current app. Press it again to hide the window."
        : "Set a shortcut in Settings → Commands to show or hide RayNote over your current app.",
      art: shortcut ? (
        <div className="tour-keys" aria-label={shortcut}>
          {splitHotkeyToKeys(shortcut).map((key, index) => <kbd key={index}>{key}</kbd>)}
        </div>
      ) : <img src="/app-icon.png" alt="" width="96" height="96" />,
    },
    {
      title: "Make it a checklist",
      description: <>Type <kbd>/</kbd> on a new line to add a checklist, heading or table.
        {browse.enabled && browse.hotkey && <> Find your notes later with <kbd>{browse.hotkey}</kbd>.</>}</>,
      art: (
        <button type="button" role="checkbox" aria-checked={checked} className="tour-example"
          onClick={() => setChecked(!checked)}>
          <span>{checked && <Check size={15} strokeWidth={3} />}</span>
          Try my first checklist
        </button>
      ),
    },
  ];
  const last = step === pages.length - 1;
  const page = pages[step];

  async function advance() {
    if (!last) return setStep(step + 1);
    setCreating(true);
    try {
      await onCreate();
    } finally {
      setCreating(false);
    }
  }

  return (
    <section className="tour" aria-label="Welcome to RayNote"
      onPointerMove={event => {
        const control = (event.target as Element).closest<HTMLElement>(".tour-primary, .tour-example");
        if (!control || event.pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const bounds = control.getBoundingClientRect();
        control.style.setProperty("--light-x", `${event.clientX - bounds.left}px`);
      }}
    >
      <div className="tour-inner">
        <div className="tour-scene">
          <svg aria-hidden="true" viewBox="0 0 440 180" preserveAspectRatio="none">
            <path fill="#43645b" d="M0 114Q88 81 198 143C275 174 343 71 440 93V180H0Z" />
            <path fill="#28483e" d="M0 95C114 146 224 191 440 113V180H0Z" />
            <path fill="#132f2a" d="M0 148Q193 203 440 132V180H0Z" />
          </svg>
          <div className="tour-art" key={step}>{page.art}</div>
          <div className="tour-progress" role="img" aria-label={`Step ${step + 1} of ${pages.length}`}>
            {pages.map(({ title }, i) => <span key={title} data-current={i === step} />)}
          </div>
        </div>
        <div className="tour-copy" aria-live="polite" aria-atomic="true">
          <h1>{page.title}</h1>
          <p>{page.description}</p>
        </div>
        <button className="tour-primary" type="button" onClick={advance} disabled={creating}>
          {last && <Plus size={17} />}
          {last ? "Create your first note" : step ? "Continue" : "Get started"}
          {!last && <ArrowRight size={16} />}
        </button>
        <div className="tour-nav">
          {step > 0 && <button type="button" onClick={() => setStep(step - 1)}><ChevronLeft size={15} />Back</button>}
          {!last && <button type="button" onClick={onSkip}>Skip tour</button>}
        </div>
      </div>
    </section>
  );
}
