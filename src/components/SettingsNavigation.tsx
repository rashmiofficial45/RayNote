import { Database, Info, Keyboard, SlidersHorizontal } from "lucide-react";

export const settingsPanes = [
  { id: "general", label: "General", icon: SlidersHorizontal },
  { id: "commands", label: "Commands", icon: Keyboard },
  { id: "storage", label: "Storage", icon: Database },
  { id: "about", label: "About", icon: Info },
] as const;

export type SettingsPane = typeof settingsPanes[number]["id"];

export function SettingsNavigation({ active, onChange }: {
  active: SettingsPane;
  onChange?: (pane: SettingsPane) => void;
}) {
  return (
    <>
      <nav className="settings-sidebar" aria-label="Settings sections" inert={!onChange}>
        {settingsPanes.map(({ id, label, icon: Icon }, index) => (
          <button
            key={id}
            type="button"
            className="settings-sidebar-item"
            aria-current={active === id ? "page" : undefined}
            aria-keyshortcuts={`Meta+${index + 1}`}
            title={`${label} (⌘${index + 1})`}
            onKeyDown={event => {
              const previous = event.key === "ArrowUp" || event.key === "ArrowLeft";
              if (!previous && event.key !== "ArrowDown" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const count = settingsPanes.length;
              const next = (index + (previous ? -1 : 1) + count) % count;
              const buttons = event.currentTarget.parentElement?.querySelectorAll("button");
              buttons?.[next].focus();
              onChange?.(settingsPanes[next].id);
            }}
            onClick={event => {
              // WebKit can retain focus on the previous button after an AX or mouse press.
              event.currentTarget.focus({ preventScroll: true });
              onChange?.(id);
            }}
          >
            <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
            <span id={active === id ? "settings-pane-title" : undefined}>{label}</span>
          </button>
        ))}
      </nav>
      <div className="settings-brand" data-tauri-drag-region>
        <img src="/app-icon.png" width="29" height="29" alt="" />
        RayNote
      </div>
    </>
  );
}
