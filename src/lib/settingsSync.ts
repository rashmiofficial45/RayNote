import { isValidZoom, ZOOM_KEYS, ZOOM_MODE_KEY, type ZoomMode } from "./zoom";
import { emit, listen, UnlistenFn } from "@tauri-apps/api/event";
import {
  ThemeMode,
  AccentColor,
  applyThemeMode,
  applyAccent,
  applyFont,
  applyTextOpacity,
  applyGlassClarity,
} from "./theme";

export type SettingsSyncPayload =
  | { type: "theme_mode"; value: ThemeMode }
  | { type: "accent"; value: AccentColor }
  | { type: "font"; value: string }
  | { type: "text_opacity"; value: number }
  | { type: "glass_clarity"; value: number; changedAt: number }
  | { type: "zoom"; mode: ZoomMode; value: number }
  | { type: "zoom_mode"; value: ZoomMode }
  | { type: "esc_loses_focus"; value: boolean }
  | { type: "always_on_top"; value: boolean }
  | { type: "menu_bar"; value: boolean }
  | { type: "commands_config"; value: any }
  | { type: "aliases_config"; value: Record<string, string> }
  | { type: "notes_cleared" }
  | { type: "notes_updated" }
  | { type: "flush_requested" };

const TAURI_EVENT_NAME = "notefast://settings-sync";
const BROADCAST_CHANNEL_NAME = "notefast_settings_channel";

// Both inter-window transports can deliver the same change. Keep only a
// bounded set of recent identifiers, never the payloads or command arrays.
type SyncMessage = SettingsSyncPayload & { syncId?: string };
const sender = Math.random().toString(36).slice(2);
let sequence = 0;
const recentIds = new Set<string>();
function remember(id: string) {
  recentIds.add(id);
  if (recentIds.size > 128) recentIds.delete(recentIds.values().next().value!);
}

let broadcastChannel: BroadcastChannel | null = null;
function openChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || !("BroadcastChannel" in window)) return null;
  try {
    return new BroadcastChannel(BROADCAST_CHANNEL_NAME);
  } catch (err) {
    console.warn("BroadcastChannel initialization skipped:", err);
    return null;
  }
}

/**
 * Broadcasts a settings change across all windows/webviews instantly:
 * 1. Tauri Inter-window event (emit)
 * 2. Web BroadcastChannel (cross-tab / cross-webview)
 * 3. Local window DOM CustomEvent
 */
export function broadcastSync(payload: SettingsSyncPayload): void {
  if (typeof window === "undefined") return;
  const message = { ...payload, syncId: sender + "-" + ++sequence };
  remember(message.syncId);

  // 1. Dispatch local DOM custom event for in-window components
  try {
    window.dispatchEvent(
      new CustomEvent("notefast_sync_event", { detail: payload })
    );
  } catch {}

  // A one-off sender does not need a persistent receiving channel.
  const temporary = broadcastChannel ? null : openChannel();
  try {
    (broadcastChannel ?? temporary)?.postMessage(message);
  } catch {
    // The Tauri transport below can still deliver this change.
  } finally {
    temporary?.close();
  }

  // 3. Tauri multi-window application bus
  try {
    emit(TAURI_EVENT_NAME, message).catch(() => {});
  } catch {}
}

export interface SettingsSyncCallbacks {
  onThemeModeChange?: (mode: ThemeMode) => void;
  onAccentChange?: (accent: AccentColor) => void;
  onFontChange?: (fontId: string) => void;
  onTextOpacityChange?: (opacity: number) => void;
  onZoomChange?: (zoom: number, mode: ZoomMode) => void;
  onZoomModeChange?: (mode: ZoomMode) => void;
  onEscLosesFocusChange?: (val: boolean) => void;
  onMenuBarChange?: (value: boolean) => void;
  onAlwaysOnTopChange?: (val: boolean) => void;
  onCommandsConfigChange?: (commands: any) => void;
  onAliasesConfigChange?: (aliases: Record<string, string>) => void;
  onNotesCleared?: () => void;
  onNotesUpdated?: () => void;
  onFlushRequested?: () => void;
}

const subscribers = new Set<(payload: SettingsSyncPayload) => void>();
let disconnect: (() => void) | undefined;

/** Each webview owns one set of transport listeners and one appearance effect. */
export function listenToSettingsSync(callbacks?: SettingsSyncCallbacks): () => void {
  if (typeof window === "undefined") return () => {};
  const notify = (payload: SettingsSyncPayload) => {
    switch (payload.type) {
      case "theme_mode":
        callbacks?.onThemeModeChange?.(payload.value);
        break;
      case "accent":
        callbacks?.onAccentChange?.(payload.value);
        break;
      case "font":
        callbacks?.onFontChange?.(payload.value);
        break;
      case "text_opacity":
        callbacks?.onTextOpacityChange?.(payload.value);
        break;
      case "zoom":
        if (isValidZoom(payload.value)) callbacks?.onZoomChange?.(payload.value, payload.mode);
        break;
      case "zoom_mode":
        callbacks?.onZoomModeChange?.(payload.value);
        break;
      case "esc_loses_focus":
        callbacks?.onEscLosesFocusChange?.(payload.value);
        break;
      case "menu_bar":
        callbacks?.onMenuBarChange?.(payload.value);
        break;
      case "always_on_top":
        callbacks?.onAlwaysOnTopChange?.(payload.value);
        break;
      case "commands_config":
        callbacks?.onCommandsConfigChange?.(payload.value);
        break;
      case "aliases_config":
        callbacks?.onAliasesConfigChange?.(payload.value);
        break;
      case "notes_cleared":
        callbacks?.onNotesCleared?.();
        break;
      case "notes_updated":
        callbacks?.onNotesUpdated?.();
        break;
      case "flush_requested":
        callbacks?.onFlushRequested?.();
        break;
    }
  };

  subscribers.add(notify);
  disconnect ??= connect();
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) {
      disconnect?.();
      disconnect = undefined;
    }
  };
}

function handlePayload(payload: SyncMessage) {
  if (!payload?.type) return;
  if (payload.syncId) {
    if (recentIds.has(payload.syncId)) return;
    remember(payload.syncId);
  }

  switch (payload.type) {
    case "theme_mode": applyThemeMode(payload.value); break;
    case "accent": applyAccent(payload.value); break;
    case "font": applyFont(payload.value); break;
    case "text_opacity": applyTextOpacity(payload.value); break;
    case "glass_clarity": applyGlassClarity(payload.value, payload.changedAt); break;
  }
  for (const notify of [...subscribers]) {
    try { notify(payload); }
    catch (error) { console.error("Settings subscriber failed", error); }
  }
}

function connect() {
  let unlistenTauri: UnlistenFn | null = null;
  let isCleanedUp = false;
  window.addEventListener("keydown", trackCapsLock, true);
  window.addEventListener("keyup", trackCapsLock, true);
  window.addEventListener("blur", resetCapsLock);

  // 1. Listen via Tauri Event bus
  listen<SyncMessage>(TAURI_EVENT_NAME, (event) => {
    if (isCleanedUp) return;
    handlePayload(event.payload);
  })
    .then((unlisten) => {
      if (isCleanedUp) {
        unlisten();
      } else {
        unlistenTauri = unlisten;
      }
    })
    .catch(() => {});

  // 2. Listen via BroadcastChannel
  const handleBcMessage = (e: MessageEvent) => {
    if (isCleanedUp) return;
    if (e.data) {
      handlePayload(e.data as SettingsSyncPayload);
    }
  };
  broadcastChannel = openChannel();
  broadcastChannel?.addEventListener("message", handleBcMessage);

  // 3. Listen via local DOM custom event
  const handleDomEvent = (e: Event) => {
    if (isCleanedUp) return;
    const custom = e as CustomEvent<SettingsSyncPayload>;
    if (custom.detail) {
      handlePayload(custom.detail);
    }
  };
  window.addEventListener("notefast_sync_event", handleDomEvent);

  // 4. Fallback: StorageEvent
  const handleStorage = (e: StorageEvent) => {
    if (isCleanedUp) return;
    if (e.key === "notefast_theme_mode" && e.newValue) {
      handlePayload({ type: "theme_mode", value: e.newValue as ThemeMode });
    } else if (e.key === "notefast_accent_color" && e.newValue) {
      handlePayload({ type: "accent", value: e.newValue as AccentColor });
    } else if (e.key === "notefast_font" && e.newValue) {
      handlePayload({ type: "font", value: e.newValue });
    } else if (e.key === "notefast_text_opacity" && e.newValue) {
      const parsed = parseInt(e.newValue, 10);
      if (!isNaN(parsed)) handlePayload({ type: "text_opacity", value: parsed });
    } else if ((e.key === ZOOM_KEYS.windowed || e.key === ZOOM_KEYS.fullscreen) && e.newValue) {
      const mode = e.key === ZOOM_KEYS.fullscreen ? "fullscreen" : "windowed";
      handlePayload({ type: "zoom", mode, value: Number(e.newValue) });
    } else if (e.key === ZOOM_MODE_KEY && (e.newValue === "windowed" || e.newValue === "fullscreen")) {
      handlePayload({ type: "zoom_mode", value: e.newValue });
    } else if (e.key === "notefast_esc_loses_focus" && e.newValue) {
      handlePayload({ type: "esc_loses_focus", value: e.newValue === "true" });
    } else if (e.key === "notefast_show_menubar" && e.newValue) {
      handlePayload({ type: "menu_bar", value: e.newValue === "true" });
    } else if (e.key === "notefast_always_on_top" && e.newValue) {
      handlePayload({ type: "always_on_top", value: e.newValue === "true" });
    } else if (e.key === "notefast_commands_config" && e.newValue) {
      try {
        handlePayload({ type: "commands_config", value: JSON.parse(e.newValue) });
      } catch {}
    }
  };
  window.addEventListener("storage", handleStorage);

  return () => {
    isCleanedUp = true;
    if (unlistenTauri) {
      unlistenTauri();
    }
    if (broadcastChannel) {
      broadcastChannel.removeEventListener("message", handleBcMessage);
      broadcastChannel.close();
      broadcastChannel = null;
    }
    window.removeEventListener("keydown", trackCapsLock, true);
    window.removeEventListener("keyup", trackCapsLock, true);
    window.removeEventListener("blur", resetCapsLock);
    resetCapsLock();
    window.removeEventListener("notefast_sync_event", handleDomEvent);
    window.removeEventListener("storage", handleStorage);
  };
}

export interface ParsedHotkey {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  hyper?: boolean;
  key: string;
}

let isCapsLockHeld = false;

function trackCapsLock(event: KeyboardEvent) {
  if (event.code === "CapsLock" || event.key === "CapsLock") {
    isCapsLockHeld = event.type === "keydown";
  }
}

function resetCapsLock() {
  isCapsLockHeld = false;
}

/**
 * Manually toggle or set Caps Lock held state (useful for tests and synthetic events).
 */
export function setCapsLockHeld(held: boolean) {
  isCapsLockHeld = held;
}

/**
 * Returns whether Hyper key is currently active:
 * 1. Physical Caps Lock key held down, OR
 * 2. Karabiner / Hardware Hyper key sending all 4 modifiers (Cmd+Opt+Ctrl+Shift) or 3 modifiers (Cmd+Opt+Ctrl), OR
 * 3. Synthetic getModifierState("Hyper")
 */
export function isHyperActive(e?: KeyboardEvent): boolean {
  if (isCapsLockHeld) return true;
  if (!e) return false;
  if (e.code === "CapsLock" || e.key === "CapsLock") return true;

  // Karabiner/hardware Hyper key sends 4 modifiers (Cmd+Opt+Ctrl+Shift) or 3 modifiers (Cmd+Opt+Ctrl)
  const is4Mod = e.metaKey && e.altKey && e.ctrlKey && e.shiftKey;
  const is3Mod = e.metaKey && e.altKey && e.ctrlKey;
  const isStateHyper = typeof e.getModifierState === "function" && e.getModifierState("Hyper");
  return Boolean(is4Mod || is3Mod || isStateHyper);
}

export function parseHotkey(hotkeyStr: string): ParsedHotkey | null {
  if (!hotkeyStr) return null;

  const hyper =
    hotkeyStr.includes("✦") ||
    hotkeyStr.includes("✧") ||
    hotkeyStr.includes("⇪") ||
    /\b(hyper|caps|capslock)\b/i.test(hotkeyStr);

  const ctrl =
    hotkeyStr.includes("⌃") ||
    hotkeyStr.includes("^") ||
    /\b(ctrl|control)\b/i.test(hotkeyStr);

  const alt =
    hotkeyStr.includes("⌥") ||
    /\b(alt|opt|option)\b/i.test(hotkeyStr);

  const shift =
    hotkeyStr.includes("⇧") ||
    /\bshift\b/i.test(hotkeyStr);

  const meta =
    hotkeyStr.includes("⌘") ||
    /\b(cmd|command|meta)\b/i.test(hotkeyStr);

  let rawKey = hotkeyStr
    .replace(/[⌃⌥⇧⌘✦✧⇪^]/g, "")
    .replace(/\b(hyper|capslock|caps|control|ctrl|command|cmd|shift|option|opt|alt)\b/gi, "")
    .trim()
    .toLowerCase();

  // Separators may precede the key, but a trailing + or - can itself be the key.
  if (rawKey.length > 1) {
    const last = rawKey[rawKey.length - 1];
    rawKey = last === "+" || last === "-" ? last : rawKey.replace(/[+-]/g, "").trim();
  }

  if (rawKey === "⌫" || rawKey === "backspace") rawKey = "backspace";
  else if (rawKey === "space" || rawKey === "spacebar") rawKey = " ";
  else if (rawKey === "esc" || rawKey === "escape") rawKey = "escape";
  else if (rawKey === "enter" || rawKey === "return" || rawKey === "↵") rawKey = "enter";
  else if (rawKey === "tab") rawKey = "tab";
  else if (rawKey === "↑") rawKey = "arrowup";
  else if (rawKey === "↓") rawKey = "arrowdown";
  else if (rawKey === "←") rawKey = "arrowleft";
  else if (rawKey === "→") rawKey = "arrowright";

  const result: ParsedHotkey = { ctrl, alt, shift, meta, key: rawKey };
  if (hyper) {
    result.hyper = true;
  }
  return result;
}

export function matchesEvent(e: KeyboardEvent, hotkeyStr: string): boolean {
  // A legacy setting can also arrive over the live window sync channel.
  if (!hotkeyStr || typeof hotkeyStr !== "string" ||
      (!e.metaKey && !e.ctrlKey && !e.altKey && !isHyperActive(e))) return false;
  const parsed = parseHotkey(hotkeyStr);
  if (!parsed) return false;

  const eventKey = e.key.toLowerCase();
  const codeKey =
    e.code && e.code.startsWith("Key")
      ? e.code.replace("Key", "").toLowerCase()
      : e.code && e.code.startsWith("Digit")
      ? e.code.replace("Digit", "").toLowerCase()
      : e.code === "Minus" ? "-"
      : e.code === "Period" ? "."
      : "";

  const keyMatches =
    parsed.key === eventKey ||
    (Boolean(codeKey) && codeKey === parsed.key) ||
    ((parsed.key === "=" || parsed.key === "+") && (eventKey === "=" || eventKey === "+")) ||
    ((parsed.key === "/" || parsed.key === "?") && (eventKey === "/" || eventKey === "?"));

  if (!keyMatches) return false;

  // Hyper key matching: if hotkey is defined with Hyper (✦ / Hyper / Caps Lock)
  if (parsed.hyper) {
    return isHyperActive(e);
  }

  // If Hyper (Caps Lock or 4-mod Hyper) is active but this shortcut did NOT ask for Hyper,
  // do not accidentally trigger standard non-hyper shortcuts unless it explicitly requested all modifiers
  const hyperNow = isHyperActive(e);
  if (hyperNow && !parsed.hyper && !(parsed.meta && parsed.alt && parsed.ctrl && parsed.shift)) {
    return false;
  }

  // On macOS, Control (⌃) and Command (⌘) are distinct modifier keys
  const isMac =
    (typeof process !== "undefined" && process.platform === "darwin") ||
    (typeof navigator !== "undefined" &&
      (/Macintosh|Mac OS X|iPhone|iPad/i.test(navigator.userAgent) ||
        (typeof navigator.platform === "string" && navigator.platform.startsWith("Mac"))));

  const isMeta = isMac
    ? e.metaKey
    : e.metaKey || (e.ctrlKey && !e.metaKey && !parsed.ctrl);

  const isCtrl = isMac ? e.ctrlKey : parsed.ctrl ? e.ctrlKey : false;

  if (parsed.meta !== isMeta) return false;
  if (parsed.shift !== e.shiftKey) return false;
  if (parsed.alt !== e.altKey) return false;
  if (parsed.ctrl !== isCtrl) return false;

  return true;
}

export function getKeystrokeModifierString(e: KeyboardEvent): string {
  if (isHyperActive(e)) {
    return "✦";
  }
  let mods = "";
  if (e.ctrlKey) mods += "⌃";
  if (e.altKey) mods += "⌥";
  if (e.shiftKey) mods += "⇧";
  if (e.metaKey) mods += "⌘";
  return mods;
}

export function formatKeystrokeFromEvent(e: KeyboardEvent): { isModifierOnly: boolean; result: string } {
  const isCaps = e.code === "CapsLock" || e.key === "CapsLock";
  const isModifierKey = ["Meta", "Control", "Alt", "Shift"].includes(e.key) || isCaps;
  const hyperNow = isHyperActive(e) || isCaps;

  if (isModifierKey) {
    if (hyperNow) {
      return { isModifierOnly: true, result: "✦" };
    }
    const mods = getKeystrokeModifierString(e);
    return { isModifierOnly: true, result: mods };
  }

  const mods = getKeystrokeModifierString(e);
  // Option can produce a dead key or a different character on macOS.
  const physical = e.code?.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1];
  if (physical) return { isModifierOnly: false, result: mods + physical };
  let keySymbol = "";
  switch (e.key) {
    case "ArrowUp":
      keySymbol = "↑";
      break;
    case "ArrowDown":
      keySymbol = "↓";
      break;
    case "ArrowLeft":
      keySymbol = "←";
      break;
    case "ArrowRight":
      keySymbol = "→";
      break;
    case "Enter":
      keySymbol = "↵";
      break;
    case " ":
    case "Spacebar":
      keySymbol = "Space";
      break;
    case "Backspace":
      keySymbol = "⌫";
      break;
    case "Tab":
      keySymbol = "Tab";
      break;
    case "Escape":
      keySymbol = "Esc";
      break;
    default:
      if (e.key.length === 1) {
        keySymbol = e.key.toUpperCase();
      } else {
        keySymbol = e.key;
      }
      break;
  }

  return { isModifierOnly: false, result: mods ? `${mods}${keySymbol}` : keySymbol };
}


/** Convert a recorded UI hotkey into the native shortcut parser format. */
export function nativeShortcut(hotkey: string): string {
  // The OS shortcut registrar receives the physical four-modifier chord.
  const parsed = parseHotkey(hotkey);
  if (parsed?.hyper) parsed.ctrl = parsed.alt = parsed.shift = parsed.meta = true;
  if (!parsed?.key || !(parsed.meta || parsed.ctrl || parsed.alt)) throw new Error("Global shortcuts need a modifier and a key");
  const keys: Record<string, string> = { " ": "Space", arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right", backspace: "Backspace", enter: "Enter", escape: "Escape" };
  return [parsed.ctrl && "Control", parsed.alt && "Alt", parsed.shift && "Shift", parsed.meta && "CommandOrControl", keys[parsed.key] || parsed.key.toUpperCase()].filter(Boolean).join("+");
}
