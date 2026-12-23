import { updateGlass } from "./updateGlass";
import { useState } from "react";
import { ArrowDownToLine, CircleCheck, ChevronRight, Copy, RotateCw } from "lucide-react";
import { copyToClipboard } from "../lib/clipboard";
import { safeOpenUrl } from "../lib/linkUtils";
import { checkForAppUpdate, installAppUpdate, type UpdateStatus } from "../lib/appUpdates";

const brewCommand = 'HOMEBREW_NO_AUTO_UPDATE=1 brew tap rashmiofficial45/raynote && git -C "$(brew --repo rashmiofficial45/raynote)" pull --ff-only && HOMEBREW_NO_AUTO_UPDATE=1 brew install --cask --force rashmiofficial45/raynote/raynote';
const latestInstaller = "https://github.com/rashmiofficial45/RayNote/releases/latest/download/rayNote.dmg";

function ManualUpdate() {
  const [linkFailed, setLinkFailed] = useState(false);
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  return (
    <details className="settings-manual-update" onToggle={() => setResult(null)}>
      <summary><ChevronRight size={13} aria-hidden="true" />Update manually</summary>
      <p>Copy the command, quit RayNote, then paste it into Terminal. This refreshes the RayNote tap and replaces the app in Applications. Your notes are stored separately.</p>
      <div className="settings-brew">
        <code>{brewCommand}</code>
        <button type="button" aria-label="Copy Homebrew update command"
          onClick={async () => setResult(await copyToClipboard(brewCommand) ? "copied" : "failed")}>
          <Copy size={13} aria-hidden="true" /> {result === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      <div aria-live="polite">
        {result === "copied" && <span className="sr-only">Command copied</span>}
        {result === "failed" && <p>Select the command and press ⌘C to copy it.</p>}
      </div>
      <a href={latestInstaller} onClick={event => {
        event.preventDefault();
        void safeOpenUrl(latestInstaller).then(opened => setLinkFailed(!opened));
      }}>Download the latest DMG without Homebrew ↗</a>
      {linkFailed && <p role="alert">Open this address in your browser <code>{latestInstaller}</code></p>}
    </details>
  );
}

function formatBytes(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000000) return `${Math.floor(bytes / 1000)} KB`;
  return `${(bytes / 1000000).toFixed(1)} MB`;
}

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
  const download = status?.kind === "downloading" ? status : null;
  const percent = download?.percent ?? (status?.kind === "verifying" ? 100 : null);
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
      description = status.downloaded || status.percent
        ? `Downloading ${status.version}`
        : `Connecting to download ${status.version}…`;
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
    <section {...updateGlass} id="software-updates" className="settings-card settings-software-update" data-transferring={download || status?.kind === "verifying" ? "true" : undefined} aria-labelledby="software-updates-title">
      <div className="settings-row settings-software-update-row">
        <span className="settings-update-icon" aria-hidden="true"><Icon size={18} strokeWidth={2.1} /></span>
        <div className="settings-row-text">
          <h2 className="settings-row-title" id="software-updates-title">Software Updates</h2>
          <div className="settings-row-desc" role="status">
            {requestFailed ? "Could not start the update request. Try again." : description}
            {download && !!download.downloaded && (
              <span aria-live="off"> · {formatBytes(download.downloaded)}
                {download.total ? ` of ${formatBytes(download.total)}` : " received"}
              </span>
            )}
          </div>
        </div>
        {percent != null && (
          <span className="settings-transfer-value" aria-hidden="true">{percent}<small>%</small></span>
        )}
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
      {download && (
        <div className="settings-update-progress">
          <div className="settings-update-track">
            <progress className="sr-only" aria-label="Update download progress" max={100} value={percent ?? undefined} />
            <div aria-hidden="true" className={percent == null ? "is-waiting" : undefined}
              style={percent == null ? undefined : { transform: `translateX(${percent - 100}%)` }} />
          </div>
        </div>
      )}
      {available && status.notes && (
        <details className="settings-update-notes">
          <summary>Release Notes</summary>
          <p>{status.notes}</p>
        </details>
      )}
      <ManualUpdate />
    </section>
  );
}
