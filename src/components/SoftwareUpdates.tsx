import { useState } from "react";
import { checkForAppUpdate, installAppUpdate, type UpdateStatus } from "../lib/appUpdates";

const descriptions = {
  unavailable: "Updates are unavailable in this build.",
  idle: "Check for a new version of rayNote.",
  checking: "Checking for updates…",
  current: "You’re up to date.",
} as const;

export function SoftwareUpdates({ status }: { status?: UpdateStatus }) {
  const [requestPending, setRequestPending] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const available = status?.kind === "available";
  const busy = status?.kind === "checking" || status?.kind === "downloading" ||
    status?.kind === "verifying" || status?.kind === "installing";

  let description: string;
  switch (status?.kind) {
    case "available":
      description = `Version ${status.version} is ready to download. rayNote restarts after installing it.`;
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
      await (available ? installAppUpdate() : checkForAppUpdate());
    } catch {
      setRequestFailed(true);
    } finally {
      setRequestPending(false);
    }
  }

  return (
    <div className="settings-card">
      <div className="settings-row">
        <div className="settings-row-text">
          <div className="settings-row-title">Software Updates</div>
          <div className="settings-row-desc" role="status">
            {requestFailed ? "Could not start the update request. Try again." : description}
          </div>
        </div>
        {status && status.kind !== "unavailable" && (!busy || status.kind === "checking") && (
          <button
            type="button"
            className="settings-action-btn"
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
      {status?.kind === "available" && status.notes && (
        <details className="settings-update-notes">
          <summary>Release Notes</summary>
          <p>{status.notes}</p>
        </details>
      )}
    </div>
  );
}
