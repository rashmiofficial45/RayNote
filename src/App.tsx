import { DEFAULT_ZOOM, readZoom, ZOOM_KEYS, ZOOM_MODE_KEY, type ZoomMode } from "./lib/zoom";
import { listen, type Event as TauriEvent } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
/**
 * RayNote Main Application Controller (App.tsx)
 *
 * Core architectural responsibilities:
 * - State Management & Note Caching: Delivers 0ms note switching via two-tier caching:
 *   synchronous in-memory LRU cache (`noteCache`),
 *   coupled with asynchronous reconciliation against SQLite via Tauri IPC.
 * - File Ingestion & Drag-and-Drop: Handles drag-over overlays, local Markdown import,
 *   and zero-write non-destructive file previews via `MarkdownViewerModal`.
 * - Window Lifecycle & Sizing: Controls native borderless window resizing, focus restoration,
 *   window dimension persistence across restarts, and always-on-top toggling.
 * - Global Shortcuts & Palette Dispatch: Listens to Cmd/Ctrl shortcuts (search, new note,
 *   delete, zoom, formatting) and coordinates the Raycast-style Command Palette.
 * - Multi-Window Sync: Subscribes to settings events to propagate theme, font, zoom,
 *   and alias modifications immediately across Tauri windows.
 */

import { useState, useEffect, useEffectEvent, useLayoutEffect, useCallback, useRef, lazy, Suspense } from "react";
import { TitleBar } from "./components/TitleBar";
import { MoveToTrashDialog } from "./components/MoveToTrashDialog";
import { TrashDialog } from "./components/TrashDialog";
import { runEditorCommand } from "./editor/shortcutsExtension";
import { executeContextMenuAction, resolveContextMenuState } from "./editor/contextMenuUtils";
import { togglePreference } from "./lib/preferenceCommands";
import { performHaptic } from "./lib/haptics";
import { CommandPalette, type PaletteView } from "./components/CommandPalette";
import { NoteEditor } from "./components/NoteEditor";
import { Toast, ToastData } from "./components/Toast";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { SmartSearch, clearCachedRecentSearchResults } from "./components/SmartSearch";
import { SwitchConflictModal, SwitchConflictInfo } from "./components/SwitchConflictModal";
import { saveStatusStore } from "./lib/saveStatusStore";
import { copyToClipboard } from "./lib/clipboard";
import type { PreviewFileData } from "./components/MarkdownViewerModal";
const MarkdownViewerModal = lazy(() =>
  import("./components/MarkdownViewerModal").then((m) => ({ default: m.MarkdownViewerModal }))
);
import { WindowResizeHandles } from "./components/WindowResizeHandles";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  STORAGE_KEYS,
  safeLocalStorageGetItem,
  safeLocalStorageSetItem,
  safeLocalStorageRemoveItem,
  createCoalescedWriter,
  readActiveNoteSnapshot,
  clearActiveNoteSnapshot,
} from "./lib/storage";
import {
  getNoteTitle,
  getPreviewText,
  noteContentToMarkdown,
  noteContentToPlainText,
  downloadFile,
  extractTitleFromMarkdown,
} from "./lib/utils";
import type { Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { smartToggleMark } from "./editor/formatMemory";
import { dismissSlashCommand } from "./editor/SlashCommand";
import { dismissNoteLinkPicker } from "./editor/InternalNoteLink";
import { prepareImport, type PreparedImport } from "./editor/importDocument";
import { ImportAttachmentsDialog } from "./components/ImportAttachmentsDialog";
import {
  getRecentNotes,
  moveLibraryToTrash,
  getAdjacentNote,
  getNote,
  createNote,
  createNoteWithContent,
  updateNote,
  deleteNote,
  discardEditorNote,
  readEditorRecoverySnapshot,
  getEditorNoteId,
  handoffEditorRecovery,
  togglePin,
  saveWindowSize,
  hideWindow,
  quitApp,
  openSettingsWindow,
  setAlwaysOnTop,
  exportAllNotesFromDb,
  registerExitFlushHandler,
  registerPanelHideHandler,
  flushEditorNow,
  flushSaveQueue,
  type Note,
  NoteSummary,
} from "./lib/db";
import { initTheme } from "./lib/theme";
import { useRevealWindow } from "./lib/useRevealWindow";
import { installAppUpdate, useUpdateNotifications } from "./lib/appUpdates";
import { useWhatsNew } from "./lib/whatsNew";
import { WhatsNewDialog } from "./components/WhatsNew";
import { UpdateBanner } from "./components/UpdateBanner";
import { registerEditorFlushHandler } from "./lib/editorFlush";
import { registerClearAllNotesHandler } from "./lib/noteDeletion";
import { noteCache } from "./lib/noteCache";
import { titleStore } from "./lib/titleStore";
import { blockSelectionPluginKey, isBlockGestureActive } from "./extensions/BlockSelection";
import { broadcastSync, listenToSettingsSync, matchesEvent, nativeShortcut, isHyperActive } from "./lib/settingsSync";
import { getStoredCommandsConfig, getClipboardMenuShortcuts, OPEN_TRASH_HOTKEY, CommandRow } from "./lib/commandsConfig";
import {
  Check,
  Copy,
  Plus,
  Pin,
  Trash2,
  FileDown,
  Link2,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Upload,
  Eye,
  FileText,
  AlertTriangle,
} from "lucide-react";

/** A recovery marker may outlive an interrupted write. Only reuse an empty
 * placeholder or a row that still holds the same document. */
function isRecoveryPlaceholder(content: string): boolean {
  if (!content) return true;
  try {
    const doc = JSON.parse(content);
    return doc?.type === "doc" && Array.isArray(doc.content) && doc.content.every(
      (block: { type?: string; content?: { type?: string; text?: string }[] }) =>
        (block.type === "heading" || block.type === "paragraph") &&
        (block.content ?? []).every(child => child.type === "text" && child.text === "")
    );
  } catch {
    return false;
  }
}

function App() {
  /**
   * Note summaries list state.
   * Hydrates immediately from localStorage on startup to prevent white/empty-screen flashes,
   * then updates once SQLite asynchronous data is returned.
   */
  const [recentNotes, setRecentNotes] = useState<NoteSummary[]>(() => {
    try {
      const cached = safeLocalStorageGetItem(STORAGE_KEYS.CACHED_NOTES);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch { }
    return [];
  });
  const [activeNoteSummary, setActiveNoteSummary] = useState<NoteSummary | null>(null);

  // A picker still needs the authoritative post-save list. Avoid rerendering
  // the entire window on its opening frame if this read changed nothing.
  const refreshPickerNotes = useCallback((fresh: NoteSummary[]) => {
    setRecentNotes(previous => previous.length === fresh.length && previous.every((old, i) => {
      const row = fresh[i];
      return old.id === row.id && old.updated_at === row.updated_at && old.created_at === row.created_at &&
        old.is_pinned === row.is_pinned && old.title === row.title && old.preview === row.preview;
    }) ? previous : fresh);
  }, []);

  // Alias for compatibility with components expecting notes list
  const notes = recentNotes;
  const setNotes = setRecentNotes;

  /**
   * Tracks the currently selected note ID.
   * Priority: 1. Previously active note from localStorage, 2. First note in cache, 3. null.
   */
  const [activeNoteId, setActiveNoteId] = useState<string | null>(() => {
    const saved = readActiveNoteSnapshot()?.id || safeLocalStorageGetItem("notefast_active_note_id");
    if (saved) return saved;
    try {
      const cached = safeLocalStorageGetItem(STORAGE_KEYS.CACHED_NOTES);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed[0].id;
      }
    } catch { }
    return null;
  });
  const [readOnlyNoteId, setReadOnlyNoteId] = useState<string | null>(null);

  // Active fetch tracker to guard against out-of-order SQLite responses
  const activeFetchIdRef = useRef(0);
  const [isClearingNotes, setIsClearingNotes] = useState(false);
  const [isExiting, setIsExiting] = useState(false);
  const exitingRef = useRef(false);
  const releaseExitLock = useRef<(() => void) | null>(null);
  const [moveToTrash, setMoveToTrash] = useState<{ id: string; title: string } | null>(null);
  const clearingNotesRef = useRef<Promise<void> | null>(null);
  const deletingNoteRef = useRef<string | null>(null);

  const [libraryUnavailable, setLibraryUnavailable] = useState(false);
  const [isBootReady, setIsBootReady] = useState(false);
  const [startupRouteResolved, setStartupRouteResolved] = useState(false);
  const [initialDocument, setInitialDocument] = useState<{ id: string; loaded: boolean } | null>(null);
  const firstViewReady = isBootReady && startupRouteResolved &&
    (!activeNoteId || initialDocument?.id === activeNoteId);
  const initialViewReady = useRef(false);
  const handleInitialDocument = useCallback((id: string, loaded: boolean) => {
    if (!initialViewReady.current) setInitialDocument({ id, loaded });
  }, []);
  useEffect(() => {
    if (firstViewReady) initialViewReady.current = true;
  }, [firstViewReady]);
  useRevealWindow(firstViewReady);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const fullscreenPending = useRef(false);
  const fullscreenScrollAnchor = useRef<{
    scroller: HTMLElement;
    block: Element;
    offset: number;
    edge: "start" | "end" | null;
  } | null>(null);
  useLayoutEffect(() => {
    const anchor = fullscreenScrollAnchor.current;
    fullscreenScrollAnchor.current = null;
    if (!anchor) return;
    const { scroller, block, offset, edge } = anchor;
    function restoreScroll() {
      const content = block.parentElement;
      if (!content || !scroller.contains(block)) return;
      const bounds = block.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const target = scroller.scrollTop + bounds.top - viewport.top
        - Math.max(offset, 52 - bounds.height);
      const contentBottom = content.getBoundingClientRect().bottom;
      const lastPage = Math.max(0, scroller.scrollTop + contentBottom - viewport.bottom);
      let top = Math.max(0, Math.min(target, lastPage));
      if (edge === "start") top = 0;
      if (edge === "end") top = lastPage;
      scroller.scrollTo({ top, behavior: "instant" });
    }
    restoreScroll();
    const observer = new ResizeObserver(() => {
      restoreScroll();
      observer.disconnect();
    });
    observer.observe(scroller);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        // WKWebView can publish its viewport after the IPC reply.
        restoreScroll();
        scroller.removeAttribute("data-fullscreen-resizing");
      });
    });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      scroller.removeAttribute("data-fullscreen-resizing");
    };
  }, [isFullscreen]);
  const toggleFullscreen = useCallback(async () => {
    if (fullscreenPending.current) return;
    fullscreenPending.current = true;
    const scroller = document.querySelector<HTMLElement>(".app-shell [data-scroll-container]");
    try {
      const content = scroller?.querySelector(".tiptap");
      if (scroller && content?.children.length) {
        scroller.setAttribute("data-fullscreen-resizing", "");
        const viewport = scroller.getBoundingClientRect();
        const { top } = viewport;
        const blocks = content.children;
        // Find the first block below the header without walking the whole note.
        let first = 0;
        let last = blocks.length - 1;
        while (first < last) {
          const middle = (first + last) >>> 1;
          if (blocks[middle].getBoundingClientRect().bottom <= top + 52) first = middle + 1;
          else last = middle;
        }
        const block = blocks[first];
        // A note that fits the fullscreen viewport can be at both edges.
        // Its zero scroll offset takes precedence when returning to windowed mode.
        let edge: "start" | "end" | null = null;
        if (scroller.scrollTop <= 2) edge = "start";
        else if (content.getBoundingClientRect().bottom <= viewport.bottom + 2) edge = "end";
        fullscreenScrollAnchor.current = {
          scroller,
          block,
          offset: block.getBoundingClientRect().top - top,
          edge,
        };
      }
      setIsFullscreen(await invoke<boolean>("toggle_note_fullscreen"));
    } catch (error) {
      fullscreenScrollAnchor.current = null;
      scroller?.removeAttribute("data-fullscreen-resizing");
      console.error("Failed to toggle fullscreen:", error);
    } finally {
      fullscreenPending.current = false;
    }
  }, []);
  const [activePanel, setActivePanel] = useState<"palette" | "notes" | "shortcuts" | "find" | "trash" | null>(null);
  const [paletteInitialView, setPaletteInitialView] = useState<PaletteView>("actions");
  const closePalette = useCallback(() => setActivePanel((panel) => panel === "palette" ? null : panel), []);
  const closeSmartSearch = useCallback(() => setActivePanel((panel) => panel === "notes" ? null : panel), []);
  const closeShortcuts = useCallback(() => setActivePanel((panel) => panel === "shortcuts" ? null : panel), []);
  const closeFind = useCallback(() => setActivePanel((panel) => panel === "find" ? null : panel), []);
  const [isLoading, setIsLoading] = useState(() => {
    try {
      const cached = safeLocalStorageGetItem(STORAGE_KEYS.CACHED_NOTES);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) return false;
      }
    } catch { }
    return true;
  });
  const [zoomLevels, setZoomLevels] = useState(() => ({
    windowed: readZoom("windowed"),
    fullscreen: readZoom("fullscreen"),
  }));
  const zoomMode: ZoomMode = isFullscreen ? "fullscreen" : "windowed";
  const zoomLevel = zoomLevels[zoomMode];
  const setZoomLevel = useCallback((value: number) => {
    setZoomLevels((levels) => ({ ...levels, [zoomMode]: value }));
    safeLocalStorageSetItem(ZOOM_KEYS[zoomMode], String(value));
    broadcastSync({ type: "zoom", mode: zoomMode, value });
  }, [zoomMode]);

  const [switchConflict, setSwitchConflict] = useState<SwitchConflictInfo | null>(null);
  const [editorReloadKey, setEditorReloadKey] = useState(0);

  const [escLosesFocus, setEscLosesFocus] = useState<boolean>(() => {
    return safeLocalStorageGetItem("notefast_esc_loses_focus") === "true";
  });

  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);

  // Focus and cursor tracking for hiding menu bar and formatting controls in idle mode
  const [isWindowFocused, setIsWindowFocused] = useState(() => {
    return typeof document !== "undefined" ? document.hasFocus() : true;
  });
  const [isMouseOverApp, setIsMouseOverApp] = useState(false);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    getCurrentWindow().isFocused().then((focused) => {
      setIsWindowFocused(focused);
    }).catch(() => { });

    getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      setIsWindowFocused(focused);
      if (!focused) {
        setIsMouseOverApp(false);
      }
    }).then((fn) => {
      if (disposed) fn(); else unlisten = fn;
    }).catch(() => { });

    const handleFocus = () => setIsWindowFocused(true);
    const handleBlur = () => {
      setIsWindowFocused(false);
      setIsMouseOverApp(false);
    };

    const handleMouseLeave = () => {
      setIsMouseOverApp(false);
    };

    const handleMouseOut = (e: MouseEvent) => {
      if (!e.relatedTarget) {
        setIsMouseOverApp(false);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const inBounds =
        e.clientX >= 0 &&
        e.clientX <= window.innerWidth &&
        e.clientY >= 0 &&
        e.clientY <= window.innerHeight;
      setIsMouseOverApp((prev) => (prev !== inBounds ? inBounds : prev));
    };

    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("mouseout", handleMouseOut);
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    document.addEventListener("mouseleave", handleMouseLeave);

    return () => {
      disposed = true;
      if (unlisten) unlisten();
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("mouseout", handleMouseOut);
      window.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("mouseleave", handleMouseLeave);
    };
  }, []);

  const isCursorInPage = isWindowFocused && isMouseOverApp;

  useEffect(() => {
    safeLocalStorageSetItem(ZOOM_MODE_KEY, zoomMode);
    broadcastSync({ type: "zoom_mode", value: zoomMode });
  }, [zoomMode]);

  // Synchronize settings changes across the entire app immediately
  useEffect(() => {
    return listenToSettingsSync({
      onZoomChange: (value, mode) => setZoomLevels((levels) =>
        levels[mode] === value ? levels : { ...levels, [mode]: value }),
      onEscLosesFocusChange: (val) => setEscLosesFocus(val),
      onAlwaysOnTopChange: (val) => {
        setAlwaysOnTop(val).catch(console.error);
      },
      onCommandsConfigChange: (val) => setCommandsConfig(val || getStoredCommandsConfig()),
      onNotesCleared: () => {
        activeFetchIdRef.current++;
        navigationHistoryRef.current = { ids: [], index: -1 };
        pendingNavigationRef.current = null;
        selectedNoteIdRef.current = null;
        const snapshot = readActiveNoteSnapshot();
        if (snapshot) discardEditorNote(snapshot.id);
        setNotes([]);
        setActiveNoteId(null);
        setActiveNoteSummary(null);
        titleStore.reset();
        noteCache.clear();
        clearCachedRecentSearchResults();
        clearActiveNoteSnapshot();
      },
      onFlushRequested: () => {
        flushEditorNow().then(() => flushSaveQueue()).catch(console.error);
      },
    });
  }, []);

  // Ensure the app and window always gain focus on pointer interaction
  useEffect(() => {
    const handleInteraction = () => {
      if (!document.hasFocus()) {
        window.focus();
        getCurrentWindow().setFocus().catch(() => { });
      }
    };
    window.addEventListener("pointerdown", handleInteraction, { passive: true });
    return () => {
      window.removeEventListener("pointerdown", handleInteraction);
    };
  }, []);

  // Persist window dimensions across restarts
  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout>;
    const handleResize = () => {
      clearTimeout(timeoutId);
      if (isFullscreen || fullscreenPending.current) return;
      timeoutId = setTimeout(() => {
        if (fullscreenPending.current) return;
        const width = window.innerWidth;
        const height = window.innerHeight;
        if (width >= 320 && height >= 400) {
          saveWindowSize(width, height).catch(() => { });
        }
      }, 200);
    };

    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      clearTimeout(timeoutId);
    };
  }, [isFullscreen]);

  const [toast, setToast] = useState<ToastData | null>(null);
  const toastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // History stack for navigating back/forward
  const navigationHistoryRef = useRef<{ ids: string[]; index: number }>(activeNoteId ? { ids: [activeNoteId], index: 0 } : { ids: [], index: -1 });
  const pendingNavigationRef = useRef<{ sourceId: string | null; requestId: number; history: { ids: string[]; index: number } } | null>(null);
  const selectedNoteIdRef = useRef(activeNoteId);
  const pruneHistory = useCallback((deleted: Set<string>) => {
    const prune = (history: { ids: string[]; index: number }) => {
      const ids: string[] = [];
      let index = -1;
      history.ids.forEach((id, oldIndex) => {
        if (!deleted.has(id) && ids[ids.length - 1] !== id) ids.push(id);
        if (oldIndex <= history.index) index = ids.length - 1;
      });
      return { ids, index };
    };
    navigationHistoryRef.current = prune(navigationHistoryRef.current);
    if (pendingNavigationRef.current) {
      pendingNavigationRef.current.history = prune(pendingNavigationRef.current.history);
    }
  }, []);

  const activeNote =
    (activeNoteSummary && activeNoteSummary.id === activeNoteId ? activeNoteSummary : null) ||
    notes.find((n) => n.id === activeNoteId) ||
    null;

  const showToast = useCallback((message: string, icon?: React.ReactNode) => {
    if (toastTimeoutRef.current) {
      clearTimeout(toastTimeoutRef.current);
    }
    setToast({ id: Date.now(), message, icon });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
    }, 1900);
  }, []);
  const updateNotice = useUpdateNotifications(firstViewReady || initialViewReady.current);
  const showWhatsNew = useWhatsNew(firstViewReady, updateNotice.installedVersion, notes.length === 0);
  const restartToUpdate = () => {
    void installAppUpdate().catch(() => showToast("Could not start the update. See Settings → About."));
  };
  const viewSoftwareUpdate = () => {
    void openSettingsWindow("updates").then(updateNotice.dismiss).catch(() => showToast("Could not open Software Updates."));
  };

  const handleSwitchFailed = useCallback(
    (failedId: string, err: unknown) => {
      console.warn(`[switch] Note switch aborted:`, err);
      setActiveNoteId(failedId);

      // Restore title and summary of the retained note (R05)
      const inRecents = recentNotes.find((n) => n.id === failedId);
      const cached = noteCache.get(failedId);
      if (inRecents) {
        setActiveNoteSummary(inRecents);
        titleStore.setTitle(inRecents.title);
      } else if (cached) {
        const title = cached.title || extractTitleFromMarkdown(cached.content) || "Untitled";
        titleStore.setTitle(title);
        const iso = new Date(cached.updatedAt).toISOString();
        setActiveNoteSummary({
          id: failedId,
          title,
          preview: getPreviewText(cached.content),
          created_at: iso,
          updated_at: iso,
          is_pinned: false,
        });
      } else {
        const fallbackNote = notes.find((n) => n.id === failedId);
        if (fallbackNote) {
          setActiveNoteSummary(fallbackNote);
          titleStore.setTitle(fallbackNote.title);
        } else {
          titleStore.reset();
        }
      }

      if (cached) {
        noteCache.persistActiveToLocalStorage(failedId, cached.content, cached.baseUpdatedAt, cached.unsaved);
      } else {
        safeLocalStorageSetItem("notefast_active_note_id", failedId);
      }

      const pendingNavigation = pendingNavigationRef.current;
      if (pendingNavigation?.sourceId === failedId && pendingNavigation.requestId === activeFetchIdRef.current) {
        navigationHistoryRef.current = pendingNavigation.history;
        pendingNavigationRef.current = null;
      }
      const unavailableId = err instanceof Error && err.name === "NoteUnavailableError"
        ? selectedNoteIdRef.current : null;
      if (unavailableId && unavailableId !== failedId) pruneHistory(new Set([unavailableId]));
      selectedNoteIdRef.current = failedId;

      const isTargetLoadError =
        err instanceof Error &&
        (err.message.includes("could not be loaded") || err.message.includes("Failed to load"));

      showToast(
        isTargetLoadError
          ? "Failed to open note. Staying on current note."
          : "Save failed. Staying on current note to protect unsaved changes.",
        <AlertTriangle size={14} className="text-amber-400" />
      );
    },
    [notes, recentNotes, showToast, pruneHistory]
  );

  // The editor owns the SQLite read. A second fetch here could finish after
  // a save and put an older document back into the cache and recovery store.
  const handleDocumentLoaded = useCallback((summary: NoteSummary) => {
    if (selectedNoteIdRef.current !== summary.id) return;
    const cached = noteCache.peek(summary.id);
    if (cached?.unsaved || cached?.baseUpdatedAt !== summary.updated_at) return;
    setActiveNoteSummary(summary);
    titleStore.setTitle(summary.title);
  }, []);

  const handleSelectNote = useCallback((id: string, summaryHint?: NoteSummary, recordHistory = true, historyIndex?: number) => {
    if (exitingRef.current) return;
    if (recordHistory && navigationHistoryRef.current.ids[navigationHistoryRef.current.index] === id &&
        selectedNoteIdRef.current === id) return;
    const requestId = ++activeFetchIdRef.current;
    if (recordHistory || historyIndex !== undefined) {
      const history = navigationHistoryRef.current;
      const previousPending = pendingNavigationRef.current;
      const liveId = getEditorNoteId();
      const supersedesPending = liveId !== null && previousPending && liveId === previousPending.sourceId && liveId !== selectedNoteIdRef.current;
      pendingNavigationRef.current = {
        sourceId: supersedesPending ? previousPending.sourceId : selectedNoteIdRef.current, requestId,
        history: supersedesPending ? previousPending.history : { ids: [...history.ids], index: history.index },
      };
    }
    selectedNoteIdRef.current = id;
    setActiveNoteId(id);

    // Apply summary hint or find in recents/cache without DB fetch
    if (summaryHint) {
      setActiveNoteSummary(summaryHint);
      titleStore.setTitle(summaryHint.title);
    } else {
      const inRecents = recentNotes.find((n) => n.id === id);
      if (inRecents) {
        setActiveNoteSummary(inRecents);
        titleStore.setTitle(inRecents.title);
      } else {
        const cached = noteCache.get(id);
        if (cached && cached.title !== undefined) {
          titleStore.setTitle(cached.title);
        } else {
          // Reset titleStore so the previous note's title does not flash
          titleStore.reset();
        }
      }
    }

    if (recordHistory) {
      const history = navigationHistoryRef.current;
      const ids = [...history.ids.slice(0, history.index + 1), id].slice(-50);
      navigationHistoryRef.current = { ids, index: ids.length - 1 };
    } else if (historyIndex !== undefined) {
      navigationHistoryRef.current = { ...navigationHistoryRef.current, index: historyIndex };
    }

    // Fast in-memory LRU cache check (0ms instantaneous switch)
    let cached = noteCache.get(id);
    if (!cached) {
      const snapshot = readActiveNoteSnapshot();
      if (snapshot?.id === id && snapshot.unsaved) {
        noteCache.set(id, snapshot.content, snapshot.baseUpdatedAt, undefined, 0, true);
        cached = noteCache.get(id);
      }
    }
    if (!cached) {
      // A pending load must not leave the previous note's recovery content under this ID.
      noteCache.persistActiveToLocalStorage(id, "");
    } else {
      if (!summaryHint) {
        const inRecents = recentNotes.find((n) => n.id === id);
        if (inRecents) {
          setActiveNoteSummary(inRecents);
        } else {
          // Legacy drafts may lack a revision. This date is display metadata only.
          const iso = new Date(Number.isFinite(cached.updatedAt) ? cached.updatedAt : Date.now()).toISOString();
          setActiveNoteSummary((prev) => (prev && prev.id === id ? prev : {
            id,
            title: "Untitled",
            preview: getPreviewText(cached.content),
            created_at: iso,
            updated_at: iso,
            is_pinned: false,
          }));
        }
      }
      noteCache.persistActiveToLocalStorage(id, cached.content, cached.baseUpdatedAt, cached.unsaved);
    }
  }, [recentNotes]);

  if (typeof window !== "undefined") {
    (window as any).__RAYNOTE_SELECT_NOTE__ = handleSelectNote;
  }

  // Local Markdown File Import & Preview States
  const [previewFile, setPreviewFile] = useState<PreviewFileData | null>(null);
  const [droppedFilePrompt, setDroppedFilePrompt] = useState<{ file: File; text: string } | null>(null);

  const [pendingImport, setPendingImport] = useState<PreparedImport | null>(null);
  const hasBlockingDialog = Boolean(droppedFilePrompt || previewFile || pendingImport || switchConflict || showWhatsNew.open);
  const visiblePanel = hasBlockingDialog ? null : activePanel;

  const dismissPanelOnEscape = useCallback(() => {
    if (!visiblePanel || visiblePanel === "trash") return;
    const selector = {
      notes: ".smart-search-modal",
      shortcuts: ".shortcuts-modal-container",
      palette: ".command-palette",
      find: ".find-bar-container",
    }[visiblePanel];
    setActivePanel(panel => panel === visiblePanel ? null : panel);
    // Restore the selection before the input unmounts. Deferring focus can
    // lose a keystroke or take focus back from a newly opened control.
    if (!document.hasFocus() || !document.activeElement?.closest(selector) ||
        !activeNoteId || getEditorNoteId() !== activeNoteId) return;
    const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
    if (editor && !editor.isDestroyed && editor.isEditable) editor.view.focus();
  }, [activeNoteId, visiblePanel]);

  useEffect(() => {
    if (hasBlockingDialog) setActivePanel(null);
  }, [hasBlockingDialog]);
  const imageDropRef = useRef<((file: File) => void) | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const viewFileInputRef = useRef<HTMLInputElement>(null);

  const handleTriggerImportFile = useCallback(() => {
    importFileInputRef.current?.click();
  }, []);

  const handleTriggerViewFile = useCallback(() => {
    viewFileInputRef.current?.click();
  }, []);

  // Quick View, drag and drop, and the file picker commit exactly the same
  // validated document, after any required local images have been supplied.
  const saveImport = useCallback(async ({ title, doc }: PreparedImport) => {
    const { content, ...summary } = await createNoteWithContent(title, JSON.stringify(doc));
    noteCache.set(summary.id, content, summary.updated_at, summary.title, 0);
    setNotes(prev => [summary, ...prev.filter(n => n.id !== summary.id)].slice(0, 30));
    handleSelectNote(summary.id, summary);
    showToast(`Imported "${summary.title}" to notes`, <Check size={14} />);
  }, [handleSelectNote, showToast]);

  const importDocument = useCallback(async (file: PreviewFileData) => {
    try {
      const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
      const prepared = prepareImport(file, editor?.schema);
      if (prepared.images.size) setPendingImport(prepared);
      else await saveImport(prepared);
    } catch (err) {
      console.error("Failed to import file:", err);
      showToast(err instanceof Error ? err.message : "Failed to import file", <Trash2 size={14} />);
      throw err; // Keep Quick View open for a retry.
    }
  }, [saveImport, showToast]);

  const processImportFile = useCallback(async (file: File, text?: string) => {
    try {
      text ??= await file.text();
    } catch {
      showToast("Failed to read file", <Trash2 size={14} />);
      return;
    }
    await importDocument({ name: file.name, content: text }).catch(() => {});
  }, [importDocument, showToast]);

  /**
   * Opens a file in the standalone MarkdownViewerModal for non-destructive reading.
   * Does NOT write to SQLite or mutate the user's note library unless they explicitly
   * choose "Import to Notes" inside the viewer.
   */
  const processViewFile = useCallback(
    async (file: File) => {
      try {
        const text = await file.text();
        setPreviewFile({
          name: file.name,
          content: text,
          size: file.size,
        });
      } catch (err) {
        console.error("Failed to preview file:", err);
        showToast("Failed to preview file", <Trash2 size={14} />);
      }
    },
    [showToast]
  );

  /**
   * Triggers file import from the hidden `<input type="file">` element.
   * Resets input value after execution to allow selecting the same file sequentially.
   */
  const handleImportFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processImportFile(file);
    }
    e.target.value = "";
  };

  /**
   * Triggers non-destructive file preview from the hidden preview input element.
   * Resets input value after execution.
   */
  const handleViewFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processViewFile(file);
    }
    e.target.value = "";
  };

  /**
   * Drag & drop file handler:
   * Displays the glassmorphism drop overlay when files are dragged into the window.
   */
  const handleDragOver = (e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      setIsDragOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  };

  /**
   * Handles dropping markdown/text files onto the RayNote window.
   * Validates file extensions (.md, .markdown, .txt) and prompts the user
   * with options to either "View without saving" or "Import to Notes".
   */
  const handleDrop = async (e: React.DragEvent) => {
    setIsDragOver(false);
    // ProseMirror already claimed a drop inside the document. The window
    // fallback only owns drops outside the editor, such as the margins.
    if (e.defaultPrevented) return;
    e.preventDefault();
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const file = files[0];
      const isMd =
        /\.(md|markdown|txt)$/i.test(file.name) ||
        file.type.includes("markdown") ||
        file.type.includes("text");
      const isImage =
        file.type.startsWith("image/") ||
        /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(file.name);

      if (isMd) {
        try {
          const text = await file.text();
          setDroppedFilePrompt({ file, text });
        } catch {
          showToast("Failed to read file", <Trash2 size={14} />);
        }
      } else if (isImage) {
        imageDropRef.current?.(file);
      }
    }
  };

  /**
   * Recovers unsaved snapshot content whose note was removed from SQLite by creating
   * a fresh database row, switching to it, and evicting the orphan snapshot.
   */
  const pendingRecoveriesRef = useRef(new Map<string, Promise<string>>());
  const handleRecoverOrphan = useCallback(
    (content: string, sourceId?: string): Promise<string> => {
      const recoveryKey = sourceId || readActiveNoteSnapshot()?.id || "unknown";
      const pending = pendingRecoveriesRef.current.get(recoveryKey);
      if (pending) return pending;
      const operation = (async () => {
      try {
        // Idempotent recovery check: was a recovery already started for THIS snapshot before a crash?
        const currentSourceId = sourceId || readActiveNoteSnapshot()?.id || safeLocalStorageGetItem("notefast_active_note_id") || "unknown";
        let existingRecoveredId: string | null = null;
        const rawRecovered = safeLocalStorageGetItem("notefast_recovered_note_id");
        if (rawRecovered) {
          try {
            const parsed = JSON.parse(rawRecovered);
            if (parsed && parsed.sourceId === currentSourceId && parsed.recoveredId) {
              existingRecoveredId = parsed.recoveredId;
            }
          } catch {
            existingRecoveredId = null;
          }
        }

        let note: Note | null = null;
        if (existingRecoveredId) {
          // Canonical absence is null. Read failures must retain the recovery marker.
          note = await getNote(existingRecoveredId);
          if (note && note.content !== content && !isRecoveryPlaceholder(note.content)) {
            // The row can contain a later edit or a native-journal recovery.
            // Preserve both versions instead of replaying a stale snapshot over it.
            note = null;
          }
        }
        let recoveryRevision = note?.updated_at;

        let title = "Recovered Note";
        try {
          const doc = JSON.parse(content);
          if (doc.content && Array.isArray(doc.content)) {
            for (const node of doc.content) {
              if (Array.isArray(node.content)) {
                const text = node.content.map((n: any) => n.text || "").join("").trim();
                if (text) {
                  title = text;
                  break;
                }
              }
            }
          }
        } catch {
          title = extractTitleFromMarkdown(content, "Recovered Note");
        }

        if (!note) {
          // 1. Create fresh note row in SQLite
          note = await createNote();
          // Store recovered note ID alongside source snapshot ID ({ sourceId, recoveredId })
          safeLocalStorageSetItem(
            "notefast_recovered_note_id",
            JSON.stringify({ sourceId: currentSourceId, recoveredId: note.id })
          );
        }

        const readLatest = (fallback = content) => readEditorRecoverySnapshot(currentSourceId)?.content
          ?? noteCache.peek(currentSourceId)?.content ?? fallback;
        const recoveryTitle = (value: string): string => {
          try {
            const doc = JSON.parse(value);
            for (const node of doc.content || []) {
              const text = (node.content || []).map((child: { text?: string }) => child.text || "").join("").trim();
              if (text) return text;
            }
            return title;
          } catch { return extractTitleFromMarkdown(value, title); }
        };
        let finalContent = readLatest();
        let finalUpdatedAt: string;
        // Recheck the live editor after every awaited write. The synchronous handoff
        // closes the last race and keeps its document/undo state intact.
        for (;;) {
          const finalTitle = recoveryTitle(finalContent);
          finalUpdatedAt = recoveryRevision
            ? await updateNote(note.id, finalTitle, finalContent, recoveryRevision)
            : await updateNote(note.id, finalTitle, finalContent);
          if (recoveryRevision) recoveryRevision = finalUpdatedAt;
          noteCache.set(note.id, finalContent, finalUpdatedAt, finalTitle, 0, false);
          const latest = readLatest(finalContent);
          if (latest !== finalContent) { finalContent = latest; continue; }
          if (handoffEditorRecovery(currentSourceId, note.id, finalContent, finalTitle)) break;
          finalContent = readLatest(finalContent);
        }

        // The replacement is durable. Stop the old editor from saving/recovering its missing ID again.
        discardEditorNote(currentSourceId);
        noteCache.delete(currentSourceId);
        clearActiveNoteSnapshot(currentSourceId);

        // 3. Update localStorage pointers to point to the newly recovered note
        noteCache.persistActiveToLocalStorage(note.id, finalContent, finalUpdatedAt, false);
        safeLocalStorageRemoveItem("notefast_recovered_note_id");

        // 4. Switch active selection to the new note
        handleSelectNote(note.id);
        try {
          const freshRecents = await getRecentNotes(30);
          setRecentNotes(freshRecents);
          safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(freshRecents));
        } catch {
          // Failure to refresh recents must not reject an already durable recovery (R04)
        }

        showToast("Recovered unsaved note into a new document", <Check size={14} />);
        return note.id;
      } catch (err) {
        console.error("Failed to recover orphan note:", err);
        throw err;
      }
      })();
      pendingRecoveriesRef.current.set(recoveryKey, operation);
      operation.finally(() => pendingRecoveriesRef.current.delete(recoveryKey)).catch(() => {});
      return operation;
    },
    [handleSelectNote, showToast]
  );

  useLayoutEffect(initTheme, []);

  // Load notes and apply always on top on mount
  useEffect(() => {
    loadNotes();
    const savedAlwaysOnTop = safeLocalStorageGetItem("notefast_always_on_top") !== "false";
    setAlwaysOnTop(savedAlwaysOnTop).catch(console.error);
  }, []);

  /**
   * Initial notes loader:
   * 1. Fetches recent note summaries (capped at 30) from the SQLite database via Tauri IPC.
   * 2. Synchronously caches summaries in localStorage for instant cold start on next launch.
   * 3. Selects the previously active note (or falls back to the first available note).
   * 4. If an unsaved snapshot refers to a missing note row, recovers it as a new note.
   */
  const loadNotes = async () => {
    setLibraryUnavailable(false);
    try {
      const recents = await getRecentNotes(30).catch(error => {
        setLibraryUnavailable(true);
        throw error;
      });
      setRecentNotes(recents);
      safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(recents.slice(0, 30)));

      const snapshot = readActiveNoteSnapshot();
      const savedId = snapshot?.id || safeLocalStorageGetItem("notefast_active_note_id");
      const savedContent = snapshot?.content;
      const isUnsaved = snapshot?.unsaved === true;

      if (savedId) {
        const inRecents = recents.find((n) => n.id === savedId);
        if (inRecents) {
          if (!activeNoteId || activeNoteId !== inRecents.id) {
            handleSelectNote(inRecents.id, inRecents);
          } else {
            handleSelectNote(inRecents.id, inRecents, false);
          }
        } else {
          // Check if it exists beyond top 30 in DB
          let inDb: Note | null = null;
          let dbCheckFailed = false;
          try {
            inDb = await getNote(savedId);
          } catch (e: any) {
            const msg = String(e?.message || e || "");
            if (msg.toLowerCase().includes("not found") || msg.toLowerCase().includes("does not exist")) {
              inDb = null;
            } else {
              dbCheckFailed = true;
              console.warn("Failed to check note existence in DB:", e);
            }
          }

          if (dbCheckFailed) {
            // Read failed, NOT absent! Do not treat as missing note or recover orphan (R03).
            handleSelectNote(savedId);
          } else if (inDb) {
            handleSelectNote(inDb.id, {
              id: inDb.id,
              title: inDb.title,
              preview: inDb.preview,
              created_at: inDb.created_at,
              updated_at: inDb.updated_at,
              is_pinned: inDb.is_pinned,
            }, false);
          } else {
            // Note row is cleanly MISSING from DB!
            pruneHistory(new Set([savedId]));
            let recoveredId: string | null = null;
            const rawRecovered = safeLocalStorageGetItem("notefast_recovered_note_id");
            if (rawRecovered) {
              try {
                const parsed = JSON.parse(rawRecovered);
                if (parsed && parsed.sourceId === savedId && parsed.recoveredId) {
                  recoveredId = parsed.recoveredId;
                }
              } catch {
                recoveredId = null;
              }
            }
            if (recoveredId) {
              let recoveredNote: Note | null = null;
              let recoveredCheckFailed = false;
              try {
                recoveredNote = await getNote(recoveredId);
              } catch (e: any) {
                const msg = String(e?.message || e || "");
                if (msg.toLowerCase().includes("not found") || msg.toLowerCase().includes("does not exist")) {
                  recoveredNote = null;
                } else {
                  recoveredCheckFailed = true;
                  console.warn("Failed to lookup recovered note:", e);
                }
              }
              if (recoveredCheckFailed) {
                // Read failed for recovered note - do not assume absent or re-clone
                handleSelectNote(recoveredId);
                return;
              }
              if (recoveredNote && isUnsaved && savedContent) {
                await handleRecoverOrphan(savedContent, savedId);
                return;
              }
              if (recoveredNote) {
                // The recovered note was already created and persisted in SQLite before previous crash
                clearActiveNoteSnapshot(savedId);
                noteCache.persistActiveToLocalStorage(recoveredNote.id, recoveredNote.content, recoveredNote.updated_at, false);
                safeLocalStorageRemoveItem("notefast_recovered_note_id");
                handleSelectNote(recoveredNote.id, {
                  id: recoveredNote.id,
                  title: recoveredNote.title,
                  preview: recoveredNote.preview,
                  created_at: recoveredNote.created_at,
                  updated_at: recoveredNote.updated_at,
                  is_pinned: recoveredNote.is_pinned,
                }, false);
                return;
              }
            }

            if (isUnsaved && savedContent) {
              // Unsaved snapshot whose note is genuinely missing from DB: create new note with content, switch to it, clear snapshot
              await handleRecoverOrphan(savedContent, savedId);
            } else {
              // Clean orphan: clear snapshot and select first recent note if any
              clearActiveNoteSnapshot();
              safeLocalStorageRemoveItem("notefast_recovered_note_id");
              if (recents.length > 0) {
                handleSelectNote(recents[0].id, recents[0]);
              } else {
                setActiveNoteId(null);
              }
            }
          }
        }
      } else if (recents.length > 0) {
        handleSelectNote(recents[0].id, recents[0]);
      }
    } catch (err) {
      console.error("Failed to load notes:", err);
    } finally {
      setIsLoading(false);
      setIsBootReady(true);
    }
  };

  /**
   * Navigates backward in the note navigation history stack.
   */
  const handleGoBack = useCallback(() => {
    const history = navigationHistoryRef.current;
    if (history.index > 0) {
      const index = history.index - 1;
      handleSelectNote(history.ids[index], undefined, false, index);
      showToast("Navigated Back");
    }
  }, [handleSelectNote, showToast]);

  const handleGoForward = useCallback(() => {
    const history = navigationHistoryRef.current;
    if (history.index < history.ids.length - 1) {
      const index = history.index + 1;
      handleSelectNote(history.ids[index], undefined, false, index);
      showToast("Navigated Forward");
    }
  }, [handleSelectNote, showToast]);

  /**
   * Sets note title explicitly, keeping React titleStore and in-memory cache in sync.
   * Updates external titleStore synchronously so TitleBar reflects first line edits instantly with 0ms lag
   * without triggering full App or Editor component re-renders per keystroke.
   * Persistence to SQLite is handled atomically alongside document content in handleUpdateNote.
   */
  const handleSetTitle = useCallback(
    (newTitle: string) => {
      if (!activeNoteId) return;
      try {
        const cached = noteCache.get(activeNoteId);
        const currentSummary = notes.find((n) => n.id === activeNoteId);
        const existingTitle = currentSummary?.title || cached?.title || "";
        if (newTitle === existingTitle) {
          titleStore.setTitle(newTitle);
          return;
        }
        const content = cached?.content || "";
        noteCache.updateContent(activeNoteId, content, newTitle);

        // Instant TitleBar update via external store without re-rendering App/Editor
        titleStore.setTitle(newTitle);

        setNotes((prev) =>
          prev.map((n) => (n.id === activeNoteId ? { ...n, title: newTitle } : n))
        );
      } catch (err) {
        console.error("Failed to set note title:", err);
      }
    },
    [activeNoteId, notes]
  );

  const flushPendingTitle = useCallback(() => {
    // No-op: title is always saved atomically with document AST in flushEditorNow
  }, []);

  const isNavigatingRef = useRef(false);

  /**
   * Cycles to the next note in keyset order across ALL database notes (wrapping around).
   * Coalesces and ignores rapid key-repeats (Option+Down) while an in-flight navigation is pending.
   */
  const handleNextNote = useCallback(async () => {
    if (!activeNoteId || isNavigatingRef.current) return;
    const requestId = activeFetchIdRef.current;
    isNavigatingRef.current = true;
    try {
      await flushEditorNow();
      flushPendingTitle();
      await flushSaveQueue();
      const nextId = await getAdjacentNote(activeNoteId, "next");
      if (nextId && requestId === activeFetchIdRef.current && selectedNoteIdRef.current === activeNoteId) {
        handleSelectNote(nextId);
      }
    } catch (err) {
      console.error("Failed to navigate to next note:", err);
    } finally {
      isNavigatingRef.current = false;
    }
  }, [activeNoteId, flushPendingTitle, handleSelectNote]);

  /**
   * Cycles to the previous note in keyset order across ALL database notes (wrapping around).
   * Coalesces and ignores rapid key-repeats (Option+Up) while an in-flight navigation is pending.
   */
  const handlePreviousNote = useCallback(async () => {
    if (!activeNoteId || isNavigatingRef.current) return;
    const requestId = activeFetchIdRef.current;
    isNavigatingRef.current = true;
    try {
      await flushEditorNow();
      flushPendingTitle();
      await flushSaveQueue();
      const prevId = await getAdjacentNote(activeNoteId, "prev");
      if (prevId && requestId === activeFetchIdRef.current && selectedNoteIdRef.current === activeNoteId) {
        handleSelectNote(prevId);
      }
    } catch (err) {
      console.error("Failed to navigate to previous note:", err);
    } finally {
      isNavigatingRef.current = false;
    }
  }, [activeNoteId, flushPendingTitle, handleSelectNote]);

  /**
   * Creates a brand new note:
   * 1. Inserts an empty note document into SQLite via `createNote()`.
   * 2. Sets the initial content in memory cache.
   * 3. Prepends the summary to the note list and selects it immediately.
   */
  const creatingNote = useRef(false);
  const handleNewNote = useCallback(async () => {
    if (exitingRef.current || creatingNote.current) return;
    creatingNote.current = true;
    try {
      const note = await createNote();
      noteCache.set(note.id, note.content, note.updated_at, note.title, 0);
      const summary: NoteSummary = {
        id: note.id,
        title: note.title,
        preview: note.preview,
        created_at: note.created_at,
        updated_at: note.updated_at,
        is_pinned: note.is_pinned,
      };
      // A successful insert is usable even if refreshing the recent list fails.
      try {
        const freshRecents = await getRecentNotes(30);
        setRecentNotes(freshRecents);
        safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(freshRecents));
      } catch (error) {
        console.warn("Could not refresh recent notes:", error);
        setRecentNotes(previous => [summary, ...previous.filter(item => item.id !== note.id)].slice(0, 30));
      }
      handleSelectNote(note.id, summary);
      showToast("New note created", <Plus size={14} />);
    } catch (err) {
      console.error("Failed to create note:", err);
      showToast("Could not create a note. Please try again.", <AlertTriangle size={14} />);
    } finally {
      creatingNote.current = false;
    }
  }, [handleSelectNote, showToast]);

  /**
   * Duplicates the active note, preserving all rich-text content while appending '(Copy)' to the title.
   */
  const handleDuplicateNote = useCallback(async () => {
    if (!activeNoteId) return;
    const requestId = activeFetchIdRef.current;
    try {
      await flushEditorNow();
      await flushSaveQueue();
      const source = noteCache.peek(activeNoteId) ?? await getNote(activeNoteId);
      if (!source) throw new Error("Source note unavailable");
      let content = source.content;
      const sourceTitle = source.title || notes.find(n => n.id === activeNoteId)?.title || "Untitled";
      const title = `${sourceTitle} (Copy)`;
      try {
        const doc = JSON.parse(content);
        const heading = doc.content?.[0];
        if (heading?.type === "heading" && heading.attrs?.level === 1) {
          // Preserve marks, links and inline nodes in the original title.
          if (heading.content?.length) heading.content.push({ type: "text", text: " (Copy)" });
          else heading.content = [{ type: "text", text: title }];
          content = JSON.stringify(doc);
        }
      } catch {
        content = content.replace(/^#[ \t]+[^\r\n]+/, heading => heading + " (Copy)");
      }
      const { content: body, ...summary } = await createNoteWithContent(title, content);
      noteCache.set(summary.id, body, summary.updated_at, title, 0);
      try {
        const recents = await getRecentNotes(30);
        setRecentNotes(recents);
        safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(recents));
      } catch {
        setRecentNotes(previous => [summary, ...previous.filter(n => n.id !== summary.id)].slice(0, 30));
      }
      if (activeFetchIdRef.current === requestId) handleSelectNote(summary.id, summary);
      showToast("Note duplicated", <Copy size={14} />);
    } catch (err) {
      console.error("Failed to duplicate note:", err);
      showToast("Could not duplicate this note.", <AlertTriangle size={14} />);
    }
  }, [activeNoteId, notes, handleSelectNote, showToast]);

  const nativeActionsRef = useRef({ handleNewNote, handleSelectNote, showToast, isBootReady });
  nativeActionsRef.current = { handleNewNote, handleSelectNote, showToast, isBootReady };
  useEffect(() => {
    let disposed = false;
    const stops: (() => void)[] = [];
    const subscribe = <T,>(event: string, action: (event: TauriEvent<T>) => void | Promise<unknown>) => {
      listen<T>(event, action).then(stop => { if (disposed) stop(); else stops.push(stop); }).catch(console.error);
    };
    subscribe("new-note", () => nativeActionsRef.current.handleNewNote());
    subscribe("note-fullscreen-exited-by-resize", () => setIsFullscreen(false));
    const openPending = async () => {
      if (disposed || exitingRef.current || !nativeActionsRef.current.isBootReady) return;
      const id = await invoke<string | null>("take_pending_note_link");
      if (!disposed && id) nativeActionsRef.current.handleSelectNote(id);
    };
    subscribe("open-note", openPending);
    subscribe<boolean>("app-exit-canceled", (event) => {
      exitingRef.current = false;
      setIsExiting(false);
      releaseExitLock.current?.();
      releaseExitLock.current = null;
      const message = event?.payload === true
        ? "Update canceled. See Settings → About."
        : "Unable to quit: changes could not be saved. Please retry or copy your text.";
      nativeActionsRef.current.showToast(message, <AlertTriangle size={14} />);
    });
    return () => { disposed = true; stops.forEach(stop => stop()); };
  }, []);
  useEffect(() => {
    if (!isBootReady) return;
    let disposed = false;
    invoke<string | null>("take_pending_note_link").then(id => {
      if (!disposed && id) nativeActionsRef.current.handleSelectNote(id);
    }).catch(console.error).finally(() => {
      if (!disposed) setStartupRouteResolved(true);
    });
    return () => { disposed = true; };
  }, [isBootReady]);

  useEffect(() => {
    const command = commandsConfig.find(c => c.id === "toggle");
    try {
      invoke("set_toggle_shortcut", { shortcut: command?.enabled === false ? null : nativeShortcut(command?.hotkey || "⌘⇧Space") }).catch(console.error);
    } catch (error) { console.error("Invalid global shortcut", error); }
    invoke("set_clipboard_menu_shortcuts", { shortcuts: getClipboardMenuShortcuts(commandsConfig) }).catch(console.error);
  }, [commandsConfig]);

  const handleOpenCommandPalette = useCallback(
    (view: PaletteView = "actions") => {
      // 1. Open palette immediately (0ms) with existing cached recents
      setPaletteInitialView(view);
      setActivePanel("palette");

      // 2. Concurrently flush in-flight editor/title saves and replace with fresh recents once drained
      const pendingFlush = flushEditorNow();
      flushPendingTitle();
      pendingFlush.then(() => flushSaveQueue()).then(async () => {
        try {
          const freshRecents = await getRecentNotes(30);
          refreshPickerNotes(freshRecents);
        } catch (e) {
          console.error("Failed to refresh recents on command palette open:", e);
        }
      }).catch(console.error);
    },
    [flushPendingTitle, refreshPickerNotes]
  );

  const handleOpenSmartSearch = useCallback(() => {
    // 1. Open SmartSearch immediately (0ms) with existing cached recents
    setActivePanel("notes");

    // The panel owns the post-flush read and shares its summaries with App.
    flushPendingTitle();
  }, [flushPendingTitle]);

  const pendingCachedNotesJsonRef = useRef<string | null>(null);
  const cachedNotesWriterRef = useRef(
    createCoalescedWriter(() => {
      if (pendingCachedNotesJsonRef.current !== null) {
        safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, pendingCachedNotesJsonRef.current);
      }
    }, 16)
  );

  useEffect(() => {
    const unlistenPromise = registerExitFlushHandler(() => {
      // Commit the title and coalesced localStorage notes cache before acknowledging quit.
      flushPendingTitle();
      cachedNotesWriterRef.current.flush();
    }, () => {
      if (creatingNote.current || clearingNotesRef.current || deletingNoteRef.current ||
          (selectedNoteIdRef.current && getEditorNoteId() !== selectedNoteIdRef.current)) {
        throw new Error("A note is still loading or being moved");
      }
      exitingRef.current = true;
      setIsExiting(true);
      const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
      if (editor && !editor.isDestroyed) {
        const wasEditable = editor.isEditable;
        const lock = new PluginKey("app-exit");
        editor.registerPlugin(new Plugin({
          key: lock,
          filterTransaction: transaction => !transaction.docChanged,
        }));
        releaseExitLock.current = () => {
          if (editor.isDestroyed) return;
          editor.unregisterPlugin(lock);
          editor.setEditable(wasEditable, false);
        };
        editor.setEditable(false, false);
      }
    });
    return () => {
      unlistenPromise?.then((unlisten) => unlisten());
    };
  }, [flushPendingTitle]);

  useEffect(() => {
    // Immediate lifecycle flush: blur, visibility hidden, or panel-will-hide commits
    // editor debounce and title timer immediately without any 16ms delay.
    const handleImmediateFlush = () => {
      flushEditorNow().catch(console.error);
      flushPendingTitle();
      cachedNotesWriterRef.current.flush();
    };
    const handleVisibility = () => {
      if (document.hidden) {
        handleImmediateFlush();
      }
    };
    window.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("blur", handleImmediateFlush);

    const unlistenHidePromise = registerPanelHideHandler(handleImmediateFlush);

    return () => {
      window.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("blur", handleImmediateFlush);
      unlistenHidePromise?.then((unlisten) => unlisten());
    };
  }, [flushPendingTitle]);

  /**
   * Updates note content and metadata:
   * - Receives explicit target `id` captured when save started, NEVER reading mutable active note state.
   * - Extracts title from the first document node (or uses `titleHint` if provided).
   * - Updates synchronous memory cache and localStorage immediately for zero UI lag.
   * - Persists changes asynchronously into SQLite via `updateNote()`.
   * - Computes plain-text preview snippet and updates the note list summary for `id`.
   */
  const handleUpdateNote = useCallback(
    async (id: string, content: string, titleHint?: string, previewHint?: string, journal?: boolean) => {
      if (!id) return;
      try {
        const currentSummary = notes.find((n) => n.id === id);
        const cachedNote = noteCache.get(id);
        const existingTitle = (cachedNote?.title && cachedNote.title !== "Untitled")
          ? cachedNote.title
          : (currentSummary?.title || cachedNote?.title || "");
        const title = (titleHint !== undefined && titleHint.trim().length > 0)
          ? titleHint.trim()
          : (existingTitle || "Untitled");

        if (cachedNote?.content !== content || cachedNote.title !== title || !cachedNote.unsaved) {
          noteCache.updateContent(id, content, title);
        }

        // A legacy snapshot can lack the revision it was edited against.
        // A newer summary cannot authorize overwriting the corresponding row.
        if (cachedNote && !cachedNote.baseUpdatedAt) {
          const persisted = await getNote(id);
          if (!persisted) throw new Error("NOTE_NOT_FOUND");
          if (persisted.content !== content) throw new Error("NOTE_REVISION_CONFLICT");
          return persisted.updated_at;
        }
        const revision = cachedNote?.baseUpdatedAt || currentSummary?.updated_at;
        const newUpdatedAt = journal
          ? await updateNote(id, title, content, revision, true)
          : await updateNote(id, title, content, revision);

        const preview = previewHint ?? getPreviewText(content);

        setNotes((prev) => {
          const updated = prev.map((n) =>
            n.id === id
              ? {
                ...n,
                title,
                preview,
                updated_at: newUpdatedAt,
              }
              : n
          );
          pendingCachedNotesJsonRef.current = JSON.stringify(updated);
          cachedNotesWriterRef.current.schedule();
          return updated;
        });

        setActiveNoteSummary((prev) =>
          prev && prev.id === id
            ? {
              ...prev,
              title,
              preview,
              updated_at: newUpdatedAt,
            }
            : prev
        );

        return newUpdatedAt;
      } catch (err: any) {
        console.error("Failed to update note:", err);
        const errMsg = String(err?.message || err || "");
        if (
          errMsg.includes("NOTE_REVISION_CONFLICT") ||
          errMsg.includes("NOTE_NOT_FOUND") ||
          errMsg.includes("Query returned no rows") ||
          errMsg.includes("QueryReturnedNoRows")
        ) {
          console.warn(`[save] Note ${id} changed or was removed. Recovering local edits.`);
          showToast(
            errMsg.includes("NOTE_REVISION_CONFLICT")
              ? "A newer version exists. Saving your edits in a separate note…"
              : "Note no longer exists in database. Recovering changes...",
            <AlertTriangle size={14} className="text-amber-400" />
          );
          try {
            await handleRecoverOrphan(content, id);
            return;
          } catch (orphanErr) {
            console.error("Orphan recovery failed inside handleUpdateNote:", orphanErr);
            saveStatusStore.setBlocked(true, id, "Failed to recover missing note");
            throw orphanErr;
          }
        }
        throw err;
      }
    },
    [notes, handleRecoverOrphan, showToast]
  );

  /**
   * Moves a note to Trash by ID:
   * 1. Moves the row out of the active SQLite library.
   * 2. Evicts note content from in-memory cache.
   * 3. Clears localStorage snapshot if it matches deleted ID.
   * 4. Selects the next available note if the deleted note was currently active.
   */
  const handleDeleteNote = useCallback(
    async (id: string) => {
      if (exitingRef.current || deletingNoteRef.current || clearingNotesRef.current) return;
      deletingNoteRef.current = id;
      setIsClearingNotes(true);
      try {
        await flushEditorNow();
        flushPendingTitle();
        await flushSaveQueue();
        await deleteNote(id);
        pruneHistory(new Set([id]));
        discardEditorNote(id);
        if (activeNoteId === id) activeFetchIdRef.current++;
        noteCache.delete(id);
        clearCachedRecentSearchResults();
        clearActiveNoteSnapshot(id);
        // Refetch recents after every delete
        const freshRecents = await getRecentNotes(30).catch(error => {
          console.error("Failed to refresh after deletion", error);
          return recentNotes.filter(note => note.id !== id);
        });
        setRecentNotes(freshRecents);
        safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(freshRecents));

        if (activeNoteId === id) {
          if (freshRecents.length > 0) {
            handleSelectNote(freshRecents[0].id, freshRecents[0]);
          } else {
            selectedNoteIdRef.current = null;
            setActiveNoteId(null);
            setActiveNoteSummary(null);
            titleStore.reset();
            clearActiveNoteSnapshot(id);
          }
        }
        showToast("Note moved to Trash", <Trash2 size={14} />);
      } catch (err) {
        console.error("Failed to move note to Trash:", err);
        showToast("Could not move note to Trash", <AlertTriangle size={14} />);
      } finally {
        deletingNoteRef.current = null;
        setIsClearingNotes(false);
      }
    },
    [activeNoteId, handleSelectNote, showToast, flushPendingTitle, recentNotes]
  );

  const requestMoveToTrash = useCallback((id: string) => {
    if (exitingRef.current || deletingNoteRef.current || clearingNotesRef.current) return;
    const note = activeNote?.id === id ? activeNote : notes.find((item) => item.id === id);
    setMoveToTrash({ id, title: note?.title || "Untitled Note" });
  }, [activeNote, notes]);

  const handleClearAllNotes = useCallback((): Promise<void> => {
    if (exitingRef.current) return Promise.reject(new Error("RayNote is preparing to close."));
    if (clearingNotesRef.current) return clearingNotesRef.current;
    if (deletingNoteRef.current) return Promise.reject(new Error("A note is being deleted. Please try again."));
    setIsClearingNotes(true);
    const operation = (async () => {
      await flushEditorNow();
      flushPendingTitle();
      await flushSaveQueue();
      const { moved, failed: failureCount } = await moveLibraryToTrash();
      const deleted = new Set(moved);
      for (const id of deleted) {
        discardEditorNote(id);
        noteCache.delete(id);
      }
      pruneHistory(deleted);
      activeFetchIdRef.current++;
      const remaining = (await getRecentNotes(30).catch(error => {
        console.error("Failed to refresh after bulk move", error);
        return notes;
      })).filter(n => !deleted.has(n.id));
      setNotes(remaining);
      clearCachedRecentSearchResults();
      cachedNotesWriterRef.current.cancel();
      pendingCachedNotesJsonRef.current = null;
      safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(remaining));
      if (!activeNoteId || deleted.has(activeNoteId)) {
        if (remaining.length) handleSelectNote(remaining[0].id, remaining[0]);
        else {
          selectedNoteIdRef.current = null;
          setActiveNoteId(null);
          setActiveNoteSummary(null);
          titleStore.reset();
        }
      }
      if (!failureCount && !remaining.length) {
        noteCache.clear();
        clearActiveNoteSnapshot();
        navigationHistoryRef.current = { ids: [], index: -1 };
      }
      if (failureCount) throw new Error(`Could not move ${failureCount} note(s) to Trash. Remaining notes were kept.`);
    })();
    clearingNotesRef.current = operation.finally(() => {
      clearingNotesRef.current = null;
      setIsClearingNotes(false);
    });
    return clearingNotesRef.current;
  }, [activeNoteId, flushPendingTitle, handleSelectNote, pruneHistory, notes]);

  // Keep one IPC subscription while the handler sees the latest committed notes.
  const clearFromSettings = useEffectEvent(handleClearAllNotes);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    registerClearAllNotesHandler(clearFromSettings).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(console.error);
    return () => { disposed = true; stop?.(); };
  }, []);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    registerEditorFlushHandler(async () => {
      await flushEditorNow();
      await flushSaveQueue();
    }).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; }).catch(console.error);
    return () => { disposed = true; stop?.(); };
  }, []);

  const handleConflictSaveAsNew = useCallback(async () => {
    if (!switchConflict) return;
    await handleRecoverOrphan(switchConflict.content, switchConflict.failedNoteId);
    setSwitchConflict(null);
    saveStatusStore.reset();
    if (switchConflict.targetNoteId && switchConflict.targetNoteId !== switchConflict.failedNoteId) {
      handleSelectNote(switchConflict.targetNoteId);
    }
  }, [switchConflict, handleRecoverOrphan, handleSelectNote]);

  const handleConflictCopy = useCallback(async () => {
    if (!switchConflict) return false;
    const textToCopy = switchConflict.text || switchConflict.content;
    const ok = await copyToClipboard(textToCopy);
    if (ok) {
      showToast("Note content copied to clipboard", <Check size={14} />);
    } else {
      showToast("Failed to copy to clipboard", <AlertTriangle size={14} className="text-amber-400" />);
    }
    return ok;
  }, [switchConflict, showToast]);

  const conflictDiscardInFlightRef = useRef(false);
  const activeConflictRef = useRef(switchConflict);
  activeConflictRef.current = switchConflict;
  const handleConflictDiscard = useCallback(async () => {
    if (!switchConflict || conflictDiscardInFlightRef.current) return;
    conflictDiscardInFlightRef.current = true;
    const { failedNoteId, targetNoteId } = switchConflict;
    const destinationId = targetNoteId || failedNoteId;
    const requestId = activeFetchIdRef.current;
    try {
      // Leave the user's draft untouched until we can load the destination.
      await flushSaveQueue();
      const destination = await getNote(destinationId);
      if (activeConflictRef.current !== switchConflict || requestId !== activeFetchIdRef.current ||
          getEditorNoteId() !== failedNoteId) return;
      if (!destination) throw new Error("The saved note is no longer available");
      if (readEditorRecoverySnapshot(failedNoteId)?.content !== switchConflict.content) {
        showToast("The note changed. Your edits are still available.");
        setSwitchConflict(null);
        return;
      }

      // Invalidate the outgoing editor before unmount. Neither recovery path
      // may replay the discarded draft when this note is opened again.
      discardEditorNote(failedNoteId);
      noteCache.delete(failedNoteId);
      clearActiveNoteSnapshot(failedNoteId);
      if (!noteCache.peek(destinationId)?.unsaved) {
        noteCache.set(destinationId, destination.content, destination.updated_at, destination.title);
      }
      // Selecting the current note again also refreshes its title and snapshot.
      handleSelectNote(destinationId, destination, selectedNoteIdRef.current !== destinationId);
      setEditorReloadKey(key => key + 1);
      setSwitchConflict(null);
    } catch (error) {
      console.error("Could not restore saved note", error);
      showToast("Could not restore saved note. Your edits are still available.");
    } finally {
      conflictDiscardInFlightRef.current = false;
    }
  }, [switchConflict, handleSelectNote, showToast]);

  const handleOpenSaveConflict = useCallback(() => {
    if (activeNoteId) {
      const cached = noteCache.get(activeNoteId);
      const content = readEditorRecoverySnapshot(activeNoteId)?.content || cached?.content || "";
      setSwitchConflict({
        failedNoteId: activeNoteId,
        targetNoteId: null,
        content,
        text: noteContentToPlainText(content),
      });
    }
  }, [activeNoteId]);

  const closeTrash = useCallback(() => setActivePanel((panel) => panel === "trash" ? null : panel), []);
  const refreshAfterRestore = useCallback(async () => {
    clearCachedRecentSearchResults();
    setRecentNotes(await getRecentNotes(30));
  }, []);

  /**
   * Toggles the pin status of a note.
   * Updates active summary and refetches recents to ensure strictly DB-canonical order.
   */
  const handleTogglePin = useCallback(
    async (id: string) => {
      try {
        const isPinned = await togglePin(id);
        void performHaptic("levelChange");
        setActiveNoteSummary((prev) => (prev && prev.id === id ? { ...prev, is_pinned: isPinned } : prev));
        const freshRecents = await getRecentNotes(30);
        setRecentNotes(freshRecents);
        safeLocalStorageSetItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify(freshRecents));
        showToast(
          isPinned ? "Note pinned to top" : "Note unpinned",
          <Pin size={14} />
        );
      } catch (err) {
        console.error("Failed to toggle pin:", err);
      }
    },
    [showToast]
  );

  /**
   * Converts the active note's TipTap JSON/HTML to clean Markdown and writes to the system clipboard.
   */
  const handleCopyNoteAsMarkdown = useCallback(async () => {
    if (!activeNoteId) return;
    try {
    await flushEditorNow();
    await flushSaveQueue();
    let content = noteCache.get(activeNoteId)?.content;
    if (!content) {
      const full = await getNote(activeNoteId);
      content = full?.content || "";
    }
    const md = noteContentToMarkdown(content, noteCache.peek(activeNoteId)?.title || activeNote?.title);
    const ok = await copyToClipboard(md);
    if (ok) {
      showToast("Copied note as Markdown", <Check size={14} />);
    } else {
      showToast("Failed to copy to clipboard", <AlertTriangle size={14} className="text-amber-400" />);
    }
    } catch (error) {
      console.error("Unable to read the latest note content", error);
      showToast("Changes could not be saved. Please retry before copying or exporting.", <AlertTriangle size={14} />);
    }
  }, [activeNoteId, activeNote, showToast]);

  /**
   * Strips all formatting and copies the active note as plain text.
   */
  const handleCopyNoteAsText = useCallback(async () => {
    if (!activeNoteId) return;
    try {
    await flushEditorNow();
    await flushSaveQueue();
    let content = noteCache.get(activeNoteId)?.content;
    if (!content) {
      const full = await getNote(activeNoteId);
      content = full?.content || "";
    }
    const text = noteContentToPlainText(content, noteCache.peek(activeNoteId)?.title || activeNote?.title);
    const ok = await copyToClipboard(text);
    if (ok) {
      showToast("Copied note as Plain Text", <Check size={14} />);
    } else {
      showToast("Failed to copy to clipboard", <AlertTriangle size={14} className="text-amber-400" />);
    }
    } catch (error) {
      console.error("Unable to read the latest note content", error);
      showToast("Changes could not be saved. Please retry before copying or exporting.", <AlertTriangle size={14} />);
    }
  }, [activeNoteId, activeNote, showToast]);

  /**
   * Copies the custom URI scheme (`notefast://note/<id>`) to the clipboard for linking notes.
   */
  const handleCopyDeeplink = useCallback(async () => {
    if (!activeNoteId) return;
    const deeplink = `notefast://note/${activeNoteId}`;
    const ok = await copyToClipboard(deeplink);
    if (ok) {
      showToast("Deeplink copied to clipboard", <Link2 size={14} />);
    } else {
      showToast("Failed to copy to clipboard", <AlertTriangle size={14} className="text-amber-400" />);
    }
  }, [activeNoteId, showToast]);

  const handleExportNote = useCallback(async () => {
    if (!activeNoteId) return;
    let readyToWrite = false;
    try {
      await flushEditorNow();
      await flushSaveQueue();
      const cached = noteCache.get(activeNoteId);
      const note = cached?.content ? cached : await getNote(activeNoteId);
      if (!note) throw new Error("Note unavailable for export");
      const fallback = note.title || activeNote?.title;
      const title = getNoteTitle(fallback || "", note.preview || note.content);
      const filename = `${title.replace(/[/\\?%*:|"<>]/g, "-") || "Note"}.md`;
      const md = noteContentToMarkdown(note.content, fallback);
      readyToWrite = true;
      const written = await downloadFile(filename, md);
      showToast(`Exported "${written}"`, <FileDown size={14} />);
    } catch (error) {
      console.error("Unable to export Markdown", error);
      showToast(readyToWrite
        ? "Could not write to Downloads. Check permissions and free space, then retry."
        : "Could not read the latest note. Please save and retry.",
        <AlertTriangle size={14} />);
    }
  }, [activeNoteId, activeNote, showToast]);

  /**
   * Flush the editor before the native exporter reads notes and writes attachments.
   */
  const handleExportAllNotes = useCallback(async () => {
    if (notes.length === 0) {
      showToast("No notes to export");
      return;
    }
    try {
      await flushEditorNow();
      await flushSaveQueue();
    } catch (err) {
      console.error("Save before export failed:", err);
      showToast("Changes could not be saved. Export aborted to protect unwritten edits.", <AlertTriangle size={14} />);
      return;
    }
    try {
      const resultMsg = await exportAllNotesFromDb();
      showToast(resultMsg || `Exported ${notes.length} note${notes.length > 1 ? "s" : ""}`, <FileDown size={14} />);
    } catch (err) {
      console.error("Export all failed:", err);
      const message = err instanceof Error ? err.message : String(err);
      showToast(message.startsWith("Could not export note ") ? message : "Export failed. Check free space and folder permissions.", <AlertTriangle size={14} />);
    }
  }, [notes.length, showToast]);

  /**
   * Increases editor typography scale by 10% (max 200%) and broadcasts change across windows.
   */
  const handleZoomIn = useCallback(() => {
    const next = Math.min(Math.round((zoomLevel + 0.1) * 10) / 10, 2.0);
    setZoomLevel(next);
    showToast(`Zoom: ${Math.round(next * 100)}%`, <ZoomIn size={14} />);
  }, [zoomLevel, setZoomLevel, showToast]);

  /**
   * Decreases editor typography scale by 10% (min 60%) and broadcasts change across windows.
   */
  const handleZoomOut = useCallback(() => {
    const next = Math.max(Math.round((zoomLevel - 0.1) * 10) / 10, 0.6);
    setZoomLevel(next);
    showToast(`Zoom: ${Math.round(next * 100)}%`, <ZoomOut size={14} />);
  }, [zoomLevel, setZoomLevel, showToast]);

  /**
   * Resets typography zoom to the 120% default setting.
   */
  const handleResetZoom = useCallback(() => {
    setZoomLevel(DEFAULT_ZOOM);
    showToast("Zoom: 120% (Default)", <RotateCcw size={14} />);
  }, [setZoomLevel, showToast]);

  const promptClearAllNotes = useCallback(async () => {
    if (!window.confirm("Move all notes to Trash? You can restore them from Trash.")) return;
    try {
      await handleClearAllNotes();
      showToast("All notes moved to Trash", <Trash2 size={14} />);
    } catch (error) {
      console.error("Failed to clear notes:", error);
      showToast("Could not move all notes to Trash", <AlertTriangle size={14} />);
    }
  }, [handleClearAllNotes, showToast]);

  /**
   * Master Global Keyboard Shortcuts Router:
   * Listens on window 'keydown' to handle hotkeys (Cmd+W hide, Cmd+N new note,
   * Cmd+K command palette, Cmd+F find, Cmd+D duplicate, Cmd+P pin, zoom shortcuts, etc.),
   * respecting customizable user-configured hotkey overrides.
   */
  useEffect(() => {
    const handlers: Record<string, () => void> = {
      "export-all": handleExportAllNotes,
      "copy-txt": handleCopyNoteAsText,
      "upload-md-file": handleTriggerImportFile,
      "view-md-file-no-upload": handleTriggerViewFile,
      "sub-appearance-picker": () => handleOpenCommandPalette("sub_appearance"),
      "sub-theme-picker": () => handleOpenCommandPalette("sub_accents"),
      "sub-font-picker": () => handleOpenCommandPalette("sub_fonts"),
      "sub-zoom-picker": () => handleOpenCommandPalette("sub_zoom"),
      "open-finder-storage": () => { invoke("open_app_data_folder").catch(console.error); },
      "danger-clear-notes": promptClearAllNotes,
      "toggle-esc-loses-focus": () => showToast(togglePreference("toggle-esc-loses-focus")),
      "toggle-menu-bar": () => showToast(togglePreference("toggle-menu-bar")),
      "toggle-smooth-caret": () => showToast(togglePreference("toggle-smooth-caret")),
    };
    const optionalShortcuts = commandsConfig.filter(command => command.enabled && command.hotkey &&
      Object.prototype.hasOwnProperty.call(handlers, command.id));

    const handleKeyDown = (e: KeyboardEvent) => {
      if (exitingRef.current || clearingNotesRef.current || deletingNoteRef.current) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (moveToTrash || e.isComposing || e.keyCode === 229) return;
      const isCmd = e.metaKey || e.ctrlKey;
      // The recorder owns every key, including shortcuts that close or delete notes.
      if (visiblePanel === "shortcuts" && document.querySelector(".shortcut-recorder")) return;
      // Reserve type-to-search and row navigation even for remapped commands.
      if (visiblePanel === "shortcuts" && !isCmd && !e.altKey &&
          (e.isComposing || e.key === "ArrowDown" || e.key === "ArrowUp" || Array.from(e.key).length === 1)) return;

      const getCmd = (id: string, defaultHotkey: string) => {
        const found = commandsConfig?.find((c: any) => c.id === id);
        return {
          enabled: found ? found.enabled !== false : true,
          hotkey: found?.hotkey ?? defaultHotkey,
        };
      };

      const isTriggered = (id: string, defaultHotkey: string) => {
        const cmd = getCmd(id, defaultHotkey);
        if (!cmd.enabled) return false;
        return matchesEvent(e, cmd.hotkey);
      };

      // Quick View owns keyboard input while the underlying note is covered.
      if ((previewFile || pendingImport || showWhatsNew.open) &&
          !isTriggered("hide", "⌘W") &&
          !isTriggered("quit", "⌘Q") &&
          !isTriggered("settings", "⌘,")) return;

      if (isTriggered("open-trash", OPEN_TRASH_HOTKEY)) {
        e.preventDefault();
        e.stopPropagation();
        if (!hasBlockingDialog && !e.repeat) {
          setActivePanel((panel) => panel === "trash" ? null : "trash");
        }
        return;
      }

      if (visiblePanel === "trash") return;

      // Hide RayNote window
      if (isTriggered("hide", "⌘W")) {
        e.preventDefault();
        e.stopPropagation();
        hideWindow().catch(console.error);
        return;
      }

      // Toggle Fullscreen (Green Button shortcut)
      // Supports user-configured hotkey (default: ⌃F / Control+F), or ✦F (Hyper+F), or native ⌃⌘F
      if (
        isTriggered("toggle_fullscreen", "⌃F") ||
        (isHyperActive(e) && (e.key.toLowerCase() === "f" || e.code === "KeyF")) ||
        (e.ctrlKey && e.metaKey && (e.key.toLowerCase() === "f" || e.code === "KeyF"))
      ) {
        const cmd = getCmd("toggle_fullscreen", "⌃F");
        if (cmd.enabled) {
          e.preventDefault();
          e.stopPropagation();
          toggleFullscreen();
          return;
        }
      }

      // Quit the whole app completely
      if (isTriggered("quit", "⌘Q")) {
        e.preventDefault();
        e.stopPropagation();
        quitApp().catch(console.error);
        return;
      }

      // Command Palette (Cmd+K)
      if (isTriggered("search", "⌘K")) {
        e.preventDefault();
        if (hasBlockingDialog) {
          e.stopPropagation();
          return;
        }
        e.stopPropagation();
        if (visiblePanel === "palette" && paletteInitialView === "actions") {
          closePalette();
        } else {
          handleOpenCommandPalette("actions");
        }
        return;
      }

      // Dedicated Smart Document Search & Quick Switcher (Cmd+P)
      if (isTriggered("browse", "⌘P")) {
        e.preventDefault();
        if (hasBlockingDialog) {
          e.stopPropagation();
          return;
        }
        e.stopPropagation();
        if (visiblePanel === "notes") {
          closeSmartSearch();
        } else {
          handleOpenSmartSearch();
        }
        return;
      }

      // Only scan optional commands the user has actually assigned.
      const custom = optionalShortcuts.find(command => matchesEvent(e, command.hotkey));
      if (custom) {
        e.preventDefault();
        e.stopPropagation();
        if (!hasBlockingDialog && !e.repeat) handlers[custom.id]();
        return;
      }

      // New Note
      if (isTriggered("create", "⌘N")) {
        e.preventDefault();
        handleNewNote();
        return;
      }

      // Duplicate Note
      const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
      const hasBlockSelection = Boolean(
        editor?.state && blockSelectionPluginKey.getState(editor.state)?.selectedPositions?.length
      );
      if (isTriggered("duplicate", "⌘D") && !hasBlockSelection) {
        e.preventDefault();
        handleDuplicateNote();
        return;
      }

      // Find in Note
      if (isTriggered("find", "⌘F")) {
        e.preventDefault();
        if (hasBlockingDialog) {
          e.stopPropagation();
          return;
        }
        setActivePanel("find");
        return;
      }

      // Pin / Unpin Note
      if (isTriggered("pin", "⇧⌘P")) {
        e.preventDefault();
        if (activeNoteId) {
          handleTogglePin(activeNoteId);
        }
        return;
      }

      // Copy Note as Markdown
      if (isTriggered("copy_markdown", "⇧⌘C")) {
        e.preventDefault();
        handleCopyNoteAsMarkdown();
        return;
      }

      // Copy Deeplink
      if (isTriggered("copy_deeplink", "⇧⌘D")) {
        e.preventDefault();
        handleCopyDeeplink();
        return;
      }

      // Export Note
      if (isTriggered("export_note", "⇧⌘E")) {
        e.preventDefault();
        handleExportNote();
        return;
      }

      // Delete current note
      if (isTriggered("delete", "⇧⌘⌫")) {
        e.preventDefault();
        if (activeNoteId) {
          requestMoveToTrash(activeNoteId);
        }
        return;
      }

      // ⌘⌫ (Cmd+Backspace): Delete note only if not currently typing in text/inputs
      if (isCmd && !e.shiftKey && e.key === "Backspace") {
        const cmd = getCmd("delete", "⇧⌘⌫");
        if (cmd.enabled) {
          const active = document.activeElement;
          const isEditingText =
            active?.tagName === "INPUT" ||
            active?.tagName === "TEXTAREA" ||
            Boolean(active?.closest(".tiptap"));

          if (!isEditingText && activeNoteId) {
            e.preventDefault();
            requestMoveToTrash(activeNoteId);
            return;
          }
        }
      }

      // Next note
      if (isTriggered("next_note", "⌥↓")) {
        e.preventDefault();
        handleNextNote();
        return;
      }

      // Previous note
      if (isTriggered("prev_note", "⌥↑")) {
        e.preventDefault();
        handlePreviousNote();
        return;
      }

      // Go back in history
      if (isTriggered("history_back", "⌘[")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && !hasBlockingDialog) handleGoBack();
        return;
      }

      // Go forward in history
      if (isTriggered("history_forward", "⌘]")) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat && !hasBlockingDialog) handleGoForward();
        return;
      }

      // Zoom In
      if (isTriggered("zoom_in", "⌘=")) {
        e.preventDefault();
        handleZoomIn();
        return;
      }

      // Zoom Out
      if (isTriggered("zoom_out", "⌘-")) {
        e.preventDefault();
        handleZoomOut();
        return;
      }

      // Reset Zoom
      if (isTriggered("reset_zoom", "⌘0")) {
        e.preventDefault();
        handleResetZoom();
        return;
      }

      // Toggle Shortcuts Cheatsheet
      if (isTriggered("shortcuts_help", "⌘/")) {
        e.preventDefault();
        if (isFullscreen && !window.dispatchEvent(new Event("raynote-open-block-menu", { cancelable: true }))) return;
        if (hasBlockingDialog) {
          e.stopPropagation();
          return;
        }
        setActivePanel((panel) => panel === "shortcuts" ? null : "shortcuts");
        return;
      }

      // Open Settings
      if (isTriggered("settings", "⌘,")) {
        e.preventDefault();
        openSettingsWindow().catch(console.error);
        return;
      }

      // Escape: Close overlays in order of hierarchy, or unfocus editor if escLosesFocus enabled
      if (e.key === "Escape") {
        // The active pointer gesture owns Escape, even when this capture
        // handler was registered before its cancellation listener.
        if (isBlockGestureActive()) return;
        // These close themselves. This capture handler runs first and would
        // otherwise hide the window or take focus away from them.
        if (document.querySelector(".raynote-link-popover, .crop-overlay, .editor-context-menu, .code-lang-search-box")) return;
        if (droppedFilePrompt) {
          setDroppedFilePrompt(null);
          return;
        }
        if (visiblePanel === "shortcuts" || visiblePanel === "notes" || visiblePanel === "find") {
          e.preventDefault();
          e.stopPropagation();
          dismissPanelOnEscape();
          return;
        }
        if (visiblePanel === "palette") {
          // Let the palette handle Escape from its own controls, including subviews.
          if (!(e.target instanceof Element && e.target.closest(".command-palette"))) closePalette();
          return;
        }
        if (dismissSlashCommand(editor) || dismissNoteLinkPicker(editor)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (document.querySelector(".bottom-toolbar-corner-container.is-menu-open")) return;
        if (!escLosesFocus) {
          e.preventDefault();
          e.stopPropagation();
          hideWindow().catch(console.error);
          return;
        }
        // Defocus and unselect: collapse window selection & blur active element
        window.getSelection()?.removeAllRanges();
        const active = document.activeElement as HTMLElement | null;
        if (active) {
          active.blur();
        }
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [
    activeNoteId,
    commandsConfig,
    droppedFilePrompt,
    pendingImport,
    previewFile,
    escLosesFocus,
    handleNewNote,
    handleDuplicateNote,
    moveToTrash,
    requestMoveToTrash,
    handleTogglePin,
    handleCopyNoteAsMarkdown,
    handleCopyDeeplink,
    handleExportNote,
    handleExportAllNotes,
    handleCopyNoteAsText,
    handleTriggerImportFile,
    handleTriggerViewFile,
    promptClearAllNotes,
    showToast,
    handleNextNote,
    handlePreviousNote,
    handleGoBack,
    handleGoForward,
    handleZoomIn,
    handleZoomOut,
    handleResetZoom,
    visiblePanel,
    isFullscreen,
    toggleFullscreen,
    hasBlockingDialog,
    paletteInitialView,
    handleOpenCommandPalette,
    handleOpenSmartSearch,
    closePalette,
    closeSmartSearch,
    dismissPanelOnEscape,
  ]);

  useEffect(() => {
    const handleNavigateNoteEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ noteId?: string }>).detail;
      if (detail?.noteId) {
        handleSelectNote(detail.noteId);
      }
    };
    window.addEventListener("raynote:navigate-note", handleNavigateNoteEvent);
    return () => window.removeEventListener("raynote:navigate-note", handleNavigateNoteEvent);
  }, [handleSelectNote]);

  if (isLoading && !activeNoteId) {
    return (
      <div className="app-shell flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-6 h-6 border-2 border-[var(--color-accent-border)] border-t-[var(--color-accent)] rounded-full animate-spin" />
        </div>
      </div>
    );
  }

  return (
    <div
      className={`app-shell ${isCursorInPage ? "is-cursor-in-page is-interactive" : "is-idle"}${isFullscreen ? " is-fullscreen" : ""}`}
      inert={isClearingNotes || isExiting}
      aria-busy={isClearingNotes || isExiting}
      onMouseEnter={() => setIsMouseOverApp(true)}
      onMouseLeave={() => setIsMouseOverApp(false)}
      onPointerMove={() => {
        if (!isMouseOverApp) setIsMouseOverApp(true);
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {!isFullscreen && <WindowResizeHandles />}

      {/* Drag & drop visual overlay */}
      {isDragOver && (
        <div className="drag-drop-overlay">
          <div className="drag-drop-modal">
            <Upload size={38} className="text-[var(--color-accent)] animate-bounce" />
            <h3 className="drag-drop-title">Drop a file</h3>
            <p className="drag-drop-subtitle">
              Insert an image or open a Markdown or text file
            </p>
          </div>
        </div>
      )}

      <TitleBar
        hasActiveNote={!!activeNoteId}
        updateIndicator={updateNotice.version && !updateNotice.showBanner
          ? { version: updateNotice.version, onView: viewSoftwareUpdate }
          : undefined}
        isFullscreen={isFullscreen}
        readOnly={activeNoteId !== null && readOnlyNoteId === activeNoteId}
        onToggleFullscreen={toggleFullscreen}
        title={activeNote ? getNoteTitle(activeNote.title, activeNote.preview) : ""}
        onNewNote={handleNewNote}
        onOpenCommandPalette={() => handleOpenCommandPalette("actions")}
        onOpenSmartSearch={handleOpenSmartSearch}
        onDuplicateNote={handleDuplicateNote}
        onDeleteNote={() => { if (activeNoteId) requestMoveToTrash(activeNoteId); }}
        onCopyMarkdown={handleCopyNoteAsMarkdown}
        onTriggerImportFile={handleTriggerImportFile}
        onTriggerViewFile={handleTriggerViewFile}
        onOpenSaveConflict={handleOpenSaveConflict}
      />


      {droppedFilePrompt && (
        <div className="command-overlay" onClick={() => setDroppedFilePrompt(null)}>
          <div className="drop-prompt-modal" onClick={(e) => e.stopPropagation()}>
            <div className="drop-prompt-header">
              <div className="drop-prompt-icon">
                <FileText size={22} className="text-[var(--color-accent)]" />
              </div>
              <div>
                <h3 className="drop-prompt-title">{/\.txt$/i.test(droppedFilePrompt.file.name) ? "Open Text Document" : "Open Markdown Document"}</h3>
                <p className="drop-prompt-filename">{droppedFilePrompt.file.name}</p>
              </div>
            </div>
            <p className="drop-prompt-desc">
              Would you like to import this document into RayNote or just view it?
            </p>
            <div className="drop-prompt-actions">
              <button
                className="drop-prompt-btn view-btn"
                onClick={() => {
                  setPreviewFile({
                    name: droppedFilePrompt.file.name,
                    content: droppedFilePrompt.text,
                    size: droppedFilePrompt.file.size,
                  });
                  setDroppedFilePrompt(null);
                }}
              >
                <Eye size={16} />
                <div className="btn-text-block">
                  <span className="btn-main-label">Quick View (No Upload)</span>
                  <span className="btn-sub-label">Preview without saving to database</span>
                </div>
              </button>

              <button
                className="drop-prompt-btn upload-btn"
                onClick={async () => {
                  const { file, text } = droppedFilePrompt;
                  setDroppedFilePrompt(null);
                  await processImportFile(file, text);
                }}
              >
                <Upload size={16} />
                <div className="btn-text-block">
                  <span className="btn-main-label">Upload to Notes</span>
                  <span className="btn-sub-label">Save into RayNote notes database</span>
                </div>
              </button>
            </div>
            <div className="drop-prompt-footer">
              <button
                className="drop-prompt-cancel"
                onClick={() => setDroppedFilePrompt(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {updateNotice.version && updateNotice.showBanner && !visiblePanel && !hasBlockingDialog && !moveToTrash && (
        <UpdateBanner version={updateNotice.version} ready={updateNotice.ready}
          onView={viewSoftwareUpdate} onRestart={restartToUpdate} onLater={updateNotice.dismiss} />
      )}

      <div className="flex-1 min-h-0 relative overflow-hidden flex flex-col">
        {firstViewReady && initialDocument && activeNoteId === initialDocument.id && !initialDocument.loaded && (
          <p className="mx-5 mt-14 text-sm text-[var(--text-secondary)]" role="status">
            Could not open this note. Press ⌘P to choose another note.
          </p>
        )}
        {libraryUnavailable && !activeNoteId ? (
          <div className="note-empty-state flex flex-1 flex-col items-center justify-center gap-3 text-center">
            <p role="alert">RayNote couldn’t load your notes.</p>
            <button type="button" className="liquid-btn note-empty-create" onClick={() => {
              setIsLoading(true);
              void loadNotes();
            }}>Try again</button>
          </div>
        ) : (
          <NoteEditor
            imageDropRef={imageDropRef}
            createCommand={commandsConfig.find(command => command.id === "create")}
            key={editorReloadKey}
            noteId={activeNoteId}
            hasNotes={isBootReady ? notes.length > 0 : undefined}
            onNewNote={handleNewNote}
            noteTitle={activeNote?.title || ""}
            onSetTitle={handleSetTitle}
            onReadOnlyNoteChange={setReadOnlyNoteId}
            onUpdate={handleUpdateNote}
            onRecoverOrphan={handleRecoverOrphan}
            onDocumentLoaded={handleDocumentLoaded}
            onSwitchFailed={handleSwitchFailed}
            onSwitchConflict={(info) => setSwitchConflict(info)}
            onInitialDocumentSettled={initialViewReady.current ? undefined : handleInitialDocument}
            zoomLevel={zoomLevel}
            isFullscreen={isFullscreen}
            showBlockControls={isFullscreen && !visiblePanel && !hasBlockingDialog && !moveToTrash}
            isFindOpen={visiblePanel === "find"}
            onCloseFind={closeFind}
            onNavigateToNote={handleSelectNote}
          />
        )}
      </div>


      {visiblePanel === "palette" && (
        <CommandPalette
          isOpen
          onClose={closePalette}
          onEscapeClose={dismissPanelOnEscape}
          key={paletteInitialView}
          onEditorCommand={activeNoteId && readOnlyNoteId !== activeNoteId ? id => {
            const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
            if (!editor?.isEditable || editor.isDestroyed || getEditorNoteId() !== activeNoteId) return;
            if (id === "copy" || id === "cut" || id === "paste") {
              const context = resolveContextMenuState(editor);
              if (context) void executeContextMenuAction(editor, id, context);
            } else {
              runEditorCommand(editor, id);
            }
          } : undefined}
          onHighlight={activeNoteId && readOnlyNoteId !== activeNoteId ? options => {
            const editor = (window as Window & { __RAYNOTE_EDITOR__?: Editor }).__RAYNOTE_EDITOR__;
            if (!editor?.isEditable || editor.isDestroyed || getEditorNoteId() !== activeNoteId) return;
            const current = editor.getAttributes("highlight");
            editor.commands.focus(undefined, { scrollIntoView: false });
            smartToggleMark(editor, "highlight", options === null ? null : {
              color: options.color ?? current.color ?? "yellow",
              style: options.style ?? current.style ?? "stripes",
            });
          } : undefined}
          notes={notes}
          activeNoteId={activeNoteId}
          initialView={paletteInitialView}
          onNewNote={handleNewNote}
          onDuplicateNote={handleDuplicateNote}
          onSelectNote={handleSelectNote}
          onDeleteNote={requestMoveToTrash}
          onTogglePin={handleTogglePin}
          onGoBack={handleGoBack}
          onGoForward={handleGoForward}
          onFindInNote={() => setActivePanel("find")}
          onCopyNoteAsMarkdown={handleCopyNoteAsMarkdown}
          onCopyNoteAsText={handleCopyNoteAsText}
          onCopyDeeplink={handleCopyDeeplink}
          onExportNote={handleExportNote}
          onExportAllNotes={handleExportAllNotes}
          onShowToast={showToast}
          onPreviousNote={handlePreviousNote}
          onNextNote={handleNextNote}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onResetZoom={handleResetZoom}
          onShowShortcuts={() => setActivePanel("shortcuts")}
          onToggleFullscreen={toggleFullscreen}
          isFullscreen={isFullscreen}
          onTriggerImportFile={handleTriggerImportFile}
          onTriggerViewFile={handleTriggerViewFile}
          zoomLevel={zoomLevel}
          onSetZoom={setZoomLevel}
          onPromptClearAllNotes={promptClearAllNotes}
          onOpenTrash={() => setActivePanel("trash")}
          onOpenSmartSearch={handleOpenSmartSearch}
        />
      )}

      {visiblePanel === "trash" && (
        <TrashDialog onClose={closeTrash} onRestored={refreshAfterRestore} onShowToast={showToast} toast={toast} />
      )}

      <ShortcutsModal
        isOpen={visiblePanel === "shortcuts"}
        onClose={closeShortcuts}
      />

      <SmartSearch
        onRefreshRecents={refreshPickerNotes}
        isOpen={visiblePanel === "notes"}
        onClose={closeSmartSearch}
        onSelectNote={handleSelectNote}
        activeNoteId={activeNoteId}
        notes={notes}
      />

      {/* Markdown Quick Viewer Modal (No Upload) */}
      {previewFile && (
        <Suspense fallback={null}>
          <MarkdownViewerModal
            fileData={previewFile}
            onClose={() => setPreviewFile(null)}
            onShowToast={showToast}
            onImportToNotes={() => importDocument(previewFile)}
          />
        </Suspense>
      )}

      {pendingImport && (
        <ImportAttachmentsDialog prepared={pendingImport} onSave={saveImport} onClose={() => setPendingImport(null)} />
      )}

      {/* Hidden file inputs for local markdown file selection */}
      <input
        type="file"
        ref={importFileInputRef}
        onChange={handleImportFileInputChange}
        accept=".md,.markdown,.txt"
        style={{ display: "none" }}
      />
      <input
        type="file"
        ref={viewFileInputRef}
        onChange={handleViewFileInputChange}
        accept=".md,.markdown,.txt"
        style={{ display: "none" }}
      />

      {moveToTrash && (
        <MoveToTrashDialog title={moveToTrash.title}
          onCancel={() => setMoveToTrash(null)}
          onConfirm={() => {
            setMoveToTrash(null);
            void handleDeleteNote(moveToTrash.id);
          }} />
      )}

      {showWhatsNew.open && <WhatsNewDialog onClose={showWhatsNew.close} />}

      <SwitchConflictModal
        conflict={switchConflict}
        onSaveAsNewNote={handleConflictSaveAsNew}
        onCopyText={handleConflictCopy}
        onDiscardAndSwitch={handleConflictDiscard}
        onClose={() => setSwitchConflict(null)}
      />

      {visiblePanel !== "trash" && <Toast toast={toast} />}
    </div>
  );
}

export default App;
