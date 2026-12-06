import { ArrowDownToLine, ChevronRight } from "lucide-react";
import type { MouseEvent } from "react";

function keepEditorFocus(event: MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

export function UpdateBanner({ version, onView, onLater }: {
  version: string;
  onView: () => void;
  onLater: () => void;
}) {
  return (
    <aside className="app-update-banner" aria-label="Software update">
      <span className="app-update-icon" aria-hidden="true"><ArrowDownToLine size={18} strokeWidth={2.25} /></span>
      <div className="app-update-copy" role="status">
        <strong>Update available</strong>
        <span>rayNote {version}</span>
      </div>
      <div className="app-update-actions">
        <button type="button" className="app-update-later" onMouseDown={keepEditorFocus} onClick={onLater}>Later</button>
        <button type="button" className="app-update-view" onMouseDown={keepEditorFocus} onClick={onView}>
          View Update <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}

export function UpdateIndicator({ version, onView }: { version: string; onView: () => void }) {
  const label = `View rayNote ${version} update`;
  return (
    <button type="button" className="app-update-indicator" title={label} aria-label={label}
      onMouseDown={keepEditorFocus} onClick={onView}>
      <ArrowDownToLine size={13} strokeWidth={2.25} aria-hidden="true" />
    </button>
  );
}
