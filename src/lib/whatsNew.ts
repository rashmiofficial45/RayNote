import { useEffect, useRef, useState } from "react";
import release from "../whatsNew.json";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "./storage";

export type ReleaseHighlights = { version: string; items: { title: string; description: string }[] };

/** Written for each release and bundled, so it also works offline and after a Homebrew or DMG update. */
export const whatsNew: ReleaseHighlights = release;

const SEEN_VERSION_KEY = "raynote-whats-new-seen";

/**
 * Opens once after an update. `libraryIsEmpty` tells a first install, which has
 * nothing to compare with, from an update from a version that didn't record this.
 */
export function useWhatsNew(started: boolean, installedVersion: string | undefined, libraryIsEmpty: boolean) {
  const [open, setOpen] = useState(false);
  const decided = useRef(false);

  useEffect(() => {
    if (!started || !installedVersion || decided.current) return;
    decided.current = true;
    const seen = safeLocalStorageGetItem(SEEN_VERSION_KEY);
    if (seen === installedVersion) return;
    if (installedVersion === whatsNew.version && (seen || !libraryIsEmpty)) setOpen(true);
    else safeLocalStorageSetItem(SEEN_VERSION_KEY, installedVersion);
  }, [started, installedVersion, libraryIsEmpty]);

  function close() {
    setOpen(false);
    safeLocalStorageSetItem(SEEN_VERSION_KEY, whatsNew.version);
  }

  return { open, close };
}
