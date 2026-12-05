import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type UpdateStatus =
  | { kind: "unavailable" | "idle" | "checking" | "current" }
  | { kind: "available"; version: string; notes?: string | null }
  | { kind: "downloading"; version: string; percent?: number | null }
  | { kind: "verifying" | "installing"; version: string }
  | { kind: "failed"; message: string };

type UpdateSnapshot = {
  installedVersion: string;
  status: UpdateStatus;
};

const UPDATE_STATUS_EVENT = "app-update-state";
const FIRST_CHECK_DELAY = 10_000;
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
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

export function installAppUpdate() {
  return invoke("install_app_update");
}

export function useUpdateNotifications(started: boolean, showNotice: (message: string) => void) {
  const snapshot = useAppUpdateState(started);
  const status = snapshot?.status;
  const availableVersion = status?.kind === "available" ? status.version : null;
  const announcedVersion = useRef<string | null>(null);
  const shouldCheck = started && status !== undefined && status.kind !== "unavailable";

  useEffect(() => {
    if (!shouldCheck) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    const check = () => { void checkForAppUpdate().catch(() => {}); };
    const timer = setTimeout(() => {
      check();
      interval = setInterval(check, CHECK_INTERVAL);
    }, FIRST_CHECK_DELAY);
    return () => {
      clearTimeout(timer);
      if (interval !== undefined) clearInterval(interval);
    };
  }, [shouldCheck]);

  useEffect(() => {
    if (!availableVersion || announcedVersion.current === availableVersion) return;
    const announce = () => {
      if (!document.hasFocus() || announcedVersion.current === availableVersion) return;
      announcedVersion.current = availableVersion;
      showNotice(`rayNote ${availableVersion} is available in Settings → About`);
    };
    announce();
    window.addEventListener("focus", announce);
    return () => window.removeEventListener("focus", announce);
  }, [availableVersion, showNotice]);
}
