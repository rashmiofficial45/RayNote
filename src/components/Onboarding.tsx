import { updateGlass } from "./updateGlass";
import { useState } from "react";
import { ArrowRight, Check, ChevronLeft, Plus, Camera, Command, Folder, ListChecks, Terminal, CalendarDays, Pencil, PanelsTopLeft } from "lucide-react";
import { getCommandHotkey, splitHotkeyToKeys, useCommandsConfig } from "../lib/commandsConfig";
import "./Onboarding.css";

export function WelcomeIcons() {
  return (
    <div className="welcome-icons" aria-hidden="true">
      <span><CalendarDays /></span>
      <span><Command /></span>
      <span><Camera /></span>
      <div className="welcome-logo">
        <small>yours
          <svg viewBox="0 0 40 26" fill="none" stroke="#4985fb" strokeWidth="2.5" strokeLinecap="round">
            <path d="M2 5Q28 -3 34 22M25 17L34 23L38 13" />
          </svg>
        </small>
        <img src="/app-icon.png" alt="" draggable={false} />
      </div>
      <span><Terminal /></span>
      <span><ListChecks /></span>
      <span><Folder /></span>
    </div>
  );
}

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
      title: <>Meet RayNote.<br /><span>Your <mark><Pencil aria-hidden="true" />notes</mark> float<br />above <mark><PanelsTopLeft aria-hidden="true" />any app</mark>.</span></>,
      description: "Write without switching windows. Your notes save automatically on this Mac.",
      art: <WelcomeIcons />,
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
        <button type="button" role="checkbox" aria-checked={checked} {...updateGlass} className="tour-example"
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
    <section className="tour" aria-label="Welcome to RayNote">
      <div className="tour-inner">
        <div className="tour-scene">
          <div className="tour-art" key={step}>{page.art}</div>
          <div className="tour-progress" role="img" aria-label={`Step ${step + 1} of ${pages.length}`}>
            {pages.map((_, i) => <span key={i} data-current={i === step} />)}
          </div>
        </div>
        <div className="tour-copy" aria-live="polite" aria-atomic="true">
          <h1 key={step}>{page.title}</h1>
          <p>{page.description}</p>
        </div>
        <button {...updateGlass} className="tour-primary" type="button" onClick={advance} disabled={creating}>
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
