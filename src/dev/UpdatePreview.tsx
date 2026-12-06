import { useLayoutEffect, useRef, useState } from "react";
import { Command, Copy, Info, Moon, Sun, Trash2 } from "lucide-react";
import { SoftwareUpdates } from "../components/SoftwareUpdates";
import { UpdateBanner, UpdateIndicator } from "../components/UpdateBanner";
import { applyAccent, applyThemeMode, getStoredAccent } from "../lib/theme";
import "./updatePreview.css";

const VERSION = "0.1.2";
const notes = "A compact update banner keeps new releases visible while you work.\nOpen Software Updates directly from the note window.";
const choices = [
  { id: "available", label: "Available" },
  { id: "downloading", label: "Downloading" },
  { id: "ready", label: "Ready to restart" },
  { id: "current", label: "Up to date" },
] as const;
type Stage = typeof choices[number]["id"];
const states = {
  available: { kind: "available", version: VERSION, notes },
  downloading: { kind: "downloading", version: VERSION, percent: 64 },
  ready: { kind: "ready", version: VERSION, notes },
  current: { kind: "current" },
} as const;

export default function UpdatePreview() {
  const [options] = useState(() => new URLSearchParams(window.location.search));
  const [stage, setStage] = useState<Stage>(() => choices.find(({ id }) => id === options.get("state"))?.id ?? "available");
  const [theme, setTheme] = useState<"dark" | "light">(() => options.get("theme") === "light" ? "light" : "dark");
  const [dismissed, setDismissed] = useState(() => options.get("dismissed") === "1");
  const settingsRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    applyThemeMode(theme);
    applyAccent(getStoredAccent());
  }, [theme]);

  function selectStage(next: Stage) {
    setStage(next);
    if (next === "available") setDismissed(false);
  }

  function viewUpdate() {
    setDismissed(true);
    settingsRef.current?.querySelector("#software-updates")?.scrollIntoView({ block: "nearest" });
  }

  return (
    <main className="update-preview">
      <header className="update-preview-header">
        <div>
          <p>rayNote development preview</p>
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
              {stage !== "current" && (dismissed || stage !== "available") &&
                <UpdateIndicator version={VERSION} onView={viewUpdate} />}
            </div>
            <div className="update-preview-note-tools" aria-hidden="true">
              <Copy size={15} /><Trash2 size={15} /><Command size={15} />
            </div>
          </div>
          <div className="app-top-blend" aria-hidden="true" />
          {stage === "available" && !dismissed && <UpdateBanner version={VERSION} onView={viewUpdate} onLater={() => setDismissed(true)} />}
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
            <div className="settings-header-left"><span className="update-preview-settings-dot" aria-hidden="true" /></div>
            <div className="settings-pane-heading"><h1>About</h1></div>
          </header>
          <aside className="settings-sidebar" aria-label="Settings sections">
            <div className="settings-sidebar-item" aria-current="page">
              <span className="settings-sidebar-icon"><Info size={14} aria-hidden="true" /></span> About
            </div>
          </aside>
          <div className="settings-body-content">
            <div className="settings-pane-content">
              <div className="settings-card settings-about">
                <img src="/app-icon.png" alt="" width={58} height={58} />
                <div>
                  <h2>rayNote</h2>
                  <p>Version {stage === "current" ? VERSION : "0.1.1"}</p>
                  <p className="settings-about-platform">macOS Apple Silicon</p>
                </div>
              </div>
              <SoftwareUpdates status={states[stage]} onCheck={() => setStage("current")}
                onUpdate={() => setStage(stage === "ready" ? "current" : "downloading")} />
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
