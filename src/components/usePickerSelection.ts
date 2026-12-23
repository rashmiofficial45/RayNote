import { useLayoutEffect, useRef } from "react";
import { revealMenuItem } from "../lib/menuNavigation";

/** Keep the active row in the scrolling area below the fixed search field. */
export function usePickerSelection(isOpen: boolean, selectedIndex: number, results: unknown, view?: string) {
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const selectionFromPointer = useRef(false);

  useLayoutEffect(() => {
    if (isOpen) inputRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!isOpen || !list) return;
    const pointer = selectionFromPointer.current;
    selectionFromPointer.current = false;
    const row = list.querySelector<HTMLElement>(".is-selected");
    // The panel owns the edge spacing. Only nudge a clipped hover target
    // past the pointer, so arrow navigation stays aligned to whole rows.
    revealMenuItem(list, row, pointer ? 6 : 0,
      pointer ? "pointer" : selectedIndex === 0 ? "first" : undefined);
  }, [isOpen, selectedIndex, results, view]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!isOpen || !list) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      // Cancel any spring headed for the old bounds during live resizing.
      revealMenuItem(list, list.querySelector(".is-selected"), 0, "pointer");
    });
    observer?.observe(list);
    return () => {
      observer?.disconnect();
      revealMenuItem(list, null);
    };
  }, [isOpen]);

  return { listRef, inputRef, selectionFromPointer };
}
