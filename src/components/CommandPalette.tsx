import { nextMenuIndex, revealMenuItem } from "../lib/menuNavigation";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "../lib/storage";
import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, lazy, Suspense } from "react";
import { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES } from "../editor/textHighlight";
import { NoteSummary, hideWindow, quitApp, openSettingsWindow } from "../lib/db";

const PaletteSubViews = lazy(() => import("./PaletteSubViews"));
import {
  Plus,
  Copy,
  ChevronLeft,
  ChevronRight,
  Search,
  ClipboardCopy,
  FileText,
  Link2,
  FileDown,
  Trash2,
  Pin,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Keyboard,
  ArrowUp,
  ArrowDown,
  Sparkles,
  X,
  Power,
  Palette,
  Type,
  Sun,
  Moon,
  Monitor,
  Settings,
  FolderOpen,
  Upload,
  Eye,
  Sliders,
  AlertTriangle,
  Maximize,
  Highlighter,
} from "lucide-react";
import {
  ACCENT_OPTIONS,
  FONT_OPTIONS,
  AccentColor,
  ThemeMode,
  setStoredAccent,
  getStoredAccent,
  setStoredFont,
  getStoredFont,
  setStoredThemeMode,
  getStoredThemeMode,
} from "../lib/theme";
import { broadcastSync, listenToSettingsSync } from "../lib/settingsSync";
import { getStoredAliases } from "../lib/aliases";
import {
  getStoredCommandsConfig,
  getCommandHotkey,
  OPEN_TRASH_HOTKEY,
  splitHotkeyToKeys,
  CommandRow,
} from "../lib/commandsConfig";
import { invoke } from "@tauri-apps/api/core";

export interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  notes: NoteSummary[];
  activeNoteId: string | null;
  initialView?: "actions" | "settings";
  zoomLevel: number;
  onNewNote: () => void;
  onDuplicateNote: () => void;
  onSelectNote: (id: string) => void;
  onDeleteNote: (id: string) => void;
  onTogglePin: (id: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onFindInNote?: () => void;
  onCopyNoteAsMarkdown?: () => void;
  onCopyNoteAsText?: () => void;
  onCopyDeeplink?: () => void;
  onExportNote?: () => void;
  onExportAllNotes?: () => void;
  onShowToast?: (message: string, icon?: React.ReactNode) => void;
  onPreviousNote?: () => void;
  onNextNote?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onResetZoom?: () => void;
  onSetZoom?: (zoom: number) => void;
  onShowShortcuts?: () => void;
  onToggleFullscreen?: () => void;
  isFullscreen?: boolean;
  onTriggerImportFile?: () => void;
  onTriggerViewFile?: () => void;
  onPromptClearAllNotes?: () => void;
  onOpenTrash?: () => void;
  onOpenSmartSearch?: () => void;
  onHighlight?: (options: { color?: string; style?: string } | null) => void;
}

type PaletteView = "actions" | "settings" | "sub_appearance" | "sub_accents" | "sub_fonts" | "sub_zoom" | "sub_highlight";

export interface ActionItem {
  id: string;
  category: string;
  label: string;
  subtitle?: string;
  badge?: string;
  keywords?: string[];
  icon: React.ReactNode;
  shortcut?: string[];
  disabled?: boolean;
  action: () => void;
}

export function CommandPalette({
  isOpen,
  onClose,
  notes,
  activeNoteId,
  initialView = "actions",
  zoomLevel,
  onNewNote,
  onDuplicateNote,
  onSelectNote: _onSelectNote,
  onDeleteNote,
  onTogglePin,
  onGoBack,
  onGoForward,
  onFindInNote,
  onCopyNoteAsMarkdown,
  onCopyNoteAsText,
  onCopyDeeplink,
  onExportNote,
  onExportAllNotes,
  onShowToast,
  onPreviousNote,
  onNextNote,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onSetZoom,
  onShowShortcuts,
  onToggleFullscreen,
  isFullscreen,
  onTriggerImportFile,
  onTriggerViewFile,
  onPromptClearAllNotes,
  onOpenTrash,
  onOpenSmartSearch,
  onHighlight,
}: CommandPaletteProps) {
  const [search, setSearch] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [view, setView] = useState<PaletteView>(initialView);
  const inputRef = useRef<HTMLInputElement>(null);

  // Live settings state for immediate badge/toggle feedback
  const [currentTheme, setCurrentTheme] = useState<ThemeMode>(getStoredThemeMode);
  const [currentAccent, setCurrentAccent] = useState<AccentColor>(getStoredAccent);
  const [currentFont, setCurrentFont] = useState<string>(getStoredFont);
  const [escLosesFocus, setEscLosesFocus] = useState<boolean>(() => {
    return safeLocalStorageGetItem("notefast_esc_loses_focus") === "true";
  });
  const [showMenuBar, setShowMenuBar] = useState<boolean>(() => {
    return safeLocalStorageGetItem("notefast_show_menubar") !== "false";
  });
  const [aliases, setAliases] = useState<Record<string, string>>(getStoredAliases);
  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);

  // Sync settings when palette opens or when settings broadcast events fire
  useEffect(() => {
    if (isOpen) {
      setAliases(getStoredAliases());
      setCommandsConfig(getStoredCommandsConfig());
    }
  }, [isOpen]);

  useEffect(() => {
    return listenToSettingsSync({
      onAliasesConfigChange: (newAliases) => {
        setAliases(newAliases || {});
      },
      onCommandsConfigChange: (newConfig) => {
        setCommandsConfig(newConfig || getStoredCommandsConfig());
      },
      onThemeModeChange: (mode) => setCurrentTheme(mode),
      onAccentChange: (acc) => setCurrentAccent(acc),
      onFontChange: (f) => setCurrentFont(f),
      onMenuBarChange: setShowMenuBar,
      onEscLosesFocusChange: (v) => setEscLosesFocus(v),
    });
  }, []);

  const getShortcut = (id: string, defaultHotkey: string): string[] | undefined => {
    const { enabled, hotkey } = getCommandHotkey(commandsConfig, id, defaultHotkey);
    if (!enabled) return undefined;
    return splitHotkeyToKeys(hotkey);
  };

  const browseHotkey = getCommandHotkey(commandsConfig, "browse", "⌘P").hotkey;

  const activeNote = notes.find((n) => n.id === activeNoteId);

  // Immediate Action Handlers
  const handleApplyTheme = (mode: ThemeMode) => {
    setStoredThemeMode(mode);
    setCurrentTheme(mode);
    broadcastSync({ type: "theme_mode", value: mode });
    onShowToast?.(`Appearance set to ${mode.charAt(0).toUpperCase() + mode.slice(1)} Mode`, <Sun size={14} />);
    onClose();
  };

  const handleApplyAccent = (acc: AccentColor) => {
    setStoredAccent(acc);
    setCurrentAccent(acc);
    broadcastSync({ type: "accent", value: acc });
    const name = ACCENT_OPTIONS.find((a) => a.id === acc)?.name || acc;
    onShowToast?.(`Accent theme set to ${name}`, <Palette size={14} />);
    onClose();
  };

  const handleApplyFont = (fontId: string) => {
    setStoredFont(fontId);
    setCurrentFont(fontId);
    broadcastSync({ type: "font", value: fontId });
    const name = FONT_OPTIONS.find((f) => f.id === fontId)?.name || fontId;
    onShowToast?.(`Font set to ${name}`, <Type size={14} />);
    onClose();
  };

  const handleApplyZoom = (zoom: number) => {
    const clamped = Math.max(0.6, Math.min(2.0, Math.round(zoom * 10) / 10));
    onSetZoom?.(clamped);
    onShowToast?.(`Zoom set to ${Math.round(clamped * 100)}%`, <ZoomIn size={14} />);
    onClose();
  };

  const handleToggleEscLosesFocus = () => {
    const val = !escLosesFocus;
    setEscLosesFocus(val);
    safeLocalStorageSetItem("notefast_esc_loses_focus", val ? "true" : "false");
    broadcastSync({ type: "esc_loses_focus", value: val });
    onShowToast?.(
      val
        ? "Escape key will now drop focus (not hide)"
        : "Escape key will now hide Notes window"
    );
    onClose();
  };

  const handleToggleMenuBar = () => {
    const val = !showMenuBar;
    setShowMenuBar(val);
    safeLocalStorageSetItem("notefast_show_menubar", val ? "true" : "false");
    broadcastSync({ type: "menu_bar", value: val });
    invoke("set_menu_bar_visible", { visible: val }).catch(console.error);
    onShowToast?.(
      val ? "Menu bar toggle button enabled" : "Menu bar toggle button disabled"
    );
    onClose();
  };

  // Main Action List (Streamlined, Minimal, Zero Subtitles)
  const actions: ActionItem[] = [
    // ─── 1. FILE OPERATIONS ───
    {
      id: "upload-md-file",
      category: "File Operations",
      label: "Import Markdown File",
      badge: "Import",
      keywords: ["upload", "import", "local", "file", "markdown", "md", "open", "read", "mac", "disk"],
      icon: <Upload size={14} className="text-sky-400" />,
      action: () => {
        onClose();
        onTriggerImportFile?.();
      },
    },
    {
      id: "view-md-file-no-upload",
      category: "File Operations",
      label: "Quick View Markdown File",
      badge: "Preview",
      keywords: ["view", "preview", "read", "inspect", "scratch", "no upload", "without saving", "local", "md", "file"],
      icon: <Eye size={14} className="text-violet-400" />,
      action: () => {
        onClose();
        onTriggerViewFile?.();
      },
    },
    {
      id: "copy-md",
      category: "File Operations",
      label: "Copy Note as Markdown",
      badge: "GFM",
      icon: <ClipboardCopy size={14} className="text-emerald-400" />,
      shortcut: getShortcut("copy_markdown", "⇧⌘C"),
      disabled: !activeNoteId,
      keywords: ["copy", "markdown", "md", "clipboard", "format", "whole", "all"],
      action: () => {
        onClose();
        onCopyNoteAsMarkdown?.();
      },
    },
    {
      id: "copy-txt",
      category: "File Operations",
      label: "Copy Note as Plain Text",
      icon: <FileText size={14} />,
      disabled: !activeNoteId,
      keywords: ["copy", "plain", "text", "raw"],
      action: () => {
        onClose();
        onCopyNoteAsText?.();
      },
    },
    {
      id: "copy-deeplink",
      category: "File Operations",
      label: "Copy Note Deeplink",
      icon: <Link2 size={14} />,
      shortcut: getShortcut("copy_deeplink", "⇧⌘D"),
      disabled: !activeNoteId,
      keywords: ["deeplink", "link", "url", "raycast", "alfred", "shortcut"],
      action: () => {
        onClose();
        onCopyDeeplink?.();
      },
    },
    {
      id: "export-single",
      category: "File Operations",
      label: "Export Note as Markdown",
      badge: "Download",
      icon: <FileDown size={14} />,
      shortcut: getShortcut("export_note", "⇧⌘E"),
      disabled: !activeNoteId,
      keywords: ["export", "markdown", "md", "save", "download", "file"],
      action: () => {
        onClose();
        onExportNote?.();
      },
    },
    {
      id: "export-all",
      category: "File Operations",
      label: "Export All Notes",
      badge: "Batch",
      icon: <FileDown size={14} />,
      disabled: notes.length === 0,
      keywords: ["export", "all", "markdown", "md", "save", "download", "backup", "batch", "finder"],
      action: () => {
        onClose();
        onExportAllNotes?.();
      },
    },

    {
      id: "sub-highlight-picker",
      category: "Formatting",
      label: "Highlight",
      badge: "Submenu",
      icon: <Highlighter size={14} />,
      disabled: !onHighlight,
      keywords: ["highlight", "mark", "color", "pattern"],
      action: () => {
        setView("sub_highlight");
        setSearch("");
        setSelectedIndex(0);
      },
    },

    // ─── 2. SETTINGS: APPEARANCE & THEME ───
    {
      id: "sub-appearance-picker",
      category: "Appearance",
      label: "Appearance Mode (Dark / Light / System)",
      badge: "Submenu",
      icon: <Sun size={14} className="text-amber-400" />,
      keywords: ["appearance", "theme", "dark", "light", "system", "mode", "color", "choose", "select", "options", "submenu"],
      action: () => {
        setView("sub_appearance");
        setSearch("");
        setSelectedIndex(0);
      },
    },
    {
      id: "sub-theme-picker",
      category: "Appearance",
      label: "Accent Theme Color",
      badge: "Submenu",
      icon: <Palette size={14} style={{ color: "var(--color-accent)" }} />,
      keywords: ["accent", "theme", "color", "palette", "choose", "select", "options", "liquid", "glass"],
      action: () => {
        setView("sub_accents");
        setSearch("");
        setSelectedIndex(0);
      },
    },
    {
      id: "sub-font-picker",
      category: "Appearance",
      label: "Editor Font Family",
      badge: "Submenu",
      icon: <Type size={14} />,
      keywords: ["font", "typeface", "typography", "text", "choose", "select", "options", "mono", "jetbrains", "inter", "outfit"],
      action: () => {
        setView("sub_fonts");
        setSearch("");
        setSelectedIndex(0);
      },
    },
    {
      id: "sub-zoom-picker",
      category: "Appearance",
      label: "Zoom Level Options",
      badge: "Submenu",
      icon: <Sliders size={14} />,
      keywords: ["zoom", "scale", "size", "magnify", "adjust", "options", "80", "100", "120", "140", "160"],
      action: () => {
        setView("sub_zoom");
        setSearch("");
        setSelectedIndex(0);
      },
    },
    {
      id: "zoom-in-step",
      category: "Appearance",
      label: "Zoom In (+10%)",
      icon: <ZoomIn size={14} />,
      shortcut: getShortcut("zoom_in", "⌘="),
      keywords: ["zoom in", "bigger", "enlarge", "plus"],
      action: () => {
        onClose();
        onZoomIn?.();
      },
    },
    {
      id: "zoom-out-step",
      category: "Appearance",
      label: "Zoom Out (-10%)",
      icon: <ZoomOut size={14} />,
      shortcut: getShortcut("zoom_out", "⌘-"),
      keywords: ["zoom out", "smaller", "shrink", "minus"],
      action: () => {
        onClose();
        onZoomOut?.();
      },
    },
    {
      id: "zoom-reset-step",
      category: "Appearance",
      label: "Reset Zoom (120%)",
      icon: <RotateCcw size={14} />,
      shortcut: getShortcut("reset_zoom", "⌘0"),
      keywords: ["reset zoom", "default", "normal", "120%"],
      action: () => {
        onClose();
        onResetZoom?.();
      },
    },

    // ─── 3. PREFERENCES & WINDOW ───
    {
      id: "toggle-esc-loses-focus",
      category: "Preferences",
      label: `Escape Key: ${escLosesFocus ? "Drops Focus" : "Hides Window"}`,
      badge: escLosesFocus ? "Lose Focus" : "Hide",
      icon: <Keyboard size={14} />,
      keywords: ["escape", "esc", "focus", "lose focus", "hide", "blur"],
      action: handleToggleEscLosesFocus,
    },
    {
      id: "toggle-menu-bar",
      category: "Preferences",
      label: `Menu Bar Icon: ${showMenuBar ? "Visible" : "Hidden"}`,
      badge: showMenuBar ? "Visible" : "Hidden",
      icon: <Sliders size={14} />,
      keywords: ["menu bar", "status bar", "tray", "icon", "toggle", "macos", "menubar"],
      action: handleToggleMenuBar,
    },
    {
      id: "toggle-smooth-caret",
      category: "Preferences",
      label: "Smooth Cursor Caret",
      badge: (typeof window !== "undefined" && safeLocalStorageGetItem("notefast_smooth_caret") === "false") ? "OFF" : "ON",
      icon: <Sparkles size={14} />,
      keywords: ["cursor", "caret", "smooth", "animation", "vscode", "typing"],
      action: () => {
        const current = safeLocalStorageGetItem("notefast_smooth_caret") !== "false";
        const next = !current;
        safeLocalStorageSetItem("notefast_smooth_caret", String(next));
        document.documentElement.dataset.smoothCaret = String(next);
        window.dispatchEvent(
          new CustomEvent("notefast_toggle_smooth_caret", { detail: { enabled: next } })
        );
        onShowToast?.(
          next ? "Smooth Caret Animation Enabled" : "Smooth Caret Animation Disabled",
          <Sparkles size={14} />
        );
        onClose();
      },
    },
    {
      id: "open-finder-storage",
      category: "Storage",
      label: "Open Storage in Finder",
      badge: "Local",
      icon: <FolderOpen size={14} />,
      keywords: ["storage", "finder", "folder", "sqlite", "database", "file", "open", "data"],
      action: () => {
        onClose();
        invoke("open_app_data_folder").catch(console.error);
      },
    },
    ...(onOpenTrash ? [{
      id: "open-trash",
      category: "Storage",
      label: "Open Trash",
      shortcut: getShortcut("open-trash", OPEN_TRASH_HOTKEY),
      icon: <Trash2 size={14} />,
      keywords: ["trash", "recover", "restore", "deleted notes"],
      action: onOpenTrash,
    }] : []),
    {
      id: "danger-clear-notes",
      category: "Storage",
      label: "Move All Notes to Trash…",
      icon: <AlertTriangle size={14} className="text-red-400" />,
      keywords: ["clear", "delete all", "trash"],
      action: () => {
        onClose();
        onPromptClearAllNotes?.();
      },
    },

    // ─── 4. NOTE ACTIONS ───
    {
      id: "new-note",
      category: "Note Actions",
      label: "New Note",
      icon: <Plus size={14} />,
      shortcut: getShortcut("create", "⌘N"),
      keywords: ["new", "create", "note", "add"],
      action: () => {
        onNewNote();
        onClose();
      },
    },
    {
      id: "browse-notes",
      category: "Note Actions",
      label: "Search & Navigate Notes",
      icon: <Search size={14} />,
      shortcut: getShortcut("browse", "⌘P"),
      keywords: ["search", "notes", "browse", "switch", "open", "list", "find", "navigation"],
      action: () => {
        onClose();
        onOpenSmartSearch?.();
      },
    },
    {
      id: "find-in-note",
      category: "Note Actions",
      label: "Find in Current Note",
      icon: <Search size={14} />,
      shortcut: getShortcut("find", "⌘F"),
      disabled: !activeNoteId,
      keywords: ["find", "search", "in note", "text", "replace"],
      action: () => {
        onClose();
        onFindInNote?.();
      },
    },
    {
      id: "duplicate-note",
      category: "Note Actions",
      label: "Duplicate Note",
      icon: <Copy size={14} />,
      shortcut: getShortcut("duplicate", "⌘D"),
      disabled: !activeNoteId,
      keywords: ["duplicate", "clone", "copy note"],
      action: () => {
        onDuplicateNote();
        onClose();
      },
    },
    {
      id: "pin-note",
      category: "Note Actions",
      label: activeNote?.is_pinned ? "Unpin Note from Top" : "Pin Note to Top",
      icon: <Pin size={14} />,
      shortcut: getShortcut("pin", "⇧⌘P"),
      disabled: !activeNoteId,
      keywords: ["pin", "unpin", "top", "sticky", "favorite"],
      action: () => {
        if (activeNoteId) {
          onTogglePin(activeNoteId);
          onClose();
        }
      },
    },
    {
      id: "delete-note",
      category: "Note Actions",
      label: "Move Note to Trash",
      icon: <Trash2 size={14} className="text-red-400" />,
      shortcut: getShortcut("delete", "⇧⌘⌫"),
      disabled: !activeNoteId,
      keywords: ["delete", "trash", "remove", "erase"],
      action: () => {
        if (activeNoteId) {
          onDeleteNote(activeNoteId);
          onClose();
        }
      },
    },
    {
      id: "prev-note",
      category: "Note Actions",
      label: "Previous Note in List",
      icon: <ArrowUp size={14} />,
      shortcut: getShortcut("prev_note", "⌥↑"),
      keywords: ["previous", "prev", "up", "note"],
      action: () => {
        onClose();
        onPreviousNote?.();
      },
    },
    {
      id: "next-note",
      category: "Note Actions",
      label: "Next Note in List",
      icon: <ArrowDown size={14} />,
      shortcut: getShortcut("next_note", "⌥↓"),
      keywords: ["next", "down", "note"],
      action: () => {
        onClose();
        onNextNote?.();
      },
    },
    {
      id: "history-back",
      category: "Note Actions",
      label: "Go Back in History",
      icon: <ChevronLeft size={14} />,
      shortcut: getShortcut("history_back", "⌘["),
      keywords: ["back", "history"],
      action: () => {
        onGoBack();
        onClose();
      },
    },
    {
      id: "history-forward",
      category: "Note Actions",
      label: "Go Forward in History",
      icon: <ChevronRight size={14} />,
      shortcut: getShortcut("history_forward", "⌘]"),
      keywords: ["forward", "history"],
      action: () => {
        onGoForward();
        onClose();
      },
    },

    // ─── 5. APP CONTROLS ───
    {
      id: "open-full-settings",
      category: "App Controls",
      label: "Open Settings Window",
      badge: "Window",
      icon: <Settings size={14} />,
      shortcut: getShortcut("settings", "⌘,"),
      keywords: ["settings", "preferences", "config", "window", "options", "setup", "aliases"],
      action: () => {
        onClose();
        openSettingsWindow().catch(console.error);
      },
    },
    {
      id: "shortcuts-sheet",
      category: "App Controls",
      label: "Shortcuts Cheatsheet",
      icon: <Keyboard size={14} />,
      shortcut: getShortcut("shortcuts_help", "⌘/"),
      keywords: ["shortcuts", "cheatsheet", "hotkeys", "keys", "help"],
      action: () => {
        onClose();
        onShowShortcuts?.();
      },
    },
    {
      id: "toggle-fullscreen",
      category: "App Controls",
      label: isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen",
      icon: <Maximize size={14} />,
      shortcut: getShortcut("toggle_fullscreen", "⌃F"),
      keywords: ["fullscreen", "maximize", "green button", "window", "expand", "screen"],
      action: () => {
        onClose();
        onToggleFullscreen?.();
      },
    },
    {
      id: "hide-window",
      category: "App Controls",
      label: "Hide Window",
      icon: <X size={14} />,
      shortcut: getShortcut("hide", "⌘W"),
      keywords: ["hide", "close", "minimize", "dismiss", "background"],
      action: () => {
        onClose();
        hideWindow().catch(console.error);
      },
    },
    {
      id: "quit-app",
      category: "App Controls",
      label: "Quit RayNote",
      icon: <Power size={14} className="text-red-400" />,
      shortcut: getShortcut("quit", "⌘Q"),
      keywords: ["quit", "exit", "close app", "terminate", "kill"],
      action: () => {
        quitApp().catch(console.error);
      },
    },
  ];

  // Sub-view: Appearance mode options
  const appearanceSubActions: ActionItem[] = [
    {
      id: "sub-app-dark",
      category: "Appearance",
      label: "Dark Mode",
      badge: currentTheme === "dark" ? "Selected" : undefined,
      icon: <Moon size={14} className="text-indigo-400" />,
      keywords: ["dark", "mode", "night", "black", "obsidian"],
      action: () => handleApplyTheme("dark"),
    },
    {
      id: "sub-app-light",
      category: "Appearance",
      label: "Light Mode",
      badge: currentTheme === "light" ? "Selected" : undefined,
      icon: <Sun size={14} className="text-amber-400" />,
      keywords: ["light", "mode", "day", "white", "bright"],
      action: () => handleApplyTheme("light"),
    },
    {
      id: "sub-app-system",
      category: "Appearance",
      label: "System Auto (Follow macOS)",
      badge: currentTheme === "system" ? "Selected" : undefined,
      icon: <Monitor size={14} className="text-sky-400" />,
      keywords: ["system", "auto", "mac", "os", "match"],
      action: () => handleApplyTheme("system"),
    },
  ];

  // Sub-view: Accent color options
  const accentSubActions: ActionItem[] = ACCENT_OPTIONS.map((acc) => ({
    id: `sub-acc-${acc.id}`,
    category: "Accent Themes",
    label: acc.name,
    badge: currentAccent === acc.id ? "Selected" : undefined,
    icon: (
      <span
        className="w-4 h-4 rounded-full inline-block border-2 border-white/30 shadow-md"
        style={{ backgroundColor: acc.color }}
      />
    ),
    keywords: ["accent", "theme", "color", acc.name.toLowerCase()],
    action: () => handleApplyAccent(acc.id),
  }));

  // Sub-view: Font options
  const fontSubActions: ActionItem[] = FONT_OPTIONS.map((font) => ({
    id: `sub-font-${font.id}`,
    category: "Editor Fonts",
    label: font.name,
    badge: currentFont === font.id ? "Selected" : undefined,
    icon: <Type size={14} />,
    keywords: ["font", font.name.toLowerCase()],
    action: () => handleApplyFont(font.id),
  }));

  // Sub-view: Zoom options
  const zoomSubActions: ActionItem[] = [
    {
      id: "sub-z-80",
      category: "Zoom Levels",
      label: "80% (Compact)",
      badge: Math.round(zoomLevel * 100) === 80 ? "Selected" : undefined,
      icon: <ZoomOut size={14} />,
      action: () => handleApplyZoom(0.8),
    },
    {
      id: "sub-z-100",
      category: "Zoom Levels",
      label: "100% (Standard)",
      badge: Math.round(zoomLevel * 100) === 100 ? "Selected" : undefined,
      icon: <ZoomIn size={14} />,
      action: () => handleApplyZoom(1.0),
    },
    {
      id: "sub-z-120",
      category: "Zoom Levels",
      label: "120% (Default)",
      badge: Math.round(zoomLevel * 100) === 120 ? "Selected" : undefined,
      icon: <RotateCcw size={14} />,
      action: () => handleApplyZoom(1.2),
    },
    {
      id: "sub-z-140",
      category: "Zoom Levels",
      label: "140% (Enlarged)",
      badge: Math.round(zoomLevel * 100) === 140 ? "Selected" : undefined,
      icon: <ZoomIn size={14} />,
      action: () => handleApplyZoom(1.4),
    },
    {
      id: "sub-z-160",
      category: "Zoom Levels",
      label: "160% (Large)",
      badge: Math.round(zoomLevel * 100) === 160 ? "Selected" : undefined,
      icon: <ZoomIn size={14} />,
      action: () => handleApplyZoom(1.6),
    },
    {
      id: "sub-z-180",
      category: "Zoom Levels",
      label: "180%",
      badge: Math.round(zoomLevel * 100) === 180 ? "Selected" : undefined,
      icon: <ZoomIn size={14} />,
      action: () => handleApplyZoom(1.8),
    },
  ];

  // Filtering with Alias Support and Prioritization
  const filterList = (list: ActionItem[]) => {
    const q = search.toLowerCase().trim();
    if (!q) return list;

    const matched = list.filter((a) => {
      const alias = (aliases[a.id] || "").toLowerCase();
      if (alias && (alias === q || alias.startsWith(q) || alias.includes(q))) return true;
      if (a.label.toLowerCase().includes(q)) return true;
      if (a.category.toLowerCase().includes(q)) return true;
      if (a.badge && a.badge.toLowerCase().includes(q)) return true;
      if (a.keywords && a.keywords.some((k) => k.toLowerCase().includes(q))) return true;
      return false;
    });

    // Prioritize exact alias match or alias prefix match
    return matched.sort((a, b) => {
      const aAlias = (aliases[a.id] || "").toLowerCase();
      const bAlias = (aliases[b.id] || "").toLowerCase();
      const aExact = aAlias === q;
      const bExact = bAlias === q;
      if (aExact && !bExact) return -1;
      if (!aExact && bExact) return 1;
      const aPrefix = aAlias.startsWith(q);
      const bPrefix = bAlias.startsWith(q);
      if (aPrefix && !bPrefix) return -1;
      if (!aPrefix && bPrefix) return 1;
      return 0;
    });
  };

  const rawFilteredActions = filterList(actions);
  const filteredActions = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return rawFilteredActions;

    // Separate into:
    // 1. Exact alias matches (e.g. typing "fo" matches command with alias "fo")
    // 2. Prefix alias matches (e.g. typing "f" matches command with alias "fo")
    // 3. Other command matches (by label, category, keyword, etc.)
    const exactAliasActions: ActionItem[] = [];
    const prefixAliasActions: ActionItem[] = [];
    const otherCommandActions: ActionItem[] = [];

    for (const action of rawFilteredActions) {
      const alias = (aliases[action.id] || "").toLowerCase();
      if (alias && alias === q) {
        exactAliasActions.push(action);
      } else if (alias && alias.startsWith(q)) {
        prefixAliasActions.push(action);
      } else {
        otherCommandActions.push(action);
      }
    }

    // Commands matching aliases are prioritized at the top
    if (exactAliasActions.length > 0 || prefixAliasActions.length > 0) {
      return [...exactAliasActions, ...prefixAliasActions, ...otherCommandActions];
    }

    return otherCommandActions;
  }, [search, rawFilteredActions, aliases]);
  const highlightAction = (category: string, label: string, options: Parameters<NonNullable<typeof onHighlight>>[0]): ActionItem => ({
    id: `highlight-${category}-${label}`,
    category,
    label,
    icon: <Highlighter size={14} />,
    action: () => {
      onClose();
      onHighlight?.(options);
    },
  });

  const filteredHighlight = view === "sub_highlight" ? filterList([
    ...HIGHLIGHT_COLORS.map(color => highlightAction("Color", color[0].toUpperCase() + color.slice(1), { color })),
    ...HIGHLIGHT_STYLES.map(([style, label]) => highlightAction("Pattern", label, { style })),
    highlightAction("Highlight", "Clear highlight", null),
  ]) : [];

  const filteredAppearance = filterList(appearanceSubActions);
  const filteredAccents = filterList(accentSubActions);
  const filteredFonts = filterList(fontSubActions);
  const filteredZoom = filterList(zoomSubActions);

  const getActiveItems = () => {
    switch (view) {
      case "sub_highlight":
        return filteredHighlight;
      case "sub_appearance":
        return filteredAppearance;
      case "sub_accents":
        return filteredAccents;
      case "sub_fonts":
        return filteredFonts;
      case "sub_zoom":
        return filteredZoom;
      case "actions":
      default:
        return filteredActions;
    }
  };

  const listRef = useRef<HTMLDivElement>(null);
  const selectionFromPointer = useRef(false);
  const lastMousePosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const handleItemMouseMove = useCallback((idx: number, e: React.MouseEvent) => {
    const dx = Math.abs(e.clientX - lastMousePosRef.current.x);
    const dy = Math.abs(e.clientY - lastMousePosRef.current.y);
    if (dx > 3 || dy > 3) {
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      if (idx !== selectedIndex) {
        selectionFromPointer.current = true;
        setSelectedIndex(idx);
      }
    }
  }, [selectedIndex]);

  const isSubView =
    view === "sub_appearance" ||
    view === "sub_accents" ||
    view === "sub_fonts" ||
    view === "sub_zoom" ||
    view === "sub_highlight";

  const currentItems = getActiveItems();

  // Prefetch CommandPalette sub-views chunk after 1500ms idle timer
  useEffect(() => {
    const timer = setTimeout(() => {
      import("./PaletteSubViews");
    }, 1500);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (isOpen) {
      setSearch("");
      setSelectedIndex(0);
      setView(initialView);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [isOpen, initialView]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [search, view]);

  // Hover updates the highlight without moving the list under the pointer.
  useLayoutEffect(() => {
    if (selectionFromPointer.current) {
      selectionFromPointer.current = false;
      return;
    }
    const list = listRef.current;
    if (!list) return;
    if (selectedIndex === 0) {
      list.scrollTop = 0;
      return;
    }
    const selectedEl = list.querySelector<HTMLElement>(".is-selected");
    revealMenuItem(list, selectedEl);
  }, [isOpen, search, selectedIndex, view]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (view !== "actions" && initialView === "actions") {
          setView("actions");
          setSearch("");
          setSelectedIndex(0);
        } else {
          onClose();
        }
        return;
      }
      if (e.key === "Tab" || ((e.metaKey || e.ctrlKey) && (e.key === "p" || e.key === "P"))) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        onOpenSmartSearch?.();
        return;
      }
      if (e.key === "ArrowDown") {
        const { repeat } = e;
        e.preventDefault();
        e.stopPropagation();
        if (currentItems.length > 0) {
          setSelectedIndex((i) => nextMenuIndex(i, currentItems.length, 1, repeat));
        }
        return;
      }
      if (e.key === "ArrowUp") {
        const { repeat } = e;
        e.preventDefault();
        e.stopPropagation();
        if (currentItems.length > 0) {
          setSelectedIndex((i) => nextMenuIndex(i, currentItems.length, -1, repeat));
        }
        return;
      }
      if (e.key === "Backspace" && isSubView && !search) {
        e.preventDefault();
        e.stopPropagation();
        setView("actions");
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const action = currentItems[selectedIndex];
        if (action && !action.disabled) action.action();
        return;
      }
    },
    [
      view,
      initialView,
      isSubView,
      search,
      currentItems,
      selectedIndex,
      onOpenSmartSearch,
      onClose,
    ]
  );

  if (!isOpen) return null;

  return (
    <div className="command-overlay command-palette-overlay" onClick={onClose}>
      <div
        className="command-palette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Search Header */}
        <div className="command-search">
          {isSubView ? (
            <button
              type="button"
              className="mr-1.5 p-1 rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--btn-liquid-bg)] transition-colors"
              onClick={() => {
                setView("actions");
                setSearch("");
              }}
              title="Back to All Actions (Backspace)"
            >
              <ChevronLeft size={16} />
            </button>
          ) : (
            <Search size={14} className="text-[var(--text-muted)] flex-shrink-0" />
          )}

          <input
            ref={inputRef}
            type="text"
            onKeyDown={handleKeyDown}
            placeholder={
              view === "actions"
                ? "Search commands & settings…"
                : view === "sub_appearance"
                  ? "Choose appearance (Dark, Light, System)…"
                  : view === "sub_accents"
                    ? "Search accent themes…"
                    : view === "sub_fonts"
                      ? "Search typography…"
                      : view === "sub_highlight"
                        ? "Search highlight colors and patterns…"
                        : "Search zoom levels…"
            }
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            autoFocus
          />

          {isSubView ? (
            <button
              type="button"
              className="command-view-switch-btn"
              onClick={() => {
                setView("actions");
                setSearch("");
              }}
            >
              ← Back to Actions
            </button>
          ) : (
            <button
              type="button"
              className="command-view-switch-btn"
              onClick={() => {
                onClose();
                onOpenSmartSearch?.();
              }}
              title="Search and navigate notes"
            >
              Notes ({browseHotkey})
            </button>
          )}
        </div>

        {/* List of actions or notes */}
        <div className="command-list" ref={listRef}>
          {/* Actions & Settings View */}
          {view === "actions" &&
            filteredActions.map((item, idx) => {
              // Group divider header when category changes
              const prevItem = filteredActions[idx - 1];
              const showCategoryHeader = !prevItem || prevItem.category !== item.category;
              const itemAlias = aliases[item.id];

              return (
                <div key={item.id}>
                  {showCategoryHeader && (
                    <div className="command-category-header">
                      {item.category}
                    </div>
                  )}
                  <button
                    className={`command-item ${idx === selectedIndex ? "is-selected" : ""}`}
                    onClick={() => {
                      if (!item.disabled) item.action();
                    }}
                    onMouseMove={(e) => handleItemMouseMove(idx, e)}
                    style={item.disabled ? { opacity: 0.35, cursor: "default" } : undefined}
                  >
                    <div className="command-item-icon">{item.icon}</div>
                    <div className="command-item-text flex items-center min-w-0 flex-1 gap-2">
                      <span className={`command-item-label truncate ${item.disabled ? "disabled" : ""}`}>
                        {item.label}
                      </span>
                      {item.subtitle && (
                        <span className="text-[11px] text-[var(--text-muted)] truncate opacity-60 font-normal">
                          {item.subtitle}
                        </span>
                      )}
                    </div>
                    {(itemAlias || item.badge || item.shortcut) && (
                      <div className="command-item-meta">
                        {itemAlias && (
                          <span className="command-alias-badge" title={`Alias: ${itemAlias}`}>
                            {itemAlias}
                          </span>
                        )}
                        {item.badge && (
                          <span className={`command-badge ${item.badge === "ON" ? "is-on" : ""}`}>
                            {item.badge}
                          </span>
                        )}
                        {item.shortcut && (
                          <div className="command-item-shortcut">
                            {item.shortcut.map((k, i) => (
                              <kbd key={i}>{k}</kbd>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </button>
                </div>
              );
            })}

          {/* Sub-Views: Appearance / Accents / Fonts / Zoom (Code-split with React.lazy) */}
          {isSubView && view !== "sub_highlight" && (
            <Suspense fallback={null}>
              <PaletteSubViews
                view={view as "sub_appearance" | "sub_accents" | "sub_fonts" | "sub_zoom"}
                filteredAppearance={filteredAppearance}
                filteredAccents={filteredAccents}
                filteredFonts={filteredFonts}
                filteredZoom={filteredZoom}
                selectedIndex={selectedIndex}
                handleItemMouseMove={handleItemMouseMove}
              />
            </Suspense>
          )}

          {view === "sub_highlight" && filteredHighlight.map((item, idx) => (
            <div key={item.id}>
              {item.category !== filteredHighlight[idx - 1]?.category && (
                <div className="command-category-header">{item.category}</div>
              )}
              <button
                type="button"
                className={`command-item ${idx === selectedIndex ? "is-selected" : ""}`}
                onClick={item.action}
                onMouseMove={event => handleItemMouseMove(idx, event)}
              >
                <span className="command-item-icon">{item.icon}</span>
                <span className="command-item-label">{item.label}</span>
              </button>
            </div>
          ))}

          {currentItems.length === 0 && (
            <div style={{ padding: "24px 16px", textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
              {view === "actions"
                ? `No matching commands for "${search}"`
                : "No matching options"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
