import { SettingsNavigation } from "../components/SettingsNavigation";
import { useLayoutEffect, useRef, useState } from "react";
import { Command, Copy, Moon, Sun, Trash2 } from "lucide-react";
import { SoftwareUpdates } from "../components/SoftwareUpdates";
import { UpdateBanner, UpdateIndicator } from "../components/UpdateBanner";
import { WhatsNewDialog } from "../components/WhatsNew";
import { applyAccent, applyThemeMode, getStoredAccent } from "../lib/theme";
import "./updatePreview.css";

const VERSION = "0.1.6";
const notes = "Use headings in lists and choose H3 from the formatting toolbar.";
const choices = [
  { id: "available", label: "Available" },
  { id: "streaming", label: "Unknown size" },
  { id: "downloading", label: "Downloading" },
  { id: "verifying", label: "Verifying" },
  { id: "ready", label: "Ready" },
  { id: "installing", label: "Installing" },
  { id: "current", label: "Up to date" },
] as const;
type Stage = typeof choices[number]["id"];
const states = {
  available: { kind: "available", version: VERSION, notes },
  streaming: { kind: "downloading", version: VERSION, downloaded: 3200000 },
  downloading: { kind: "downloading", version: VERSION, percent: 64, downloaded: 9900000, total: 15454025 },
  verifying: { kind: "verifying", version: VERSION },
  ready: { kind: "ready", version: VERSION, notes },
  installing: { kind: "installing", version: VERSION },
  current: { kind: "current" },
} as const;

export default function UpdatePreview() {
  const [options] = useState(() => new URLSearchParams(window.location.search));
  const [stage, setStage] = useState<Stage>(() => choices.find(({ id }) => id === options.get("state"))?.id ?? "available");
  const [theme, setTheme] = useState<"dark" | "light">(() => options.get("theme") === "light" ? "light" : "dark");
  const [dismissed, setDismissed] = useState(() => options.get("dismissed") === "1");
  const [whatsNewOpen, setWhatsNewOpen] = useState(() => options.get("whatsnew") === "1");
  const settingsRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    applyThemeMode(theme);
    applyAccent(getStoredAccent());
  }, [theme]);

  function selectStage(next: Stage) {
    setStage(next);
    if (next === "available" || next === "ready") setDismissed(false);
    if (next === "current") setWhatsNewOpen(true);
  }

  function viewUpdate() {
    setDismissed(true);
    settingsRef.current?.querySelector("#software-updates")?.scrollIntoView({ block: "nearest" });
  }

  return (
    <main className="update-preview">
      <header className="update-preview-header">
        <div>
          <p>RayNote development preview</p>
          <h1>Software updates</h1>
        </div>
        <div className="update-preview-theme" role="group" aria-label="Appearance">
          <button aria-pressed={theme === "light"} onClick={() => setTheme("light")}><Sun size={15} aria-hidden="true" /> Light</button>
          <button aria-pressed={theme === "dark"} onClick={() => setTheme("dark")}><Moon size={15} aria-hidden="true" /> Dark</button>
        </div>
      </header>

      <div className="update-preview-bar">
        <div className="update-preview-states" role="group" aria-label="Simulated update state">
          {choices.map(choice => (
            <button key={choice.id} aria-pressed={stage === choice.id} onClick={() => selectStage(choice.id)}>
              {choice.label}
            </button>
          ))}
        </div>
        <span>Simulated v{VERSION}</span>
      </div>

      <div className="update-preview-windows">
        <section className="app-shell is-interactive update-preview-note" aria-label="Floating note window">
          <div className="title-bar">
            <div className="update-preview-lights" aria-hidden="true"><span /><span /></div>
            <div className="title-text">
              <span className="title-text-content">Release plan</span>
              {stage !== "current" && (dismissed || (stage !== "available" && stage !== "ready")) &&
                <UpdateIndicator version={VERSION} onView={viewUpdate} />}
            </div>
            <div className="update-preview-note-tools" aria-hidden="true">
              <Copy size={15} /><Trash2 size={15} /><Command size={15} />
            </div>
          </div>
          {(stage === "available" || stage === "ready") && !dismissed && <UpdateBanner version={VERSION} ready={stage === "ready"} onView={viewUpdate} onRestart={() => setStage("installing")} onLater={() => setDismissed(true)} />}
          <div className="update-preview-note-content" data-scroll-container>
            <div className="tiptap" contentEditable suppressContentEditableWarning aria-label="Sample note">
              <h1>Release checklist</h1>
              <p>Verify the new build on Apple Silicon before sharing it.</p>
              <ul>
                <li>Read the release notes</li>
                <li>Check an existing note after restart</li>
                <li>Confirm preferences carry over</li>
              </ul>
            </div>
          </div>
        </section>

        <div className="settings-window-root update-preview-settings" ref={settingsRef} aria-label="Settings — About">
          <header className="settings-header-bar">
            <div className="settings-header-left" aria-hidden="true">
              <span className="settings-light settings-close-dot" />
              <span className="settings-light minimize" />
              <span className="settings-light fullscreen" />
            </div>
            <SettingsNavigation active="about" />
          </header>
          <h2 className="settings-window-title">Settings</h2>
          <div className="settings-body-content">
            <div className="settings-pane-content">
              <div className="settings-card settings-about">
                <img src="/app-icon.png" alt="" width={58} height={58} />
                <div>
                  <h2>RayNote</h2>
                  <p>Version {stage === "current" ? VERSION : "0.1.4"}</p>
                </div>
              </div>
              <SoftwareUpdates status={states[stage]} onCheck={() => setStage("current")}
                onUpdate={() => setStage("downloading")} />
            </div>
          </div>
        </div>
      </div>
      {whatsNewOpen && <WhatsNewDialog onClose={() => setWhatsNewOpen(false)} />}
    </main>
  );
}
