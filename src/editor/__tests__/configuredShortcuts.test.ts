// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getExtensions } from "../extensions";
import type { CommandRow } from "../../lib/commandsConfig";

// ProseMirror decides whether "Mod" means Command when the module is imported.
vi.hoisted(() => Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

describe("editor shortcut settings on macOS", () => {
  let editor: Editor;
  const openLink = vi.fn();

  function configure(...commands: Partial<CommandRow>[]) {
    localStorage.setItem("notefast_commands_config", JSON.stringify(commands));
  }

  function press(key: string, modifiers: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true, metaKey: true, ...modifiers,
    });
    editor.view.dom.dispatchEvent(event);
    return event.defaultPrevented;
  }

  beforeEach(() => {
    localStorage.clear();
    editor = new Editor({ extensions: getExtensions(), content: "<p>Try me</p>" });
    editor.commands.setTextSelection(3);
    window.addEventListener("raynote:open-link-popover", openLink);
  });

  afterEach(() => {
    window.removeEventListener("raynote:open-link-popover", openLink);
    openLink.mockClear();
    editor.destroy();
    localStorage.clear();
  });

  it("changes the link binding in a running editor, including the old alternate", () => {
    press("l");
    expect(openLink).toHaveBeenCalledTimes(1);
    configure({ id: "link", enabled: false });
    press("l");
    press("K", { shiftKey: true });
    configure({ id: "link", hotkey: "⌘J" });
    press("l");
    press("K", { shiftKey: true });
    expect(openLink).toHaveBeenCalledTimes(1);
    press("j");
    expect(openLink).toHaveBeenCalledTimes(2);
  });

  it("prevents the built-in paragraph shortcut from overriding a disabled or changed setting", () => {
    editor.commands.setHeading({ level: 2 });
    configure({ id: "paragraph", enabled: false });
    press("0", { altKey: true });
    expect(editor.isActive("heading", { level: 2 })).toBe(true);
    configure({ id: "paragraph", hotkey: "⌘J" });
    press("º", { altKey: true, code: "Digit0" });
    expect(editor.isActive("heading", { level: 2 })).toBe(true);
    press("j");
    expect(editor.isActive("paragraph")).toBe(true);
  });

  it("leaves task content and checkbox state intact when the old chord is no longer active", () => {
    editor.commands.toggleTaskList();
    const original = editor.getJSON();
    configure({ id: "toggle_task", enabled: false });
    press("Enter");
    expect(editor.getJSON()).toEqual(original);
    configure({ id: "toggle_task", hotkey: "⌘J" });
    press("Enter");
    expect(editor.getJSON()).toEqual(original);
    press("j");
    expect(editor.getAttributes("taskItem").checked).toBe(true);
  });

  it("avoids falling through to built-in marks and lets another command use their old keys", () => {
    editor.commands.selectAll();
    configure({ id: "bold", enabled: false }, { id: "strike", enabled: false });
    press("b");
    press("S", { shiftKey: true });
    expect(editor.getHTML()).toBe("<p>Try me</p>");
    configure({ id: "bold", enabled: false }, { id: "link", hotkey: "⌘B" });
    press("b");
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(editor.isActive("bold")).toBe(false);
    configure({ id: "bold", enabled: false }, { id: "toggle_task", hotkey: "⌘B" });
    press("b");
    expect(editor.isActive("bold")).toBe(false);
  });

  it("preserves ordinary typing even if a legacy editor binding contains a bare key", () => {
    configure({ id: "link", hotkey: "A" });
    expect(press("a", { metaKey: false })).toBe(false);
    expect(openLink).not.toHaveBeenCalled();
    press("l");
    expect(openLink).toHaveBeenCalledOnce();
  });

  it("guards shifted punctuation aliases and allows custom keys before structural deletion", () => {
    configure({ id: "divider", enabled: false }, { id: "link", hotkey: "⌘⌫" });
    press("_", { code: "Minus", shiftKey: true });
    press("Backspace");
    expect(openLink).toHaveBeenCalledOnce();
    expect(editor.getHTML()).toBe("<p>Try me</p>");
  });
});
