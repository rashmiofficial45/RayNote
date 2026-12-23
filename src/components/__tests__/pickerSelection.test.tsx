// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../CommandPalette";
import { SmartSearch } from "../SmartSearch";
import * as db from "../../lib/db";

vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["commands", "notes"])("keeps the current %s row in view when the list shrinks", async picker => {
  let resize!: () => void;
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  vi.spyOn(db, "flushEditorNow").mockResolvedValue();
  vi.spyOn(db, "flushSaveQueue").mockResolvedValue();
  vi.spyOn(db, "getRecentSearchResults").mockResolvedValue(["one", "two", "three"].map(id => ({
    id, title: id, snippet: "", score: 1, match_type: "recent", updated_at: "", is_pinned: false,
  })));

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const close = vi.fn();
  try {
    await act(async () => root.render(picker === "notes"
      ? <SmartSearch isOpen onClose={close} onSelectNote={vi.fn()} />
      : <CommandPalette isOpen notes={[]} activeNoteId={null} zoomLevel={1}
          onClose={close} onNewNote={vi.fn()} onDuplicateNote={vi.fn()} onSelectNote={vi.fn()}
          onDeleteNote={vi.fn()} onTogglePin={vi.fn()} onGoBack={vi.fn()} onGoForward={vi.fn()} />
    ));
    const list = host.querySelector<HTMLElement>(".command-list, .smart-search-list")!;
    expect(observe).toHaveBeenCalledWith(list);
    const input = host.querySelector("input")!;
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    const rows = list.querySelectorAll<HTMLElement>(".command-item, .smart-search-item");
    expect(rows[1].classList.contains("is-selected")).toBe(true);
    Object.defineProperty(list, "clientHeight", { value: 64 });
    rows[1].getBoundingClientRect = () => new DOMRect(0, 40 - list.scrollTop, 260, 40);
    resize();
    expect(list.scrollTop).toBe(16);
    expect(list.querySelectorAll(".is-selected")).toHaveLength(1);
    expect(list.querySelector(".is-selected")).toBe(rows[1]);
    expect(list.querySelector("[data-menu-moving]")).toBeNull();
    expect(close).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
  expect(disconnect).toHaveBeenCalledOnce();
});
