import { updateGlass } from "./updateGlass";
import { useState } from "react";
import { ArrowDownToLine, CircleCheck, RotateCw } from "lucide-react";
import { checkForAppUpdate, installAppUpdate, type UpdateStatus } from "../lib/appUpdates";

const descriptions = {
  unavailable: "Update checks are unavailable in this build.",
  idle: "Check for a new version of RayNote.",
  checking: "Checking for updates…",
  current: "You’re up to date.",
} as const;

type SoftwareUpdateView = UpdateStatus | { kind: "ready"; version: string; notes?: string | null };

export function SoftwareUpdates({
  status,
  onCheck = checkForAppUpdate,
  onUpdate = installAppUpdate,
}: {
  status?: SoftwareUpdateView;
  onCheck?: () => void | Promise<unknown>;
  onUpdate?: () => void | Promise<unknown>;
}) {
  const [requestPending, setRequestPending] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const available = status?.kind === "available" || status?.kind === "ready";
  const Icon = status?.kind === "current" ? CircleCheck : status?.kind === "ready" ? RotateCw : ArrowDownToLine;
  const busy = status?.kind === "checking" || status?.kind === "downloading" ||
    status?.kind === "verifying" || status?.kind === "installing";

  let description: string;
  switch (status?.kind) {
    case "available":
      description = `Version ${status.version} is ready to download. RayNote restarts after installing it.`;
      break;
    case "ready":
      description = `Version ${status.version} has been verified. Restart to finish the update.`;
      break;
    case "downloading":
      description = `Downloading version ${status.version}…`;
      break;
    case "verifying":
      description = `Verifying version ${status.version}…`;
      break;
    case "installing":
      description = `Saving notes and installing version ${status.version}…`;
      break;
    case "failed":
      description = status.message;
      break;
    default:
      description = status ? descriptions[status.kind] : "Loading update status…";
  }

  async function handleAction() {
    setRequestPending(true);
    setRequestFailed(false);
    try {
      await (available ? onUpdate() : onCheck());
    } catch {
      setRequestFailed(true);
    } finally {
      setRequestPending(false);
    }
  }

  return (
    <section {...updateGlass} id="software-updates" className="settings-card settings-software-update" aria-labelledby="software-updates-title">
      <div className="settings-row settings-software-update-row">
        <span className="settings-update-icon" aria-hidden="true"><Icon size={18} strokeWidth={2.1} /></span>
        <div className="settings-row-text">
          <h2 className="settings-row-title" id="software-updates-title">Software Updates</h2>
          <div className="settings-row-desc" role="status">
            {requestFailed ? "Could not start the update request. Try again." : description}
          </div>
        </div>
        {status && status.kind !== "unavailable" && (!busy || status.kind === "checking") && (
          <button
            type="button"
            className={`settings-action-btn${available ? " settings-update-apply" : ""}`}
            disabled={busy || requestPending}
            onClick={handleAction}
          >
            {available ? "Update & Restart" : "Check for Updates"}
          </button>
        )}
      </div>
      {status?.kind === "downloading" && (
        <div className="settings-update-progress">
          <progress aria-label="Update download progress" max={100} value={status.percent ?? undefined} />
          {status.percent != null && <span>{status.percent}%</span>}
        </div>
      )}
      {available && status.notes && (
        <details className="settings-update-notes">
          <summary>Release Notes</summary>
          <p>{status.notes}</p>
        </details>
      )}
    </section>
  );
}
