import { updateGlass } from "./updateGlass";
import { ArrowDownToLine, ChevronRight } from "lucide-react";
import type { MouseEvent } from "react";

function keepEditorFocus(event: MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

export function UpdateBanner({ version, ready = false, onView, onRestart, onLater }: {
  version: string;
  ready?: boolean;
  onView: () => void;
  onRestart?: () => void;
  onLater: () => void;
}) {
  return (
    <aside {...updateGlass} className="app-update-banner" aria-label="Software update">
      <img className="app-update-icon" src="/app-icon.png" alt="" width="34" height="34" />
      <div className="app-update-copy" role="status">
        <strong>{ready ? "Update ready" : "Update available"}</strong>
        <span>RayNote {version}</span>
      </div>
      <div className="app-update-actions">
        <button type="button" className="app-update-later" onMouseDown={keepEditorFocus} onClick={onLater}>Later</button>
        {ready ? (
          <button type="button" className="app-update-view" onMouseDown={keepEditorFocus} onClick={onRestart}>
            Restart
          </button>
        ) : (
          <button type="button" className="app-update-view" onMouseDown={keepEditorFocus} onClick={onView}>
            View Update <ChevronRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </aside>
  );
}

export function UpdateIndicator({ version, onView }: { version: string; onView: () => void }) {
  const label = `View RayNote ${version} update`;
  return (
    <button type="button" {...updateGlass} className="app-update-indicator" title={label} aria-label={label}
      onMouseDown={keepEditorFocus} onClick={onView}>
      <ArrowDownToLine size={13} strokeWidth={2.25} aria-hidden="true" />
    </button>
  );
}
