// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { TitleBar } from "../TitleBar";
import { ShortcutsModal } from "../ShortcutsModal";
import { DEFAULT_COMMANDS, splitHotkeyToKeys } from "../../lib/commandsConfig";
import { matchesEvent, setCapsLockHeld, formatKeystrokeFromEvent } from "../../lib/settingsSync";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    onFocusChanged: vi.fn().mockResolvedValue(() => {}),
  })),
}));

describe("Fullscreen Shortcut & Hyper Key Integration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    setCapsLockHeld(false);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    setCapsLockHeld(false);
    vi.clearAllMocks();
  });

  it("DEFAULT_COMMANDS registers toggle_fullscreen with default hotkey ⌃F", () => {
    const cmd = DEFAULT_COMMANDS.find((c) => c.id === "toggle_fullscreen");
    expect(cmd).toBeDefined();
    expect(cmd?.hotkey).toBe("⌃F");
    expect(cmd?.title).toBe("Toggle Fullscreen");
    expect(cmd?.category).toBe("commands");
  });

  it("TitleBar green button renders dynamic hotkey in tooltip", () => {
    const onToggle = vi.fn();
    act(() => {
      root.render(
        <TitleBar
          title="Fullscreen Note"
          isFullscreen={false}
          onToggleFullscreen={onToggle}
          onNewNote={vi.fn()}
          onOpenCommandPalette={vi.fn()}
          onDuplicateNote={vi.fn()}
          onDeleteNote={vi.fn()}
          onCopyMarkdown={vi.fn()}
        />
      );
    });

    const greenBtn = container.querySelector(".fullscreen-btn") as HTMLButtonElement;
    expect(greenBtn).not.toBeNull();
    expect(greenBtn.getAttribute("title")).toBe("Enter fullscreen (⌃F)");

    act(() => {
      greenBtn.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("ShortcutsModal displays Toggle Fullscreen alongside Hide Window", () => {
    act(() => {
      root.render(<ShortcutsModal isOpen={true} onClose={vi.fn()} />);
    });

    const modalText = container.textContent || "";
    expect(modalText).toContain("Toggle Fullscreen (Green Button)");
    expect(modalText).toContain("Hide Window (Run in Background)");
  });

  it("filters by a complete shortcut and restores the list and focus on clear", () => {
    act(() => root.render(<ShortcutsModal isOpen onClose={vi.fn()} />));
    const input = container.querySelector("input")!;
    const rows = () => container.querySelectorAll(".shortcut-row");
    const count = rows().length;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " ⌘P ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows().length).toBeLessThan(count);
    expect(container.textContent).toContain("Smart Search");
    expect(container.querySelector("footer")?.textContent).toContain(String(rows().length));
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click());
    expect(rows()).toHaveLength(count);
    expect(document.activeElement).toBe(input);
  });

  it("routes typing from dialog controls to search and moves through filtered rows", () => {
    act(() => root.render(<ShortcutsModal isOpen onClose={vi.fn()} />));
    const input = container.querySelector("input")!;
    const close = container.querySelector<HTMLButtonElement>('[aria-label="Close shortcuts"]')!;
    const active = () => container.querySelector('[aria-selected="true"]');
    const press = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      act(() => { document.activeElement!.dispatchEvent(event); });
      return event;
    };

    close.focus();
    expect(press("n", { metaKey: true }).defaultPrevented).toBe(false);
    expect(press("n", { isComposing: true }).defaultPrevented).toBe(false);
    expect(input.value).toBe("");
    press("n");
    expect(document.activeElement).toBe(input);
    close.focus();
    press("o");
    expect(input.value).toBe("no");
    expect(active()?.textContent).toContain("New Note");
    expect(press("ArrowDown").defaultPrevented).toBe(true);
    expect(active()?.textContent).toContain("Duplicate Note");
    expect(input.getAttribute("aria-activedescendant")).toBe(active()?.id);
    close.focus();
    press("ArrowUp");
    expect(document.activeElement).toBe(input);
    expect(active()?.textContent).toContain("New Note");
    press("ArrowUp");
    const rows = container.querySelectorAll(".shortcut-row");
    expect(active()).toBe(rows[rows.length - 1]);
    press("ArrowDown");
    expect(active()?.textContent).toContain("New Note");
    close.focus();
    press("z");
    expect(press("ArrowDown").defaultPrevented).toBe(true);
    expect(active()).toBeNull();
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    act(() => root.render(<ShortcutsModal isOpen={false} onClose={vi.fn()} />));
    expect(press("ArrowDown").defaultPrevented).toBe(false);
  });

  it("splits hotkey with Hyper modifier into badge symbols", () => {
    expect(splitHotkeyToKeys("✦F")).toEqual(["✦", "F"]);
    expect(splitHotkeyToKeys("⌃F")).toEqual(["⌃", "F"]);
  });

  it("supports Control + F as fullscreen shortcut", () => {
    const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true });
    expect(matchesEvent(event, "⌃F")).toBe(true);
    expect(matchesEvent(event, "^F")).toBe(true);
    expect(matchesEvent(event, "Control+F")).toBe(true);
  });

  it("supports Caps Lock as Hyper key", () => {
    // When Caps Lock is pressed alone
    const capsEvent = new KeyboardEvent("keydown", { key: "CapsLock", code: "CapsLock" });
    expect(formatKeystrokeFromEvent(capsEvent)).toEqual({ isModifierOnly: true, result: "✦" });

    // When Caps Lock is held down + F is pressed
    setCapsLockHeld(true);
    const eventF = new KeyboardEvent("keydown", { key: "f" });
    expect(matchesEvent(eventF, "✦F")).toBe(true);
    expect(matchesEvent(eventF, "Hyper+F")).toBe(true);
    expect(formatKeystrokeFromEvent(eventF)).toEqual({ isModifierOnly: false, result: "✦F" });

    // When Caps Lock is released
    setCapsLockHeld(false);
    expect(matchesEvent(eventF, "✦F")).toBe(false);
  });

  it("supports hardware/Karabiner 4-modifier combo as Hyper", () => {
    const event = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      altKey: true,
      ctrlKey: true,
      shiftKey: true,
    });
    expect(matchesEvent(event, "✦F")).toBe(true);
    expect(formatKeystrokeFromEvent(event)).toEqual({ isModifierOnly: false, result: "✦F" });
  });
});
