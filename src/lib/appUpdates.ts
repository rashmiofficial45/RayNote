import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "./storage";

export type UpdateStatus =
  | { kind: "unavailable" | "idle" | "checking" | "current" }
  | { kind: "available"; version: string; notes?: string | null }
  | { kind: "downloading"; version: string; percent?: number | null; downloaded?: number; total?: number | null }
  | { kind: "verifying" | "installing"; version: string }
  | { kind: "ready"; version: string; notes?: string | null }
  | { kind: "failed"; message: string };

type UpdateSnapshot = {
  installedVersion: string;
  status: UpdateStatus;
};

const UPDATE_STATUS_EVENT = "app-update-state";
export const SHOW_SOFTWARE_UPDATES_EVENT = "show-software-updates";
const DISMISSED_UPDATE_KEY = "raynote-dismissed-update-version";
const FIRST_CHECK_DELAY = 2_000;
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
// RayNote often stays running for days, so opening its window also checks.
const RECHECK_ON_OPEN = 60 * 60 * 1000;
const RETRY_ON_OPEN = 5 * 60 * 1000;
const UNAVAILABLE: UpdateSnapshot = {
  installedVersion: "",
  status: { kind: "unavailable" },
};

export function useAppUpdateState(enabled = true) {
  const [snapshot, setSnapshot] = useState<UpdateSnapshot>();
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let receivedEvent = false;
    let unlisten: (() => void) | undefined;
    listen<UpdateSnapshot>(UPDATE_STATUS_EVENT, ({ payload }) => {
      if (disposed) return;
      receivedEvent = true;
      setSnapshot(payload);
    }).then(stop => {
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      return invoke<UpdateSnapshot>("get_app_update_state").then(initial => {
        if (!disposed && !receivedEvent) setSnapshot(initial?.status ? initial : UNAVAILABLE);
      });
    }).catch(() => {
      if (!disposed && !receivedEvent) {
        setSnapshot(UNAVAILABLE);
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled]);
  return snapshot;
}

export function checkForAppUpdate() {
  return invoke("check_for_app_update");
}

/** Also downloads and verifies a new version. Nothing is installed until RayNote restarts or quits. */
function checkAndDownloadUpdate() {
  return invoke("check_for_app_update", { automatic: true });
}

export function installAppUpdate() {
  return invoke("install_app_update");
}

export function useUpdateNotifications(started: boolean) {
  const snapshot = useAppUpdateState(started);
  const status = snapshot?.status;
  const [version, setVersion] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState(() => safeLocalStorageGetItem(DISMISSED_UPDATE_KEY));
  const shouldCheck = started && status !== undefined && status.kind !== "unavailable";
  const lastCheckFailed = useRef(false);
  lastCheckFailed.current = status?.kind === "failed";

  useEffect(() => {
    if (!shouldCheck) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    let lastCheck: number | undefined;
    const check = () => {
      lastCheck = Date.now();
      void checkAndDownloadUpdate().catch(() => {});
    };
    const checkOnOpen = () => {
      if (lastCheck === undefined) return;
      if (Date.now() - lastCheck >= (lastCheckFailed.current ? RETRY_ON_OPEN : RECHECK_ON_OPEN)) check();
    };
    window.addEventListener("focus", checkOnOpen);
    const timer = setTimeout(() => {
      check();
      interval = setInterval(check, CHECK_INTERVAL);
    }, FIRST_CHECK_DELAY);
    return () => {
      window.removeEventListener("focus", checkOnOpen);
      clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
    };
  }, [shouldCheck]);

  useEffect(() => {
    if (status?.kind === "available" || status?.kind === "ready") setVersion(status.version);
    if (status?.kind === "current" || status?.kind === "unavailable") setVersion(null);
  }, [status]);

  function dismiss() {
    if (!version) return;
    setDismissedVersion(version);
    safeLocalStorageSetItem(DISMISSED_UPDATE_KEY, version);
  }

  const updating = status?.kind === "downloading" || status?.kind === "verifying" || status?.kind === "installing";
  return {
    version,
    ready: status?.kind === "ready",
    installedVersion: snapshot?.installedVersion,
    showBanner: Boolean(version && dismissedVersion !== version && !updating),
    dismiss,
  };
}
