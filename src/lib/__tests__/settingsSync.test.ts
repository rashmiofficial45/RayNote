// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import {
  parseHotkey,
  matchesEvent,
  formatKeystrokeFromEvent,
  broadcastSync,
  listenToSettingsSync,
  setCapsLockHeld,
  isHyperActive,
} from "../settingsSync";

// matchesEvent treats Control and Command as distinct keys only on macOS.
vi.hoisted(() => Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" }));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));

describe("Settings Synchronization & Keystroke Utilities (settingsSync.ts)", () => {
  describe("Hotkey Parsing (parseHotkey)", () => {
    it("returns null for empty strings", () => {
      expect(parseHotkey("")).toBeNull();
    });

    it("parses single key without modifiers", () => {
      const parsed = parseHotkey("k");
      expect(parsed).toEqual({ ctrl: false, alt: false, shift: false, meta: false, key: "k" });
    });

    it("parses macOS modifiers: ⌘, ⌥, ⇧, ⌃", () => {
      expect(parseHotkey("⌘K")).toEqual({ ctrl: false, alt: false, shift: false, meta: true, key: "k" });
      expect(parseHotkey("⌥D")).toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: "d" });
      expect(parseHotkey("⇧⌘P")).toEqual({ ctrl: false, alt: false, shift: true, meta: true, key: "p" });
      expect(parseHotkey("⌃⌥Space")).toEqual({ ctrl: true, alt: true, shift: false, meta: false, key: " " });
    });

    it("parses Control key variants: ⌃F, ^F, Control+F", () => {
      expect(parseHotkey("⌃F")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "f" });
      expect(parseHotkey("^F")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "f" });
      expect(parseHotkey("Control+F")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "f" });
      expect(parseHotkey("Ctrl+F")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "f" });
    });

    it("parses Hyper key variants: ✦F, Hyper+F, Caps+F, ⇪F", () => {
      expect(parseHotkey("✦F")).toEqual({ ctrl: false, alt: false, shift: false, meta: false, hyper: true, key: "f" });
      expect(parseHotkey("Hyper+F")).toEqual({ ctrl: false, alt: false, shift: false, meta: false, hyper: true, key: "f" });
      expect(parseHotkey("Caps+F")).toEqual({ ctrl: false, alt: false, shift: false, meta: false, hyper: true, key: "f" });
      expect(parseHotkey("⇪F")).toEqual({ ctrl: false, alt: false, shift: false, meta: false, hyper: true, key: "f" });
    });

    it("normalizes special key symbols (backspace, enter, esc, arrows)", () => {
      expect(parseHotkey("⌘⌫")?.key).toBe("backspace");
      expect(parseHotkey("↵")?.key).toBe("enter");
      expect(parseHotkey("Esc")?.key).toBe("escape");
      expect(parseHotkey("↑")?.key).toBe("arrowup");
      expect(parseHotkey("↓")?.key).toBe("arrowdown");
      expect(parseHotkey("←")?.key).toBe("arrowleft");
      expect(parseHotkey("→")?.key).toBe("arrowright");
    });
  });

  describe("Hotkey Event Matching (matchesEvent)", () => {
    it("matches exact keystroke with Cmd modifier", () => {
      const event = new KeyboardEvent("keydown", { key: "k", metaKey: true });
      expect(matchesEvent(event, "⌘K")).toBe(true);
      expect(matchesEvent(event, "⌥K")).toBe(false);
    });

    it("matches a minus or plus key as the shortcut key", () => {
      expect(matchesEvent(new KeyboardEvent("keydown", { key: "-", metaKey: true }), "⌘-")).toBe(true);
      expect(matchesEvent(new KeyboardEvent("keydown", { key: "+", metaKey: true }), "⌘+")).toBe(true);
      expect(parseHotkey("Cmd+-")?.key).toBe("-");
    });

    it("matches Option keystroke (e.g. dictation ⌥D)", () => {
      const event = new KeyboardEvent("keydown", { key: "d", altKey: true });
      expect(matchesEvent(event, "⌥D")).toBe(true);
    });

    it("matches code keys when Alt key mutates character on macOS", () => {
      // On macOS, Alt+D might produce 'î' or Alt+P produce 'π'
      const event = new KeyboardEvent("keydown", { key: "î", code: "KeyD", altKey: true });
      expect(matchesEvent(event, "⌥D")).toBe(true);
    });

    it("returns false when modifiers or keys do not match", () => {
      const event = new KeyboardEvent("keydown", { key: "j", metaKey: true });
      expect(matchesEvent(event, "⌘K")).toBe(false);
    });

    it("matches Control key combinations (⌃F, ^F, Control+F)", () => {
      const eventCtrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true });
      expect(matchesEvent(eventCtrlF, "⌃F")).toBe(true);
      expect(matchesEvent(eventCtrlF, "^F")).toBe(true);
      expect(matchesEvent(eventCtrlF, "Control+F")).toBe(true);
      expect(matchesEvent(eventCtrlF, "⌘F")).toBe(false);
    });

    it("matches Hyper key when Caps Lock is held down", () => {
      expect(isHyperActive()).toBe(false);
      setCapsLockHeld(true);
      expect(isHyperActive()).toBe(true);
      const eventF = new KeyboardEvent("keydown", { key: "f" });
      expect(matchesEvent(eventF, "✦F")).toBe(true);
      expect(matchesEvent(eventF, "Hyper+F")).toBe(true);
      expect(matchesEvent(eventF, "Caps+F")).toBe(true);

      setCapsLockHeld(false);
      expect(matchesEvent(eventF, "✦F")).toBe(false);
      expect(isHyperActive()).toBe(false);
    });

    it("matches Hyper key for hardware/Karabiner 4-modifier combo", () => {
      const eventHyper = new KeyboardEvent("keydown", {
        key: "f",
        metaKey: true,
        altKey: true,
        ctrlKey: true,
        shiftKey: true,
      });
      expect(matchesEvent(eventHyper, "✦F")).toBe(true);
      expect(matchesEvent(eventHyper, "Hyper+F")).toBe(true);
    });

    it("matches Hyper key for 3-modifier combo (Cmd+Alt+Ctrl)", () => {
      const eventHyper3 = new KeyboardEvent("keydown", {
        key: "f",
        metaKey: true,
        altKey: true,
        ctrlKey: true,
      });
      expect(matchesEvent(eventHyper3, "✦F")).toBe(true);
    });
  });

  describe("Keystroke Formatting (formatKeystrokeFromEvent)", () => {
    it("identifies modifier-only key events including CapsLock (Hyper)", () => {
      const metaEvt = new KeyboardEvent("keydown", { key: "Meta", metaKey: true });
      expect(formatKeystrokeFromEvent(metaEvt)).toEqual({ isModifierOnly: true, result: "⌘" });

      const altEvt = new KeyboardEvent("keydown", { key: "Alt", altKey: true });
      expect(formatKeystrokeFromEvent(altEvt)).toEqual({ isModifierOnly: true, result: "⌥" });

      const capsEvt = new KeyboardEvent("keydown", { key: "CapsLock", code: "CapsLock" });
      expect(formatKeystrokeFromEvent(capsEvt)).toEqual({ isModifierOnly: true, result: "✦" });
    });

    it("formats Hyper combinations with CapsLock held", () => {
      setCapsLockHeld(true);
      const evt = new KeyboardEvent("keydown", { key: "f" });
      expect(formatKeystrokeFromEvent(evt)).toEqual({ isModifierOnly: false, result: "✦F" });
      setCapsLockHeld(false);
    });

    it("formats Hyper combinations with 4 hardware modifiers", () => {
      const evt = new KeyboardEvent("keydown", {
        key: "k",
        metaKey: true,
        altKey: true,
        ctrlKey: true,
        shiftKey: true,
      });
      expect(formatKeystrokeFromEvent(evt)).toEqual({ isModifierOnly: false, result: "✦K" });
    });

    it("formats combinations with standard and special keys", () => {
      const evt = new KeyboardEvent("keydown", { key: "k", metaKey: true });
      expect(formatKeystrokeFromEvent(evt)).toEqual({ isModifierOnly: false, result: "⌘K" });

      const backspaceEvt = new KeyboardEvent("keydown", { key: "Backspace", metaKey: true });
      expect(formatKeystrokeFromEvent(backspaceEvt)).toEqual({ isModifierOnly: false, result: "⌘⌫" });

      const enterEvt = new KeyboardEvent("keydown", { key: "Enter" });
      expect(formatKeystrokeFromEvent(enterEvt)).toEqual({ isModifierOnly: false, result: "↵" });

      const escEvt = new KeyboardEvent("keydown", { key: "Escape" });
      expect(formatKeystrokeFromEvent(escEvt)).toEqual({ isModifierOnly: false, result: "Esc" });
    });
  });

  describe("Settings Sync Channel", () => {
    it("releases the channel and held Hyper state with the last pane and reconnects on reopen", () => {
      const postMessage = vi.fn();
      const close = vi.fn();
      vi.stubGlobal("BroadcastChannel", class extends EventTarget {
        postMessage = postMessage;
        close = close;
      });
      const capsDown = () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "CapsLock" }));
      const first = listenToSettingsSync();
      const second = listenToSettingsSync();
      try {
        capsDown();
        first();
        expect(isHyperActive()).toBe(true);
        expect(close).not.toHaveBeenCalled();
        second();
        expect(close).toHaveBeenCalledOnce();
        expect(isHyperActive()).toBe(false);
        capsDown();
        expect(isHyperActive()).toBe(false);
        broadcastSync({ type: "notes_updated" });
        expect(postMessage).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledTimes(2);
        const reopened = listenToSettingsSync();
        try {
          capsDown();
          expect(isHyperActive()).toBe(true);
          window.dispatchEvent(new KeyboardEvent("keyup", { code: "CapsLock" }));
          expect(isHyperActive()).toBe(false);
        } finally {
          reopened();
        }
        expect(close).toHaveBeenCalledTimes(3);
      } finally {
        first();
        second();
        setCapsLockHeld(false);
        vi.unstubAllGlobals();
      }
    });

    it("broadcastSync dispatches local DOM CustomEvent", () => {
      const listener = vi.fn();
      window.addEventListener("notefast_sync_event", listener);

      broadcastSync({ type: "theme_mode", value: "light" });

      expect(listener).toHaveBeenCalled();
      const detail = listener.mock.calls[0][0].detail;
      expect(detail).toEqual({ type: "theme_mode", value: "light" });

      window.removeEventListener("notefast_sync_event", listener);
    });

    it("listenToSettingsSync invokes callbacks on sync events and unlistens cleanly", () => {
      const onThemeModeChange = vi.fn();
      const onAccentChange = vi.fn();
      const onTextOpacityChange = vi.fn();

      const unsubscribe = listenToSettingsSync({
        onThemeModeChange,
        onAccentChange,
        onTextOpacityChange,
      });

      broadcastSync({ type: "theme_mode", value: "light" });
      expect(onThemeModeChange).toHaveBeenCalledWith("light");

      broadcastSync({ type: "accent", value: "emerald" });
      expect(onAccentChange).toHaveBeenCalledWith("emerald");

      broadcastSync({ type: "text_opacity", value: 85 });
      expect(onTextOpacityChange).toHaveBeenCalledWith(85);

      // Unlisten cleanly
      unsubscribe();
      onThemeModeChange.mockClear();
      onTextOpacityChange.mockClear();

      broadcastSync({ type: "theme_mode", value: "dark" });
      expect(onThemeModeChange).not.toHaveBeenCalled();
      broadcastSync({ type: "text_opacity", value: 90 });
      expect(onTextOpacityChange).not.toHaveBeenCalled();
    });
  });
});
