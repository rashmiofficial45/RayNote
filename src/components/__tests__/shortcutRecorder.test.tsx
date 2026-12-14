// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShortcutsModal } from "../ShortcutsModal";
import { getStoredCommandsConfig, saveCommandsConfig } from "../../lib/commandsConfig";

vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) }));

describe("Shortcut recorder", () => {
  let host: HTMLDivElement;
  let root: Root;
  const close = vi.fn();
  const query = (selector: string) => host.querySelector<HTMLElement>(selector)!;
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    act(() => { document.activeElement!.dispatchEvent(event); });
    return event;
  };
  const config = (id: string) => getStoredCommandsConfig().find(row => row.id === id)!;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.clear();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root.render(<ShortcutsModal isOpen onClose={close} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("shares one highlight between pointer movement and held arrows", () => {
    const move = (index: number, y: number) => act(() => {
      query(`#shortcut-${index}`).dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientY: y }));
    });
    const expectSelection = (index: number) => {
      const id = `shortcut-${index}`;
      expect(Array.from(host.querySelectorAll('[aria-selected="true"]'), row => row.id)).toEqual([id]);
      expect(query("input").getAttribute("aria-activedescendant")).toBe(id);
    };
    move(2, 100);
    expectSelection(2);
    press("ArrowDown", { repeat: true });
    move(4, 100);
    expectSelection(3);
    move(4, 101);
    expectSelection(4);
    press("ArrowUp");
    expectSelection(3);
  });

  it("keeps Hyper compact through recording, release and save", () => {
    act(() => query(".shortcut-row").click());
    const mods = { ctrlKey: true, altKey: true, shiftKey: true, metaKey: true };
    press("Meta", mods);
    expect(query(".recorder-keys").textContent).toBe("✦");
    press("ArrowLeft", mods);
    act(() => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", ctrlKey: true })); });
    expect(query(".recorder-keys").textContent).toBe("✦←");
    act(() => query(".recorder-save").click());
    expect(config("create").hotkey).toBe("✦←");
    expect(query(".recorder-keys").children).toHaveLength(2);
  });

  it("lets the user choose Hyper without holding modifiers", () => {
    act(() => query(".shortcut-row").click());
    act(() => query(".recorder-preview button").click());
    press("j", { code: "KeyJ" });
    expect(query(".recorder-keys").textContent).toBe("✦J");
    press("Enter");
    expect(config("create").hotkey).toBe("✦J");
  });

  it("isolates recording, rejects conflicts and returns to search on Escape", () => {
    act(() => query(".shortcut-row").click());
    expect(press("Backspace", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(query("#recorder-message").textContent).toContain("Delete Note");
    expect(query(".recorder-save").hasAttribute("disabled")).toBe(true);
    press("x");
    expect(query(".recorder-save").hasAttribute("disabled")).toBe(true);
    press("ArrowLeft", { ctrlKey: true, altKey: true });
    expect(query(".recorder-keys").textContent).toBe("⌃⌥←");
    press("Escape");
    expect(host.querySelector(".shortcut-recorder")).toBeNull();
    expect(document.activeElement).toBe(query("input"));
    expect(close).not.toHaveBeenCalled();
    expect(config("create").hotkey).toBe("⌘N");
  });

  it("saves explicitly, merges other settings, syncs the list, and restores the default", () => {
    vi.useFakeTimers();
    press("ArrowDown");
    press("Enter");
    press("ø", { code: "KeyO", altKey: true, metaKey: true });
    expect(config("browse").hotkey).toBe("⌘P");
    saveCommandsConfig(getStoredCommandsConfig().map(row => row.id === "italic" ? { ...row, enabled: false } : row));
    act(() => query(".recorder-save").click());
    expect(config("browse").hotkey).toBe("⌥⌘O");
    expect(config("italic").enabled).toBe(false);
    expect(query("#recorder-message").textContent).toBe("Hotkey saved");
    act(() => vi.advanceTimersByTime(1200));
    expect(query('[aria-selected="true"] .shortcut-keys').textContent).toBe("⌥⌘O");
    press("Enter");
    act(() => query('[aria-label="Restore default"]').click());
    expect(config("browse").hotkey).toBe("⌥⌘O");
    act(() => query(".recorder-save").click());
    expect(config("browse").hotkey).toBe("⌘P");
  });
});
