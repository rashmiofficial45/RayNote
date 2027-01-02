import { updateGlass } from "./components/updateGlass";
import { SettingsNavigation, settingsPanes, type SettingsPane } from "./components/SettingsNavigation";
import { SoftwareUpdates } from "./components/SoftwareUpdates";
import { WhatsNewList } from "./components/WhatsNew";
import { whatsNew } from "./lib/whatsNew";
import { SHOW_SOFTWARE_UPDATES_EVENT, useAppUpdateState } from "./lib/appUpdates";
import { WebBrowserSetting } from "./components/WebBrowserSetting";
import { GlassClaritySlider } from "./components/GlassClaritySlider";
import { sliderHaptic } from "./lib/haptics";
import { DEFAULT_ZOOM, readZoom, ZOOM_KEYS, type ZoomMode } from "./lib/zoom";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "./lib/storage";
import { requestEditorFlush } from "./lib/editorFlush";
import { requestClearAllNotes } from "./lib/noteDeletion";
import React, { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { useRevealWindow } from "./lib/useRevealWindow";
import {
  ChevronsUpDown,
  Maximize2,
  HardDrive,
  RotateCcw,
  Minus,
  Plus,
  Check,
  FileDown,
  FileText,
  Trash2,
  Sparkles,
  Search,
  X,
  Command,
  Bold,
  Pencil,
} from "lucide-react";
import {
  ThemeMode,
  AccentColor,
  ACCENT_OPTIONS,
  FONT_OPTIONS,
  getStoredThemeMode,
  setStoredThemeMode,
  getStoredAccent,
  setStoredAccent,
  getStoredFont,
  setStoredFont,
  getStoredTextOpacity,
  setStoredTextOpacity,
  applyGlassClarity,
  getStoredGlassClarity,
  initTheme,
} from "./lib/theme";
import {
  closeSettingsWindow,
  getStorageStats,
  StorageStats,
  exportAllNotesFromDb,
} from "./lib/db";
import {
  broadcastSync,
  listenToSettingsSync,
  formatKeystrokeFromEvent,
  getKeystrokeModifierString,
  nativeShortcut,
} from "./lib/settingsSync";
import {
  ALL_PALETTE_COMMANDS,
  getDefaultAliases,
  getStoredAliases,
  setStoredAliases,
} from "./lib/aliases";

import {
  DEFAULT_COMMANDS,
  CommandRow,
  getStoredCommandsConfig,
  saveCommandsConfig,
  detectShortcutConflict,
  splitHotkeyToKeys,
  shortcutValidationError,
} from "./lib/commandsConfig";

const APPEARANCE_OPTIONS = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
] as const;

function AppearancePreview({ mode }: { mode: ThemeMode }) {
  return (
    <span className="settings-theme-preview relative block w-full overflow-hidden rounded-lg aspect-[1.8] border border-black/15" aria-hidden="true">
      {mode !== "dark" && <span className="settings-theme-sketch settings-theme-sketch-light" />}
      {mode !== "light" && (
        <span className={`settings-theme-sketch settings-theme-sketch-dark ${mode === "system" ? "[clip-path:inset(0_0_0_50%)]" : ""}`} />
      )}
    </span>
  );
}

const databaseSizeFormatter = new Intl.NumberFormat(undefined, {
  style: "unit",
  unit: "megabyte",
  maximumFractionDigits: 1,
});

const COMMAND_SECTIONS = [
  { title: "Application & Window Commands", category: "commands", icon: Command },
  { title: "Text Formatting", category: "formatting", icon: Bold },
  { title: "Document Editing", category: "editing", icon: Pencil },
  { title: "Extensions & Features", category: "extensions", icon: Sparkles },
] as const;

const ALIAS_ID_MAP: Record<string, string> = {
  create: "new-note",
  browse: "browse-notes",
  find: "find-in-note",
  duplicate: "duplicate-note",
  pin: "pin-note",
  delete: "delete-note",
  next_note: "next-note",
  prev_note: "prev-note",
  history_back: "history-back",
  history_forward: "history-forward",
  copy_markdown: "copy-md",
  copy_deeplink: "copy-deeplink",
  export_note: "export-single",
  zoom_in: "zoom-in-step",
  zoom_out: "zoom-out-step",
  reset_zoom: "zoom-reset-step",
  shortcuts_help: "shortcuts-sheet",
  toggle_fullscreen: "toggle-fullscreen",
  settings: "open-full-settings",
  hide: "hide-window",
  quit: "quit-app",
};

interface SettingsSession {
  open: boolean;
  updates: boolean;
}

export default function SettingsApp() {
  const [session, setSession] = useState(() => ({
    open: true,
    updates: new URLSearchParams(window.location.search).get("section") === "updates",
    id: 0,
  }));

  // Explicit close disposes the pane and its subscriptions. Minimize leaves
  // them mounted. A new key also handles close and reopen in one React batch.
  React.useLayoutEffect(() => {
    let disposed = false;
    const subscription = listen<SettingsSession>("settings-session", ({ payload }) => {
      if (disposed) return;
      if (payload.open) applyGlassClarity(getStoredGlassClarity());
      setSession(previous => ({ ...payload, id: previous.id + 1 }));
    }, { target: "settings" }).catch(error => {
      console.error("Could not listen for Settings sessions:", error);
    });
    return () => {
      disposed = true;
      void subscription.then(stop => stop?.()).catch(() => {});
    };
  }, []);

  return session.open ? <SettingsContent key={session.id} updates={session.updates} /> : null;
}

function SettingsContent({ updates }: { updates: boolean }) {
  const [updateNavigation, setUpdateNavigation] = useState(updates ? 1 : 0);
  // Restore most recently viewed pane (Apple standard)
  const [activePane, setActivePane] = useState<SettingsPane>(() => {
    if (updateNavigation) return "about";
    const saved = safeLocalStorageGetItem("notefast_settings_active_pane") as string | null;
    if (saved === "aliases") return "commands";
    return settingsPanes.find(pane => pane.id === saved)?.id ?? "general";
  });

  const update = useAppUpdateState();
  const applyingUpdate = update?.status.kind === "downloading" ||
    update?.status.kind === "verifying" || update?.status.kind === "installing";

  // Appearance & Theme State
  const [themeMode, setThemeMode] = useState<ThemeMode>(getStoredThemeMode);
  const [accent, setAccent] = useState<AccentColor>(getStoredAccent);
  const [fontFamily, setFontFamily] = useState<string>(getStoredFont);
  const [textOpacity, setTextOpacity] = useState<number>(getStoredTextOpacity);

  const [zoomLevels, setZoomLevels] = useState(() => ({
    windowed: readZoom("windowed"),
    fullscreen: readZoom("fullscreen"),
  }));

  // Toggles State
  const [showMenuBar, setShowMenuBar] = useState<boolean>(() => {
    return safeLocalStorageGetItem("notefast_show_menubar") !== "false";
  });
  const [escLosesFocus, setEscLosesFocus] = useState<boolean>(() => {
    return safeLocalStorageGetItem("notefast_esc_loses_focus") === "true";
  });

  // Commands state
  const [commands, setCommands] = useState<CommandRow[]>(() => {
    return getStoredCommandsConfig();
  });

  // Aliases state
  const [aliases, setAliases] = useState<Record<string, string>>(getStoredAliases);
  const commandSearchRef = useRef<HTMLInputElement>(null);
  const [aliasSearch, setAliasSearch] = useState("");
  const [editingAliasId, setEditingAliasId] = useState<string | null>(null);
  const [editingAliasValue, setEditingAliasValue] = useState("");
  const aliasInputRef = useRef<HTMLInputElement>(null);

  // State for recording custom shortcuts
  const [recordingCommandId, setRecordingCommandId] = useState<string | null>(null);
  const [recordedModifiers, setRecordedModifiers] = useState<string>("");

  // Storage Stats
  const [storageStats, setStorageStats] = useState<StorageStats | null>(null);
  const storageRequest = useRef(0);
  const [isClearing, setIsClearing] = useState(false);
  const [clearAgreed, setClearAgreed] = useState(false);
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  const setActionMessage = useCallback((text: string) => setNotice({ text }), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const headerRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const scrollPositions = useRef<Partial<Record<SettingsPane, number>>>({});
  const [navigationReady, setNavigationReady] = useState(false);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    listen(SHOW_SOFTWARE_UPDATES_EVENT, () => {
      if (disposed) return;
      setRecordingCommandId(null);
      setEditingAliasId(null);
      setActivePane("about");
      setUpdateNavigation(request => request + 1);
    }).then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(() => {}).finally(() => {
      if (!disposed) setNavigationReady(true);
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  React.useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    content.scrollTop = scrollPositions.current[activePane] ?? 0;
  }, [activePane]);

  const filterCommands = (value: string) => {
    setAliasSearch(value);
    if (contentRef.current) contentRef.current.scrollTop = 0;
  };

  React.useLayoutEffect(() => {
    if (updateNavigation) {
      contentRef.current?.querySelector("#software-updates")?.scrollIntoView({ block: "nearest" });
    }
  }, [updateNavigation]);

  // The theme and the selected pane must commit before the window is shown.
  React.useLayoutEffect(initTheme, []);
  useRevealWindow(navigationReady);

  // Initialize real-time sync listeners on mount.
  useEffect(() => {
    const stopSync = listenToSettingsSync({
      onThemeModeChange: setThemeMode,
      onAccentChange: setAccent,
      onFontChange: setFontFamily,
      onTextOpacityChange: setTextOpacity,
      onZoomChange: (value, mode) => setZoomLevels((levels) =>
        levels[mode] === value ? levels : { ...levels, [mode]: value }),
      onMenuBarChange: setShowMenuBar,
      onEscLosesFocusChange: setEscLosesFocus,
      onCommandsConfigChange: setCommands,
      onAliasesConfigChange: (newAliases) => {
        setAliases(newAliases || {});
      },
    });
    return stopSync;
  }, []);

  const startWindowDrag = (event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest("button, input, select, textarea, label")) return;

    event.preventDefault();
    window.getSelection()?.removeAllRanges();
    invoke("start_native_drag").catch((error) => {
      console.error("Unable to drag Settings window", error);
    });
  };

  const loadStorageStats = useCallback(async () => {
    const request = ++storageRequest.current;
    try {
      const stats = await getStorageStats();
      if (request === storageRequest.current) setStorageStats(stats);
    } catch (err) {
      console.error("Failed to load storage stats:", err);
    }
  }, []);

  useEffect(() => {
    if (activePane !== "storage") return;
    void loadStorageStats();
    window.addEventListener("focus", loadStorageStats);
    const stopSync = listenToSettingsSync({
      onNotesUpdated: loadStorageStats,
      onNotesCleared: loadStorageStats,
    });
    return () => {
      storageRequest.current++;
      window.removeEventListener("focus", loadStorageStats);
      stopSync();
    };
  }, [activePane, loadStorageStats]);

  const handlePaneChange = (pane: SettingsPane) => {
    if (pane === activePane) return;
    if (contentRef.current) scrollPositions.current[activePane] = contentRef.current.scrollTop;
    setNotice(null);
    setActivePane(pane);
    safeLocalStorageSetItem("notefast_settings_active_pane", pane);
  };

  const startRecording = (id: string) => {
    setRecordingCommandId(id);
    setRecordedModifiers("");
  };

  const shortcutChangePendingRef = useRef(false);
  const hasShortcutConflict = useCallback((hotkey: string, id: string) => {
    const conflict = detectShortcutConflict(hotkey, id, commands);
    if (conflict) {
      const message = `"${hotkey}" is already assigned to "${conflict.title}".`;
      setActionMessage(message);
    }
    return Boolean(conflict);
  }, [commands]);

  const handleUpdateHotkey = useCallback(async (id: string, newHotkey: string) => {
    if (shortcutChangePendingRef.current || hasShortcutConflict(newHotkey, id)) return;
    const isReset = DEFAULT_COMMANDS.some(command => command.id === id && command.hotkey === newHotkey);
    const error = !isReset && shortcutValidationError(newHotkey, id);
    if (error) {
      setActionMessage(error);
      return;
    }

    if (id === "toggle") {
      shortcutChangePendingRef.current = true;
      try {
        const native = nativeShortcut(newHotkey);
        const enabled = commands.find(c => c.id === id)?.enabled !== false;
        await invoke("set_toggle_shortcut", { shortcut: enabled ? native : null });
      } catch (err) {
        console.warn("Invalid global shortcut:", err);
        setActionMessage(err instanceof Error ? err.message : "Invalid global shortcut");
        return;
      } finally { shortcutChangePendingRef.current = false; }
    }
    setCommands((prev) => {
      const updated = prev.map((c) => (c.id === id ? { ...c, hotkey: newHotkey } : c));
      safeLocalStorageSetItem("notefast_commands_config", JSON.stringify(updated));
      broadcastSync({ type: "commands_config", value: updated });
      return updated;
    });
  }, [commands, hasShortcutConflict]);

  const handleResetHotkey = useCallback((id: string) => {
    const defaultCmd = DEFAULT_COMMANDS.find((c) => c.id === id);
    if (!defaultCmd) return;
    handleUpdateHotkey(id, defaultCmd.hotkey);
  }, [handleUpdateHotkey]);

  // Shortcut recording key listener
  useEffect(() => {
    if (!recordingCommandId) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      // Escape cancels recording
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecordingCommandId(null);
        setRecordedModifiers("");
        return;
      }

      // Backspace or Delete resets to default
      if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        handleResetHotkey(recordingCommandId);
        setRecordingCommandId(null);
        setRecordedModifiers("");
        return;
      }

      const { isModifierOnly, result } = formatKeystrokeFromEvent(e);

      if (isModifierOnly) {
        setRecordedModifiers(result);
        return;
      }

      if (result) {
        handleUpdateHotkey(recordingCommandId, result);
        setRecordingCommandId(null);
        setRecordedModifiers("");
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const mods = getKeystrokeModifierString(e);
      setRecordedModifiers(mods);
    };

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".settings-cmd-kbd")) {
        setRecordingCommandId(null);
        setRecordedModifiers("");
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("mousedown", handleMouseDown, true);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("mousedown", handleMouseDown, true);
    };
  }, [recordingCommandId, handleUpdateHotkey, handleResetHotkey]);

  // Aliases management handlers
  const handleStartEditAlias = (cmdId: string) => {
    setEditingAliasId(cmdId);
    setEditingAliasValue(aliases[cmdId] || "");
  };

  const handleSaveAlias = (cmdId: string, val: string) => {
    const clean = val.trim().toLowerCase().replace(/\s+/g, "-");
    const updated = { ...aliases };
    const altId = ALIAS_ID_MAP[cmdId] || Object.keys(ALIAS_ID_MAP).find((k) => ALIAS_ID_MAP[k] === cmdId);
    if (clean) {
      updated[cmdId] = clean;
      if (altId) updated[altId] = clean;
    } else {
      delete updated[cmdId];
      if (altId) delete updated[altId];
    }
    setAliases(updated);
    setStoredAliases(updated);
    broadcastSync({ type: "aliases_config", value: updated });
    setEditingAliasId(null);
    const target = commands.find((c) => c.id === cmdId) || ALL_PALETTE_COMMANDS.find((c) => c.id === cmdId);
    if (target) {
      const title = "title" in target ? target.title : target.label;
      setActionMessage(clean ? `Alias for "${title}" set to "${clean}"` : `Alias for "${title}" removed`);
    }
  };

  const handleClearAlias = (cmdId: string) => {
    const updated = { ...aliases };
    const altId = ALIAS_ID_MAP[cmdId] || Object.keys(ALIAS_ID_MAP).find((k) => ALIAS_ID_MAP[k] === cmdId);
    delete updated[cmdId];
    if (altId) delete updated[altId];
    setAliases(updated);
    setStoredAliases(updated);
    broadcastSync({ type: "aliases_config", value: updated });
    const target = commands.find((c) => c.id === cmdId) || ALL_PALETTE_COMMANDS.find((c) => c.id === cmdId);
    if (target) {
      const title = "title" in target ? target.title : target.label;
      setActionMessage(`Alias cleared for "${title}"`);
    }
  };

  const handleResetAllCommandsAndAliases = () => {
    setCommands(DEFAULT_COMMANDS);
    saveCommandsConfig(DEFAULT_COMMANDS);
    broadcastSync({ type: "commands_config", value: DEFAULT_COMMANDS });
    const defaults = getDefaultAliases();
    setAliases(defaults);
    setStoredAliases(defaults);
    broadcastSync({ type: "aliases_config", value: defaults });
    setActionMessage("Reset all shortcuts and aliases to defaults");
  };

  // Keyboard shortcut handler inside Settings (⌘W to close, ⌘, to keep, Esc to close, ⌘1–4 for sections)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't intercept while recording a shortcut or editing an alias
      if (recordingCommandId !== null || editingAliasId !== null) return;

      const isCmd = e.metaKey || e.ctrlKey;
      if (isCmd && (e.key === "w" || e.key === "W")) {
        e.preventDefault();
        closeSettingsWindow();
        return;
      }
      if (e.key === "Escape") {
        if (e.target instanceof Element && e.target.closest("#web-browser-options")) return;
        e.preventDefault();
        closeSettingsWindow();
        return;
      }
      if (isCmd && e.key === ",") {
        e.preventDefault();
        return;
      }
      if (isCmd && e.key.toLowerCase() === "f" && activePane === "commands" && !applyingUpdate) {
        e.preventDefault();
        const search = commandSearchRef.current;
        search?.focus();
        search?.select();
        return;
      }
      const pane = settingsPanes[Number(e.key) - 1];
      if (isCmd && pane && !applyingUpdate) {
        e.preventDefault();
        if (headerRef.current?.contains(document.activeElement)) {
          headerRef.current.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item")[Number(e.key) - 1]?.focus();
        }
        handlePaneChange(pane.id);
        return;
      }

      // Let controls handle Space, navigation, and text editing themselves.
      if (activePane !== "commands" || applyingUpdate || isCmd || e.altKey ||
          e.defaultPrevented || e.isComposing || e.key === " " || Array.from(e.key).length !== 1) return;
      if (e.target instanceof HTMLElement &&
          (e.target.isContentEditable || e.target.closest("input, textarea, select"))) return;

      const search = commandSearchRef.current;
      if (!search || document.activeElement === search) return;
      e.preventDefault();
      search.focus({ preventScroll: true });
      filterCommands(search.value + e.key);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [activePane, recordingCommandId, editingAliasId, applyingUpdate]);

  // Synchronize Theme Changes
  const handleThemeModeChange = (mode: ThemeMode) => {
    setThemeMode(mode);
    setStoredThemeMode(mode);
  };

  const handleAccentChange = (acc: AccentColor) => {
    setAccent(acc);
    setStoredAccent(acc);
  };

  const handleFontChange = (font: string) => {
    setFontFamily(font);
    setStoredFont(font);
  };

  const handleTextOpacityChange = (val: number) => {
    const clamped = Math.min(100, Math.max(50, Math.round(val)));
    sliderHaptic(textOpacity, clamped, 50, 100);
    setTextOpacity(clamped);
    setStoredTextOpacity(clamped);
  };

  // Zoom handlers
  const handleZoom = (mode: ZoomMode, level: number) => {
    const clamped = Math.max(0.6, Math.min(2.0, Math.round(level * 10) / 10));
    setZoomLevels((levels) => ({ ...levels, [mode]: clamped }));
    safeLocalStorageSetItem(ZOOM_KEYS[mode], String(clamped));
    broadcastSync({ type: "zoom", mode, value: clamped });
  };

  // Toggle handlers
  const handleToggleMenuBar = async () => {
    const val = !showMenuBar;
    setShowMenuBar(val);
    safeLocalStorageSetItem("notefast_show_menubar", val ? "true" : "false");
    broadcastSync({ type: "menu_bar", value: val });
    try {
      await invoke("set_menu_bar_visible", { visible: val });
    } catch (err) {
      console.error("set_menu_bar_visible error:", err);
    }
  };

  const handleToggleEscLosesFocus = () => {
    const val = !escLosesFocus;
    setEscLosesFocus(val);
    safeLocalStorageSetItem("notefast_esc_loses_focus", val ? "true" : "false");
    broadcastSync({ type: "esc_loses_focus", value: val });
  };


  // Toggle command row enabled
  const handleToggleCommand = async (id: string) => {
    if (shortcutChangePendingRef.current) return;
    const command = commands.find(c => c.id === id);
    if (!command) return;
    const enabled = !command.enabled;
    if (enabled && hasShortcutConflict(command.hotkey, id)) return;
    if (id === "toggle") {
      shortcutChangePendingRef.current = true;
      try {
        await invoke("set_toggle_shortcut", { shortcut: enabled ? nativeShortcut(command.hotkey) : null });
      } catch (error) {
        setActionMessage(error instanceof Error ? error.message : "Unable to change global shortcut");
        return;
      } finally { shortcutChangePendingRef.current = false; }
    }
    const next = commands.map(c => c.id === id ? { ...c, enabled } : c);
    setCommands(next);
    safeLocalStorageSetItem("notefast_commands_config", JSON.stringify(next));
    broadcastSync({ type: "commands_config", value: next });
  };

  // Export All Notes
  const handleExportAll = async () => {
    try {
      await requestEditorFlush();
      const stats = await getStorageStats();
      if (stats.notes_count === 0) {
        setActionMessage("No notes to export.");
        return;
      }
      await exportAllNotesFromDb();
      setActionMessage(`Exported ${stats.notes_count} note(s) to Downloads/rayNote_Exports.`);
    } catch (err) {
      console.error(err);
      const message = err instanceof Error ? err.message : String(err);
      setActionMessage(message.startsWith("Could not export note ") ? message : "Export failed.");
    }
  };

  // Clear all notes
  const handleClearAllNotes = async () => {
    if (!clearAgreed) return;
    try {
      await requestClearAllNotes();
      setIsClearing(false);
      setClearAgreed(false);
      loadStorageStats();
      setActionMessage("All notes moved to Trash.");

    } catch (err) {
      console.error(err);
      setActionMessage("Could not move all notes to Trash.");
    }
  };

  const query = aliasSearch.trim().toLowerCase();
  const commandSections = activePane === "commands" ? COMMAND_SECTIONS.map((section) => ({
    ...section,
    matches: commands.filter((command) => {
      if (command.category !== section.category) return false;
      const altId = ALIAS_ID_MAP[command.id];
      const alias = aliases[command.id] || (altId ? aliases[altId] : "") || "";
      return !query || [command.title, command.hotkey, alias, section.title]
        .some((value) => value.toLowerCase().includes(query));
    }),
  })).filter((section) => section.matches.length > 0) : [];

  const handleWindowControl = async (action: "close" | "minimize" | "fullscreen") => {
    try {
      if (action === "close") {
        await closeSettingsWindow();
      } else {
        const settings = getCurrentWindow();
        if (action === "minimize") {
          await settings.minimize();
          // An accessory window can decline miniaturization after leaving fullscreen.
          // Keep the same webview alive so reopening Settings restores its current pane.
          if (!(await settings.isMinimized())) await settings.hide();
        } else {
          await settings.setFullscreen(!(await settings.isFullscreen()));
        }
      }
    } catch (error) {
      console.error("Settings window action failed", action, error);
      setActionMessage("Unable to change the Settings window. Please try again.");
    }
  };

  return (
    <div className="settings-window-root">
      <header ref={headerRef} className="settings-header-bar" onMouseDown={startWindowDrag}>
        <div className="settings-header-left">
          <button type="button" className="settings-window-control" aria-label="Close Settings"
            title="Close Settings (⌘W)" onClick={() => handleWindowControl("close")}>
            <span className="settings-light settings-close-dot"><X size={10} strokeWidth={3} aria-hidden="true" /></span>
          </button>
          <button type="button" className="settings-window-control" aria-label="Minimize Settings"
            title="Minimize Settings" onClick={() => handleWindowControl("minimize")}>
            <span className="settings-light minimize"><Minus size={11} strokeWidth={3} aria-hidden="true" /></span>
          </button>
          <button type="button" className="settings-window-control" aria-label="Toggle Full Screen"
            title="Toggle Full Screen" onClick={() => handleWindowControl("fullscreen")}>
            <span className="settings-light fullscreen"><Maximize2 size={9} strokeWidth={3} aria-hidden="true" /></span>
          </button>
        </div>
        <SettingsNavigation active={activePane} onChange={applyingUpdate ? undefined : handlePaneChange} />
      </header>

      <h1 className="settings-window-title" onMouseDown={startWindowDrag}>Settings</h1>
      <main ref={contentRef} className="settings-body-content" aria-labelledby="settings-pane-title" inert={applyingUpdate && activePane !== "about"}>
        {/* ─── PANE 1: GENERAL ─── */}
        {activePane === "general" && (
          <div className="settings-pane-content">
            <h2 className="settings-section-title">Appearance</h2>
            <div {...updateGlass} className="settings-card">
              <div className="settings-row settings-appearance-row">
                <div className="settings-row-text">
                  <div className="settings-row-title" id="settings-color-mode">Color Mode</div>
                </div>
                <div className="settings-row-action">
                  <div className="grid grid-cols-3 gap-3" role="group" aria-labelledby="settings-color-mode">
                    {APPEARANCE_OPTIONS.map(({ value, label }) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={themeMode === value}
                        className="settings-theme-choice group flex min-w-0 flex-col items-center gap-1.5 rounded-lg text-xs font-medium"
                        onClick={() => handleThemeModeChange(value)}
                      >
                        <AppearancePreview mode={value} />
                        <span className="relative">
                          {themeMode === value && <Check aria-hidden="true" className="absolute right-full top-0.5 mr-0.5" size={12} strokeWidth={2.5} />}
                          {label}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card-divider" />

              {/* Accent Palette (6 Liquid Glass Themes) */}
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Accent Theme</div>
                </div>
                <div className="settings-row-action">
                  <div className="settings-accent-palette-grid">
                    {ACCENT_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`settings-accent-dot-btn ${accent === opt.id ? "is-selected" : ""}`}
                        onClick={() => handleAccentChange(opt.id)}
                        title={opt.name}
                        aria-pressed={accent === opt.id}
                      >
                        <span
                          className="settings-accent-dot"
                          style={{ backgroundColor: opt.color }}
                        />
                        <span className="settings-accent-name">{opt.name.split(" ")[0]}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="settings-card-divider" />

              {/* Font Family Selection */}
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Editor Typography</div>
                </div>
                <div className="settings-row-action">
                  <div className="settings-font-picker">
                    <select
                      className="settings-select-input"
                      aria-label="Editor Typography"
                      value={fontFamily}
                      style={{ fontFamily: FONT_OPTIONS.find(font => font.id === fontFamily)?.family }}
                      onChange={(e) => handleFontChange(e.target.value)}
                    >
                      {FONT_OPTIONS.map(font => (
                        <option key={font.id} value={font.id} style={{ fontFamily: font.family }}>
                          {font.name}
                        </option>
                      ))}
                    </select>
                    <ChevronsUpDown size={14} strokeWidth={2} aria-hidden="true" />
                  </div>
                </div>
              </div>

              <div className="settings-card-divider" />

              {/* Text Opacity Slider */}
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Text Opacity</div>
                  <div className="settings-row-desc">
                    Adjust how strongly note text stands out.
                  </div>
                </div>
                <div className="settings-row-action">
                  <div className="settings-opacity-control">
                    <button
                      type="button"
                      className="settings-stepper-btn"
                      onClick={() => handleTextOpacityChange(100)}
                      disabled={textOpacity === 100}
                      title="Reset Opacity to 100%"
                    >
                      <RotateCcw size={13} />
                    </button>
                    <input
                      type="range"
                      min={50}
                      max={100}
                      step={1}
                      value={textOpacity}
                      onChange={(e) => handleTextOpacityChange(Number(e.target.value))}
                      className="settings-range-slider"
                      style={{ "--slider-fill": `${(textOpacity - 50) * 2}%` } as React.CSSProperties}
                      aria-valuetext={`${textOpacity}%`}
                      aria-label="Text Opacity"
                    />
                    <span className="settings-opacity-display">
                      {textOpacity}%
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <h2 className="settings-section-title">Note Window</h2>
            <div {...updateGlass} className="settings-card">
              <div className="settings-glass-clarity">
                <GlassClaritySlider label="Note Window Liquid Glass" description="Adjusts the transparency of the note window." />
              </div>
              {(["windowed", "fullscreen"] as const).map((mode) => {
                const title = mode === "fullscreen" ? "Full Screen Zoom" : "Windowed Zoom";
                const level = zoomLevels[mode];

                return (
                  <React.Fragment key={mode}>
                    <div className="settings-card-divider" />
                    <div className="settings-row">
                      <div className="settings-row-text">
                        <div className="settings-row-title" id={`zoom-${mode}`}>
                          {title}
                        </div>
                      </div>
                      <div className="settings-row-action">
                        <div className="settings-zoom-stepper" role="group" aria-labelledby={`zoom-${mode}`}>
                          <button
                            type="button"
                            className="settings-stepper-btn"
                            onClick={() => handleZoom(mode, DEFAULT_ZOOM)}
                            title="Reset Zoom to 120%"
                          >
                            <RotateCcw size={13} />
                          </button>
                          <button
                            type="button"
                            className="settings-stepper-btn"
                            onClick={() => handleZoom(mode, level - 0.1)}
                            disabled={level <= 0.6}
                            title="Zoom Out"
                          >
                            <Minus size={13} />
                          </button>
                          <output className="settings-zoom-display">
                            {Math.round(level * 100)}%
                          </output>
                          <button
                            type="button"
                            className="settings-stepper-btn"
                            onClick={() => handleZoom(mode, level + 0.1)}
                            disabled={level >= 2}
                            title="Zoom In"
                          >
                            <Plus size={13} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })}
            </div>

            <h2 className="settings-section-title">Behavior</h2>
            <div {...updateGlass} className="settings-card">
              {/* Show Menu Bar Icon */}
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Show Menu Bar Icon</div>
                  <div className="settings-row-desc">
                    Open notes and Settings from the menu bar.
                  </div>
                </div>
                <div className="settings-row-action">
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={showMenuBar}
                      aria-label="Show Menu Bar Icon"
                      onChange={handleToggleMenuBar}
                    />
                    <span className="settings-slider" />
                  </label>
                </div>
              </div>

              <div className="settings-card-divider" />

              {/* Escape Key Loses Focus */}
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Escape Key Loses Focus</div>
                  <div className="settings-row-desc">
                    Keep the note visible when you press Escape.
                  </div>
                </div>
                <div className="settings-row-action">
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={escLosesFocus}
                      aria-label="Escape Key Loses Focus"
                      onChange={handleToggleEscLosesFocus}
                    />
                    <span className="settings-slider" />
                  </label>
                </div>
              </div>
            </div>
            <WebBrowserSetting />
          </div>
        )}

        {/* ─── PANE 2: COMMANDS & SHORTCUTS (Unified Raycast Style) ─── */}
        {activePane === "commands" && (
          <div className="settings-pane-content settings-commands-pane">
            <div {...updateGlass} className="settings-aliases-toolbar">
              <div className="settings-aliases-search-box">
                <Search size={13} className="settings-aliases-search-icon" />
                <input
                  type="text"
                  ref={commandSearchRef}
                  placeholder="Filter commands…"
                  aria-label="Filter commands, aliases, or shortcuts"
                  aria-keyshortcuts="Meta+f"
                  title="Filter commands (⌘F)"
                  value={aliasSearch}
                  onChange={(e) => filterCommands(e.target.value)}
                  className="settings-aliases-search-input"
                  spellCheck={false}
                  autoComplete="off"
                />
                {aliasSearch && (
                  <button
                    type="button"
                    onClick={() => filterCommands("")}
                    className="settings-aliases-search-clear"
                    title="Clear filter"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <button
                type="button"
                className="settings-action-btn"
                onClick={handleResetAllCommandsAndAliases}
                title="Reset all command hotkeys and aliases to defaults"
              >
                <RotateCcw size={11} />
                <span>Reset Defaults</span>
              </button>
            </div>

            <div className="settings-aliases-hint-bar">
              <Command size={12} className="settings-aliases-hint-icon" />
              <span>
                Click an alias or shortcut to edit it. Tick to enable.
              </span>
            </div>

            {commandSections.length === 0 && (
              <div className="settings-card settings-empty" role="status">
                <Search size={21} aria-hidden="true" />
                <h2>No matching commands</h2>
                <p>Try a command name, alias, or shortcut.</p>
                <button type="button" className="settings-action-btn" onClick={() => filterCommands("")}>Clear Filter</button>
              </div>
            )}
            {commandSections.map(({ title, category, icon: Icon, matches }) => (
              <section key={category} className="settings-command-section" aria-labelledby={`commands-${category}`}>
                <h2 className="settings-section-title" id={`commands-${category}`}>{title}</h2>
                <div className="settings-card commands-table-card">
                  {matches.map((cmd, idx, arr) => {
                    const defaultHotkey = DEFAULT_COMMANDS.find((d) => d.id === cmd.id)?.hotkey || "";
                    const isCustomHotkey = cmd.hotkey !== defaultHotkey;
                    const isRecording = recordingCommandId === cmd.id;
                    const altId = ALIAS_ID_MAP[cmd.id];
                    const currentAlias = aliases[cmd.id] || (altId ? aliases[altId] : "") || "";
                    const isEditingAlias = editingAliasId === cmd.id;

                    return (
                      <React.Fragment key={cmd.id}>
                        <div className={`settings-command-row ${!cmd.enabled ? "is-disabled" : ""}`}>
                          {/* 1. Left: Icon + Command Title */}
                          <div className="settings-cmd-left min-w-0 flex-1">
                            <span className="settings-cmd-icon"><Icon size={14} aria-hidden="true" /></span>
                            <span className="settings-cmd-title">{cmd.title}</span>
                          </div>

                          {/* 2. Right: Alias + Hotkey + Checkbox */}
                          <div className="settings-cmd-right flex-shrink-0">
                            {/* Alias Column */}
                            <div className="settings-cmd-col-alias">
                              {isEditingAlias ? (
                                <div className="settings-alias-inline-editor">
                                  <input
                                    ref={aliasInputRef}
                                    type="text"
                                    value={editingAliasValue}
                                    onChange={(e) => setEditingAliasValue(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        handleSaveAlias(cmd.id, editingAliasValue);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setEditingAliasId(null);
                                      }
                                    }}
                                    onBlur={() => handleSaveAlias(cmd.id, editingAliasValue)}
                                    placeholder="alias…"
                                    aria-label={`Alias for ${cmd.title}`}
                                    className="settings-alias-input"
                                    spellCheck={false}
                                    autoComplete="off"
                                  />
                                </div>
                              ) : (
                                <div className="settings-alias-display-group">
                                  <button
                                    type="button"
                                    onClick={() => handleStartEditAlias(cmd.id)}
                                    className={`settings-alias-cell-btn ${currentAlias ? "has-alias" : "is-empty"}`}
                                    title={currentAlias ? `Alias: ${currentAlias} (click to edit)` : "Click to set alias"}
                                  >
                                    {currentAlias ? (
                                      <span className="settings-alias-cell-val">{currentAlias}</span>
                                    ) : (
                                      <span className="settings-alias-cell-placeholder">Alias</span>
                                    )}
                                  </button>
                                  {currentAlias && (
                                    <button
                                      type="button"
                                      className="settings-alias-clear-btn"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleClearAlias(cmd.id);
                                      }}
                                      title="Remove alias"
                                    >
                                      <X size={10} />
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>

                            {/* Hotkey Column */}
                            <div className="settings-cmd-col-hotkey">
                              <div className="settings-cmd-kbd-wrapper">
                                <button
                                  type="button"
                                  className={`settings-cmd-kbd ${isRecording ? "is-recording" : ""} ${!cmd.hotkey ? "is-empty" : ""}`}
                                  onClick={() => startRecording(cmd.id)}
                                  onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    startRecording(cmd.id);
                                  }}
                                  title={cmd.hotkey ? "Click or double-click to record shortcut" : "Click to add shortcut"}
                                >
                                  {isRecording ? (
                                    <span className="flex items-center gap-1.5">
                                      <span className="recording-pulse-dot" />
                                      <span>{recordedModifiers ? `${recordedModifiers}…` : "Press keys…"}</span>
                                    </span>
                                  ) : cmd.hotkey ? (
                                    splitHotkeyToKeys(cmd.hotkey).join("")
                                  ) : (
                                    <span className="settings-cmd-hotkey-placeholder">Add Hotkey</span>
                                  )}
                                </button>
                                {isCustomHotkey && !isRecording && (
                                  <button
                                    type="button"
                                    className="settings-cmd-reset-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleResetHotkey(cmd.id);
                                    }}
                                    title="Reset to default shortcut"
                                  >
                                    <RotateCcw size={11} />
                                  </button>
                                )}
                              </div>
                            </div>

                            {/* Checkbox Column */}
                            <button
                              type="button"
                              className={`settings-cmd-checkbox ${cmd.enabled ? "is-checked" : ""}`}
                              onClick={() => handleToggleCommand(cmd.id)}
                              aria-label={`Toggle ${cmd.title}`}
                              aria-pressed={cmd.enabled}
                              title={cmd.enabled ? "Shortcut enabled (click to turn off)" : "Shortcut disabled (click to turn on)"}
                            >
                              {cmd.enabled && <Check size={12} strokeWidth={2.5} />}
                            </button>
                          </div>
                        </div>
                        {idx < arr.length - 1 && <div className="settings-card-divider" />}
                      </React.Fragment>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}

        {/* Storage */}
        {activePane === "storage" && (
          <div className="settings-pane-content">
            <h2 className="settings-section-title">On This Mac</h2>
            <dl {...updateGlass} className="settings-card settings-storage-stats">
              <div>
                <dt><FileText size={15} aria-hidden="true" />Total Notes</dt>
                <dd>{storageStats?.notes_count.toLocaleString() ?? "—"}</dd>
              </div>
              <div>
                <dt><HardDrive size={15} aria-hidden="true" />Space Used</dt>
                <dd>{storageStats ? databaseSizeFormatter.format(storageStats.size_bytes / 1_000_000) : "—"}</dd>
              </div>
            </dl>
            <h2 className="settings-section-title">Export</h2>
            <div {...updateGlass} className="settings-card">
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title">Export All Notes</div>
                  <div className="settings-row-desc">
                    Save each note as a Markdown (.md) file.
                  </div>
                </div>
                <div className="settings-row-action">
                  <button
                    type="button"
                    className="settings-action-btn"
                    onClick={handleExportAll}
                  >
                    <FileDown size={13} />
                    <span>Export Markdown</span>
                  </button>
                </div>
              </div>
            </div>

            <h2 className="settings-section-title">Manage Notes</h2>
            <div className="settings-card danger-card">
              <div className="settings-row">
                <div className="settings-row-text">
                  <div className="settings-row-title danger-title">Move All Notes to Trash</div>
                  <div className="settings-row-desc">
                    Restore trashed notes from Actions → Open Trash.
                  </div>
                </div>
                <div className="settings-row-action">
                  {!isClearing ? (
                    <button
                      type="button"
                      className="settings-danger-btn"
                      onClick={() => setIsClearing(true)}
                    >
                      <Trash2 size={13} />
                      <span>Move All to Trash</span>
                    </button>
                  ) : (
                    <div className="settings-danger-confirm-group">
                      <label className="settings-danger-checkbox">
                        <input
                          type="checkbox"
                          checked={clearAgreed}
                          onChange={(e) => setClearAgreed(e.target.checked)}
                        />
                        <span>Confirm move</span>
                      </label>
                      <button
                        type="button"
                        className="settings-danger-btn danger-confirm"
                        disabled={!clearAgreed}
                        onClick={handleClearAllNotes}
                      >
                        Move to Trash
                      </button>
                      <button
                        type="button"
                        className="settings-stepper-btn"
                        onClick={() => {
                          setIsClearing(false);
                          setClearAgreed(false);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* About */}
        {activePane === "about" && (
          <div className="settings-pane-content">
            <div {...updateGlass} className="settings-card settings-about">
              <img src="/app-icon.png" alt="" width={76} height={76} />
              <div>
                <h2>RayNote</h2>
                {update?.installedVersion && <p>Version {update.installedVersion}</p>}
              </div>
            </div>
            <SoftwareUpdates status={update?.status} />
            <section {...updateGlass} className="settings-card settings-whats-new" aria-labelledby="settings-whats-new-title">
              <h2 className="settings-row-title" id="settings-whats-new-title">What’s New in {whatsNew.version}</h2>
              <WhatsNewList />
            </section>
          </div>
        )}
      </main>
      <div className="settings-action-banner" role="status" aria-atomic="true">
        {notice && <span>{notice.text}</span>}
      </div>
    </div>
  );
}
