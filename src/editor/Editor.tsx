import { previewFromDocument } from "../lib/utils";
import type { NoteSummary } from "../lib/db";
import { clearFormatMemory } from "./formatMemory";
/**
 * TipTap Note Editor Engine (Editor.tsx)
 *
 * Core architecture:
 * - Single Persistent Editor Instance: Maintains ONE mounted Tiptap editor across all note switches,
 *   completely eliminating component unmount/remount churn and layout flashes.
 * - In-Memory LRU Cache Integration: Queries `noteCache` for instantaneous 0ms document loading.
 * - Non-Blocking Debounced Persistence: Keeps typing latency at 0ms with a 300ms debounced save
 *   that synchronizes both the memory cache and SQLite.
 * - Zero Data-Loss Guarantees: Automatically flushes pending edits to cache and SQLite on note switch,
 *   window blur, or app exit.
 * - Scroll Memory: Restores per-note scroll positions seamlessly using requestAnimationFrame.
 * - Stale-While-Revalidate: Renders cached content immediately and verifies against SQLite in background.
 */

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Extension, getMarkRange } from "@tiptap/core";
import { Plugin, type Transaction } from "@tiptap/pm/state";
import { useEditor, EditorContent } from "@tiptap/react";
import { useEffect, useLayoutEffect, useImperativeHandle, useRef, useCallback, useState, useMemo, memo } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getExtensions } from "./extensions";
import { parseMarkdownDocument, prepareImport, textDocument } from "./importDocument";
import { SlashCommand } from "./SlashCommand";
import { BottomToolbar } from "../components/BottomToolbar";
import { FindBar } from "../components/FindBar";
import { SmoothCaret } from "../components/SmoothCaret";
import { FullscreenBlockControls } from "./FullscreenBlockControls";
import { ImageFullscreenContext } from "./ImageComponent";
import { FloatingCodeBlockToolbar } from "./FloatingCodeBlockToolbar";
import { DocumentTickSlider } from "../components/DocumentTickSlider";
import { useBlockDrag } from "../extensions/useBlockDrag";
import { isBlockAutoScroll } from "../extensions/useAutoScroll";
import { getLastDragEndTime, isBlockGestureActive } from "../extensions/BlockSelection";
import {
  sliceToMarkdown,
} from "./markdownUtils";
import { noteCache, reconcileSnapshotWithDb } from "../lib/noteCache";
import { getNote, registerEditorFlush, registerEditorDiscard, registerEditorRecovery } from "../lib/db";
import { titleStore } from "../lib/titleStore";
import { saveStatusStore } from "../lib/saveStatusStore";
import { SwitchConflictInfo } from "../components/SwitchConflictModal";
import { clearActiveNoteSnapshot, LOCAL_DRAFT_CONTENT_LIMIT } from "../lib/storage";
import { preloadLanguagesForContent } from "./extensions";
import { EditorContextMenu } from "./EditorContextMenu";
import { resolveContextMenuState, ContextMenuState } from "./contextMenuUtils";
import { LinkPopover, LinkPopoverData } from "./LinkPopover";
import { safeOpenUrl } from "../lib/linkUtils";
import { onTaskCheckboxChange } from "./taskCompletion";

/**
 * Adaptive debounce thresholds based on ProseMirror document size proxy (content.size).
 * Balances UI frame budget during continuous typing bursts against persistence frequency.
 */
export const DEBOUNCE_THRESHOLDS = {
  SMALL_DOC_MAX_SIZE: 20_000,
  MEDIUM_DOC_MAX_SIZE: 100_000,
  DELAY_SMALL_MS: 300,
  DELAY_MEDIUM_MS: 800,
  DELAY_LARGE_MS: 1500,
  MAX_WAIT_MS: 5000,
} as const;

export function getAdaptiveDebounceDelay(docSize: number): number {
  if (docSize >= DEBOUNCE_THRESHOLDS.MEDIUM_DOC_MAX_SIZE) {
    return DEBOUNCE_THRESHOLDS.DELAY_LARGE_MS;
  }
  if (docSize >= DEBOUNCE_THRESHOLDS.SMALL_DOC_MAX_SIZE) {
    return DEBOUNCE_THRESHOLDS.DELAY_MEDIUM_MS;
  }
  return DEBOUNCE_THRESHOLDS.DELAY_SMALL_MS;
}

function getDocCharCount(doc: ProseMirrorNode | undefined): number {
  let count = 0;
  // Count text nodes without concatenating the full document into a string.
  doc?.descendants(node => { count += node.text?.length ?? 0; });
  return count;
}

// ProseMirror counts an image as one node regardless of its data URL size.
// Avoid serializing megabytes for a checkpoint Web Storage cannot accept.
function mayFitLocalDraft(doc: ProseMirrorNode): boolean {
  let size = doc.content.size;
  if (size > LOCAL_DRAFT_CONTENT_LIMIT) return false;
  doc.descendants(node => {
    if (node.type.name === "image") size += node.attrs.src?.length ?? 0;
    return size <= LOCAL_DRAFT_CONTENT_LIMIT;
  });
  return size <= LOCAL_DRAFT_CONTENT_LIMIT;
}

export const EditorCharCount = memo(function EditorCharCount({ editor }: { editor: any }) {
  const [count, setCount] = useState(() => getDocCharCount(editor?.state.doc));

  useLayoutEffect(() => {
    if (!editor) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      clearTimeout(timer);
      // Avoid traversing large notes on every keystroke.
      timer = setTimeout(() => setCount(getDocCharCount(editor.state.doc)), 200);
    };

    editor.on("transaction", handleTransaction);
    return () => {
      clearTimeout(timer);
      editor.off("transaction", handleTransaction);
    };
  }, [editor]);

  return (
    <div className="editor-char-count">
      {count.toLocaleString()} {count === 1 ? "character" : "characters"}
    </div>
  );
});

interface EditorProps {
  imageDropRef?: React.Ref<(file: File) => void>;
  initialContent?: string;
  content?: string;
  noteId: string;
  noteTitle?: string;
  onSetTitle?: (title: string) => void;
  onReadOnlyNoteChange?: (noteId: string | null) => void;
  onUpdate: (id: string, content: string, titleHint?: string, previewHint?: string, journal?: boolean) => Promise<string | void> | string | void;
  onRecoverOrphan?: (content: string, sourceId?: string) => void | Promise<void> | any;
  onDocumentLoaded?: (summary: NoteSummary) => void;
  onSwitchFailed?: (failedId: string, error: unknown) => void;
  onSwitchConflict?: (info: SwitchConflictInfo) => void;
  onInitialDocumentSettled?: (noteId: string, loaded: boolean) => void;
  zoomLevel?: number;
  showBlockControls?: boolean;
  isFullscreen?: boolean;
  isFindOpen?: boolean;
  onCloseFind?: () => void;
  onEditorReady?: (editor: any) => void;
  onNavigateToNote?: (noteId: string) => void;
}

/**
 * Extracts note title from the document if the FIRST node is an explicit H1 heading.
 * Invariant (Title source rule): The title may come ONLY from child(0) being an H1.
 * Later H1 headings (typed or pasted) never change the title.
 * Returns undefined if child(0) is not an H1 so existing titles are never wiped.
 */
export const extractTitleFromDoc = (doc: any): string | undefined => {
  if (!doc || !doc.childCount) return undefined;
  const firstChild = doc.child(0);
  if (firstChild.type.name === "heading" && firstChild.attrs?.level === 1) {
    // An explicitly cleared heading is different from a note without an H1.
    return firstChild.textContent.trim().replace(/^#+\s*/, "").trim() || "Untitled";
  }
  return undefined;
};

export function ensureHeadingOneForDoc(docData: any): any {
  if (!docData) {
    return {
      type: "doc",
      content: [{ type: "heading", attrs: { level: 1 }, content: [] }],
    };
  }
  if (
    docData.type === "doc" &&
    Array.isArray(docData.content) &&
    docData.content.length === 1 &&
    docData.content[0].type === "paragraph" &&
    (!docData.content[0].content || docData.content[0].content.length === 0)
  ) {
    return {
      ...docData,
      content: [{ type: "heading", attrs: { level: 1 }, content: [] }],
    };
  }
  return docData;
}

export function Editor({
  imageDropRef,
  initialContent,
  content,
  noteId,
  noteTitle,
  onSetTitle,
  onReadOnlyNoteChange,
  onUpdate,
  onRecoverOrphan,
  onDocumentLoaded,
  onSwitchFailed,
  onSwitchConflict,
  onInitialDocumentSettled,
  zoomLevel,
  showBlockControls,
  isFullscreen = false,
  isFindOpen,
  onCloseFind,
  onEditorReady,
  onNavigateToNote,
}: EditorProps) {
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstPendingChangeTimeRef = useRef<number | null>(null);
  const isDirtyRef = useRef(false);
  const isSavingRef = useRef(false);
  const saveAgainRef = useRef(false);
  const consecutiveSaveFailuresRef = useRef<number>(0);
  const isHalfOpenAttemptRef = useRef<boolean>(false);
  const halfOpenRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSavePromiseRef = useRef<Promise<void> | null>(null);
  const checkpointedDocRef = useRef<ProseMirrorNode | null>(null);
  const lastSaveErrorRef = useRef<any>(null);
  const lastSavedDocRef = useRef<any>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<any>(null);
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onSetTitleRef = useRef(onSetTitle);
  onSetTitleRef.current = onSetTitle;
  const onDocumentLoadedRef = useRef(onDocumentLoaded);
  onDocumentLoadedRef.current = onDocumentLoaded;
  const onSwitchFailedRef = useRef(onSwitchFailed);
  onSwitchFailedRef.current = onSwitchFailed;
  const onSwitchConflictRef = useRef(onSwitchConflict);
  onSwitchConflictRef.current = onSwitchConflict;
  const onInitialDocumentSettledRef = useRef(onInitialDocumentSettled);
  onInitialDocumentSettledRef.current = onInitialDocumentSettled;
  const onNavigateToNoteRef = useRef(onNavigateToNote);
  onNavigateToNoteRef.current = onNavigateToNote;

  const [contextMenuState, setContextMenuState] = useState<ContextMenuState | null>(null);
  const [linkPopover, setLinkPopover] = useState<{
    isOpen: boolean;
    mode: "preview" | "edit";
    data: LinkPopoverData | null;
  }>({
    isOpen: false,
    mode: "preview",
    data: null,
  });
  const closeLinkPopover = useCallback(() => {
    setLinkPopover((current) => current.isOpen ? { ...current, isOpen: false } : current);
  }, []);
  const [readOnly, setReadOnly] = useState(false);
  const readOnlyRef = useRef(false);
  const applyingDocumentRef = useRef(false);
  const onReadOnlyNoteChangeRef = useRef(onReadOnlyNoteChange);
  onReadOnlyNoteChangeRef.current = onReadOnlyNoteChange;

  const loadReadOnly = useCallback((id: string) => {
    try {
      readOnlyRef.current = localStorage.getItem(`raynote:read-only:${id}`) === "true";
    } catch {
      readOnlyRef.current = false;
    }
    setReadOnly(readOnlyRef.current);
    onReadOnlyNoteChangeRef.current?.(readOnlyRef.current ? id : null);
  }, []);

  useEffect(() => {
    setContextMenuState(null);
    setLinkPopover({ isOpen: false, mode: "preview", data: null });
  }, [noteId]);

  const currentTitleRef = useRef<string>(noteTitle || "");
  useEffect(() => {
    currentTitleRef.current = noteTitle || "";
  }, [noteTitle]);

  const openLinkPopover = useCallback((mode: "preview" | "edit" = "edit") => {
    const editor = editorRef.current;
    if (!editor || editor.isDestroyed) return;
    if (readOnlyRef.current || !editor.isEditable) return;

    const { state } = editor;
    const { selection, doc } = state;
    const { from, to, empty } = selection;

    const $from = doc.resolve(from);
    const linkType = state.schema.marks.link;
    const linkMark = linkType.isInSet($from.nodeAfter?.marks ?? [])
      ?? linkType.isInSet($from.nodeBefore?.marks ?? []);
    const linkRange = linkMark && getMarkRange($from, linkType, linkMark.attrs);

    if (linkMark && linkRange) {
      setLinkPopover({
        isOpen: true,
        mode,
        data: {
          text: doc.textBetween(linkRange.from, linkRange.to, " "),
          href: (linkMark.attrs.href as string) || "",
          ...linkRange,
          isNew: false,
        },
      });
      return;
    }

    if (!empty) {
      const selectedText = doc.textBetween(from, to, " ");
      setLinkPopover({
        isOpen: true,
        mode: "edit",
        data: {
          text: selectedText,
          href: "",
          from,
          to,
          isNew: false,
        },
      });
      return;
    }

    // No selection, no link: insert at caret
    setLinkPopover({
      isOpen: true,
      mode: "edit",
      data: {
        text: "",
        href: "",
        from,
        to,
        isNew: true,
      },
    });
  }, []);

  useEffect(() => {
    const handleOpenLinkPopoverEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ mode?: "preview" | "edit" }>).detail;
      const mode = detail?.mode || "edit";
      openLinkPopover(mode);
    };

    window.addEventListener("raynote:open-link-popover", handleOpenLinkPopoverEvent);
    return () => {
      window.removeEventListener("raynote:open-link-popover", handleOpenLinkPopoverEvent);
    };
  }, [openLinkPopover]);

  // Track the active note ID internally to identify transitions (starts null so initial note mounts cleanly)
  const currentNoteIdRef = useRef<string | null>(null);
  const noteSwitchGenerationRef = useRef(0);
  const installedRevisionRef = useRef<string | undefined>(undefined);
  const [installedDocument, setInstalledDocument] = useState<{ noteId: string; revision: number } | null>(null);
  const publishInstalledDocument = useCallback((id: string) => {
    currentNoteIdRef.current = id;
    installedRevisionRef.current = noteCache.peek(id)?.baseUpdatedAt;
    setInstalledDocument(previous => ({ noteId: id, revision: (previous?.revision ?? 0) + 1 }));
  }, []);

  /**
   * Synchronously flushes any uncommitted editor changes to the memory cache, parent state, & SQLite.
   * If a save is already in-flight, queues a follow-up (`saveAgainRef`) and awaits the complete chain.
   * Updates `lastSavedDocRef` only after the DB write resolves successfully, and marks `isDirtyRef`
   * based on whether subsequent edits occurred during flight.
   */
  const saveNow = useCallback((): Promise<void> => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    firstPendingChangeTimeRef.current = null;

    if (isSavingRef.current) {
      saveAgainRef.current = true;
      // A hide, quit or debounce can arrive while SQLite is still writing the
      // previous edit. Checkpoint the new document now, coalescing duplicate
      // lifecycle events for the same immutable ProseMirror document.
      const live = editorRef.current;
      const id = currentNoteIdRef.current;
      const doc = live?.state?.doc;
      if (id && isDirtyRef.current && doc && !live.isDestroyed && doc !== checkpointedDocRef.current) {
        try {
          if (mayFitLocalDraft(doc)) {
            const content = JSON.stringify(live.getJSON());
            if (noteCache.persistActiveToLocalStorage(id, content, installedRevisionRef.current, true)) {
              noteCache.updateContent(id, content, currentTitleRef.current, installedRevisionRef.current);
            }
          }
          checkpointedDocRef.current = doc;
        } catch (error) {
          // Keep the queued write and the previous recovery snapshot intact.
          console.error("Could not checkpoint pending editor changes", error);
        }
      }
      return activeSavePromiseRef.current ?? Promise.resolve();
    }

    if (!isDirtyRef.current || !editorRef.current) {
      return Promise.resolve();
    }

    const currentEditor = editorRef.current;
    const currentId = currentNoteIdRef.current;
    if (!currentId) {
      return Promise.resolve();
    }

    const currentDoc = currentEditor.state?.doc;
    if (!lastSaveErrorRef.current && currentDoc && lastSavedDocRef.current && (lastSavedDocRef.current === currentDoc || lastSavedDocRef.current.eq(currentDoc))) {
      isDirtyRef.current = false;
      return Promise.resolve();
    }

    // Circuit breaker: cap consecutive save failures to prevent infinite retry loops
    if (consecutiveSaveFailuresRef.current >= 5) {
      if (!isHalfOpenAttemptRef.current) {
        console.warn(`[save] Consecutive save failures reached ${consecutiveSaveFailuresRef.current}. Pausing autosave loop.`);
        saveStatusStore.setBlocked(true, currentId, "Autosave paused after 5 consecutive failures");
        return Promise.resolve();
      }
      // Half-open retry attempt granted: consume the single allowed attempt and proceed
      isHalfOpenAttemptRef.current = false;
    }

    isSavingRef.current = true;
    saveStatusStore.setSaving(true);
    saveAgainRef.current = false;
    const docToSave = currentDoc;

    let strContent: string;
    let preview: string;
    let title: string;
    let extractedTitle: string | undefined;
    try {
      const json = currentEditor.getJSON();
      extractedTitle = extractTitleFromDoc(docToSave);
      title = (extractedTitle !== undefined && extractedTitle.length > 0)
        ? extractedTitle
        : (currentTitleRef.current || "Untitled");
      currentTitleRef.current = title;
      titleStore.setTitle(title);
      preview = previewFromDocument(json);
      strContent = JSON.stringify(json);
    } catch (err) {
      console.error("Failed to serialize editor content:", err);
      isSavingRef.current = false;
      saveStatusStore.setSaving(false);
      return Promise.resolve();
    }

    // Update in-memory LRU cache immediately
    noteCache.updateContent(currentId, strContent, title, installedRevisionRef.current);
    const protectedLocally = noteCache.persistActiveToLocalStorage(currentId, strContent, noteCache.peek(currentId)?.baseUpdatedAt, true);
    checkpointedDocRef.current = docToSave;

    const runCycle = async (): Promise<void> => {
      let retryable = true;
      try {
        const saveRes = protectedLocally
          ? await onUpdateRef.current(currentId, strContent, extractedTitle, preview)
          : await onUpdateRef.current(currentId, strContent, extractedTitle, preview, true);
        consecutiveSaveFailuresRef.current = 0; // Reset counter on success
        isHalfOpenAttemptRef.current = false;
        if (halfOpenRetryTimerRef.current) {
          clearTimeout(halfOpenRetryTimerRef.current);
          halfOpenRetryTimerRef.current = null;
        }
        lastSaveErrorRef.current = null;
        saveStatusStore.setSaved();
        if (currentNoteIdRef.current === currentId) {
          lastSavedDocRef.current = docToSave;
          const currentDocNow = editorRef.current?.state?.doc;
          const isStillDirty = Boolean(currentDocNow && lastSavedDocRef.current && !currentDocNow.eq(lastSavedDocRef.current));
          isDirtyRef.current = isStillDirty;
          if (typeof saveRes === "string") {
            const recoveryContent = isStillDirty ? JSON.stringify(editorRef.current.getJSON()) : strContent;
            if (isStillDirty) {
              noteCache.updateContent(currentId, recoveryContent, currentTitleRef.current);
            }
            installedRevisionRef.current = saveRes;
            noteCache.setBaseUpdatedAt(currentId, saveRes, isStillDirty);
            noteCache.persistActiveToLocalStorage(currentId, recoveryContent, saveRes, isStillDirty);
          }
        }
      } catch (err) {
        saveStatusStore.setSaving(false);
        consecutiveSaveFailuresRef.current += 1;
        lastSaveErrorRef.current = err;
        console.error("Failed to save editor content to DB:", err);
        const message = String((err as any)?.message || err || "Save failed");
        const attempts = consecutiveSaveFailuresRef.current;
        if (attempts >= 5 || message.includes("DRAFT_AND_SAVE_FAILED")) {
          saveStatusStore.setBlocked(true, currentId, message);
        }
        // A single transient failure must recover even if typing stops. The
        // explicit switch and exit flushes still see and report dirty state.
        if (halfOpenRetryTimerRef.current) clearTimeout(halfOpenRetryTimerRef.current);
        retryable = !/NOTE_REVISION_CONFLICT|NOTE_NOT_FOUND|Query returned no rows|QueryReturnedNoRows/.test(message);
        if (retryable && currentNoteIdRef.current === currentId && !currentEditor.isDestroyed) {
          const delay = attempts < 5 ? 750 * 2 ** (attempts - 1)
            : Math.min(60_000, 10_000 * 2 ** Math.min(attempts - 5, 3));
          halfOpenRetryTimerRef.current = setTimeout(() => {
            halfOpenRetryTimerRef.current = null;
            if (currentNoteIdRef.current !== currentId || currentEditor.isDestroyed ||
                !isDirtyRef.current || !consecutiveSaveFailuresRef.current) return;
            isHalfOpenAttemptRef.current = consecutiveSaveFailuresRef.current >= 5;
            void saveNow();
          }, delay);
        }
        if (currentNoteIdRef.current === currentId) {
          isDirtyRef.current = true;
        }
      } finally {
        checkpointedDocRef.current = null;
        isSavingRef.current = false;
        if (currentNoteIdRef.current === currentId && editorRef.current) {
          const docNow = editorRef.current.state?.doc;
          const hasNewEdits = Boolean(docNow && docToSave && !docNow.eq(docToSave));
          // A fresh edit made during the fifth failed write deserves the same
          // single attempt as typing immediately afterwards. This also stages
          // oversized notes in the native journal without overlapping writes.
          if (retryable && (hasNewEdits || (saveAgainRef.current && consecutiveSaveFailuresRef.current < 5))) {
            saveAgainRef.current = false;
            if (consecutiveSaveFailuresRef.current >= 5) isHalfOpenAttemptRef.current = true;
            try {
              await saveNow();
            } catch (err) {
              console.error("Failed follow-up saveNow:", err);
            }
          }
        } else if (currentNoteIdRef.current && isDirtyRef.current && consecutiveSaveFailuresRef.current < 5) {
          saveAgainRef.current = false;
          await saveNow();
        }
      }
    };

    const cyclePromise = runCycle();
    cyclePromise.catch(() => { });
    activeSavePromiseRef.current = cyclePromise;
    cyclePromise.finally(() => {
      if (activeSavePromiseRef.current === cyclePromise) {
        activeSavePromiseRef.current = null;
      }
    });

    return cyclePromise;
  }, []);

  /**
   * Handles document change events:
   * 1. Sets dirty flag so exit/switch handlers know changes exist.
   * 2. Extracts title from the first document line instantly so titleStore updates with 0ms delay (0 React renders of App/Editor).
   * 3. Adaptive debounce: 300ms (<20k), 800ms (<100k), 1500ms otherwise, with a 5000ms max-wait.
   */
  const handleEditorUpdate = useCallback(
    (editorInstance: any) => {
      if (!currentNoteIdRef.current) return;
      const currentDoc = editorInstance?.state?.doc;
      // Undo or backspace can restore the saved document before the debounce fires.
      // Refresh the title even when there is nothing to write.
      const docTitle = extractTitleFromDoc(currentDoc);
      if (docTitle !== undefined && docTitle !== currentTitleRef.current) {
        currentTitleRef.current = docTitle;
        titleStore.setTitle(docTitle);
        onSetTitleRef.current?.(docTitle);
      }

      if (!isSavingRef.current && !lastSaveErrorRef.current && currentDoc && lastSavedDocRef.current && lastSavedDocRef.current.eq(currentDoc)) {
        // Structural comparison: transaction did not alter document content (e.g. table normalization, trailing node, selection change)
        isDirtyRef.current = false;
        return;
      }

      isDirtyRef.current = true;

      if (consecutiveSaveFailuresRef.current >= 5) {
        // Fresh edits trigger 1 half-open save attempt
        isHalfOpenAttemptRef.current = true;
      }

      const now = Date.now();
      if (firstPendingChangeTimeRef.current === null) {
        firstPendingChangeTimeRef.current = now;
      }

      // O(1) document size proxy via ProseMirror content.size and centralized thresholds
      const docSize = editorInstance?.state?.doc?.content?.size ?? 0;
      const delay = getAdaptiveDebounceDelay(docSize);

      // Max-wait bound
      const elapsed = now - firstPendingChangeTimeRef.current;
      const remainingMaxWait = Math.max(0, DEBOUNCE_THRESHOLDS.MAX_WAIT_MS - elapsed);
      const effectiveDelay = Math.min(delay, remainingMaxWait);

      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current);
      }

      if (effectiveDelay <= 0) {
        saveNow();
      } else {
        debounceTimer.current = setTimeout(() => {
          saveNow();
        }, effectiveDelay);
      }
    },
    [saveNow]
  );

  const extensions = useMemo(
    () =>
      [...getExtensions(SlashCommand, {
        getCurrentTitle: () => currentTitleRef.current,
        onSetTitle: (newTitle: string) => {
          if (readOnlyRef.current) return;
          currentTitleRef.current = newTitle;
          onSetTitleRef.current?.(newTitle);
        },
      }), Extension.create({
        name: "documentReadOnly",
        addProseMirrorPlugins() {
          return [new Plugin({
            filterTransaction(transaction) {
              return !transaction.docChanged || !readOnlyRef.current || applyingDocumentRef.current;
            },
          })];
        },
      })],
    []
  );

  // The editor survives note changes. Bind every read and decode to the
  // original editing session, including a switch away and back to the same ID.
  const insertImage = useCallback((file: Blob, alt: string, dropPos?: number) => {
    const target = editorRef.current;
    const id = currentNoteIdRef.current;
    const generation = noteSwitchGenerationRef.current;
    const doc = target?.state.doc;
    const selection = target?.state.selection;
    const canInsert = () => id && target && !target.isDestroyed && target.isEditable &&
      target.state.doc === doc && (dropPos !== undefined || target.state.selection.eq(selection)) &&
      !readOnlyRef.current && editorRef.current === target &&
      currentNoteIdRef.current === id && noteSwitchGenerationRef.current === generation;
    if (!canInsert()) return;

    const reader = new FileReader();
    reader.onload = () => {
      const src = reader.result;
      if (!canInsert() || typeof src !== "string" || !src) return;
      const image = new Image();
      image.onload = () => {
        if (!canInsert()) return;
        const available = Math.max(300, (target.view.dom.clientWidth || 600) - 32);
        const width = Math.round(Math.min(image.naturalWidth || 500, available));
        const attrs = { src, alt, width: width + "px", alignment: "center" };
        const chain = target.chain().focus();
        if (dropPos !== undefined && dropPos <= target.state.doc.content.size) {
          chain.insertContentAt(dropPos, { type: "image", attrs }).run();
        } else {
          chain.setImage(attrs).run();
        }
      };
      image.src = src;
    };
    reader.readAsDataURL(file);
  }, []);

  useImperativeHandle(imageDropRef, () => file => {
    insertImage(file, file.name || "Dropped image");
  }, [insertImage]);

  /**
   * Single Persistent TipTap Editor Instance:
   * Notice: Dependency array is empty `[]`! The editor is created ONCE and stays mounted.
   * Switching notes happens in place via `editor.commands.setContent()`, eliminating remount flicker.
   */
  const editor = useEditor(
    {
      shouldRerenderOnTransaction: false,
      extensions,
      // The note loader validates and installs the initial document as well as later switches.
      editable: false,
      content: ensureHeadingOneForDoc(null),
      onUpdate: ({ editor }) => {
        handleEditorUpdate(editor);
      },
      editorProps: {
        attributes: {
          class: "tiptap",
          spellcheck: "false",
        },
        scrollMargin: {
          top: 66,
          bottom: 96,
          left: 0,
          right: 0,
        },
        scrollThreshold: {
          top: 66,
          bottom: 96,
          left: 0,
          right: 0,
        },
        handleDOMEvents: {
          change: onTaskCheckboxChange,
          click: (_view, event) => {
            if (event.button !== 0 || !(event.metaKey || event.ctrlKey)) return false;
            const href = (event.target as Element | null)?.closest("a[href]")?.getAttribute("href");
            if (!href || href === "#") return false;

            event.preventDefault();
            event.stopPropagation();
            closeLinkPopover();
            void safeOpenUrl(href, { onNavigateNote: onNavigateToNoteRef.current });
            return true;
          },
          blur: () => {
            saveNow();
            return false;
          },
          contextmenu: (_view, event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!editorRef.current || editorRef.current.isDestroyed) return true;
            const resolved = resolveContextMenuState(editorRef.current, {
              x: event.clientX,
              y: event.clientY,
            });
            if (resolved) {
              setContextMenuState(resolved);
            }
            return true;
          },
        },
        clipboardTextSerializer: (slice) => {
          return sliceToMarkdown(slice, editorRef.current);
        },
        handlePaste: (_view, event) => {
          const clipboardData = event.clipboardData;
          if (!clipboardData) return false;
          // Do not materialize clipboard blobs while the editor is locked or loading.
          if (!editorRef.current?.isEditable || readOnlyRef.current || !currentNoteIdRef.current) {
            event.preventDefault();
            return true;
          }

          // 1. Check if an image or screenshot was pasted directly
          let imageFile: File | Blob | null = null;
          if (clipboardData.files && clipboardData.files.length > 0) {
            for (let i = 0; i < clipboardData.files.length; i++) {
              const f = clipboardData.files[i];
              if (f.type.startsWith("image/")) {
                imageFile = f;
                break;
              }
            }
          }
          if (!imageFile && clipboardData.items && clipboardData.items.length > 0) {
            for (let i = 0; i < clipboardData.items.length; i++) {
              const item = clipboardData.items[i];
              if (item.type.startsWith("image/")) {
                const f = item.getAsFile();
                if (f) {
                  imageFile = f;
                  break;
                }
              }
            }
          }

          if (imageFile) {
            event.preventDefault();
            insertImage(imageFile, (imageFile as File).name || "Pasted image");
            return true;
          }

          // 2. Check if a Markdown or text file was pasted directly
          const files = clipboardData.files;
          if (files && files.length > 0) {
            const file = files[0];
            if (/\.(md|markdown|txt)$/i.test(file.name) || file.type.includes("markdown")) {
              event.preventDefault();
              const pasteNoteId = currentNoteIdRef.current;
              const pasteGeneration = noteSwitchGenerationRef.current;
              const target = editorRef.current;
              const { doc, selection } = target.state;
              file.text().then((content) => {
                if (target.isDestroyed || !target.isEditable || readOnlyRef.current ||
                    editorRef.current !== target || currentNoteIdRef.current !== pasteNoteId ||
                    noteSwitchGenerationRef.current !== pasteGeneration ||
                    target.state.doc !== doc || !target.state.selection.eq(selection)) return;

                if (selection.$from.parent.type.spec.code) {
                  target.view.dispatch(target.state.tr.insertText(content));
                  return;
                }
                const imported = prepareImport({ name: file.name, content }, target.schema);
                // Clipboard files have no access to sibling attachments. Keep
                // their original source rather than inserting broken images.
                const parsed = imported.images.size ? textDocument(content, imported.title) : imported.doc;
                const first = doc.firstChild;
                const emptyFirst = first && ["paragraph", "heading"].includes(first.type.name) && !first.content.size;
                if (emptyFirst && doc.childCount === 1) {
                  target.commands.setContent(parsed, { emitUpdate: true });
                } else if (emptyFirst && selection.empty && selection.from === 1) {
                  target.commands.insertContentAt({ from: 0, to: first.nodeSize }, parsed.content);
                } else if (selection.node?.type.name === "image") {
                  target.commands.insertContentAt(selection.to, parsed.content);
                } else {
                  target.commands.insertContent(parsed.content);
                }
              }).catch((error) => {
                console.error("Failed to read pasted file:", error);
              });
              return true;
            }
          }

          return false;
        },
        handleDrop: (view, event, _slice, moved) => {
          if (moved) return false;
          const files = event.dataTransfer?.files;
          if (!files || files.length === 0) return false;

          let imageFile: File | null = null;
          for (let i = 0; i < files.length; i++) {
            if (files[i].type.startsWith("image/")) {
              imageFile = files[i];
              break;
            }
          }

          if (!imageFile) return false;

          event.preventDefault();
          const coordinates = view.posAtCoords({ left: event.clientX, top: event.clientY });
          insertImage(imageFile, imageFile.name || "Dropped image", coordinates?.pos);
          return true;
        },
      },
    },
    [] // Permanent editor lifetime
  );

  editorRef.current = editor;
  if (typeof window !== "undefined") {
    (window as any).__RAYNOTE_EDITOR__ = editor;
  }

  useEffect(() => {
    if (editor && onEditorReady) {
      onEditorReady(editor);
    }
  }, [editor, onEditorReady]);

  /**
   * Note Switching Transition Handler (Zero-Flicker in-place replacement):
   * Runs whenever `noteId` prop changes while maintaining the same mounted editor shell.
   * Invariant: Awaits the full saveNow() chain (including any in-flight save AND follow-up)
   * for the departing note BEFORE changing currentNoteIdRef or replacing the editor content.
   */
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const prevId = currentNoteIdRef.current;
    if (prevId === noteId) {
      loadReadOnly(noteId);
      editor.setEditable(!readOnlyRef.current, false);
      return;
    }
    noteSwitchGenerationRef.current += 1;
    editor.setEditable(false, false);

    let cancelled = false;

    const performSwitch = async () => {
      const switchStart = performance.now();
      try {
        // 1. If switching from an existing note, await full save & follow-up chain before switching ID or replacing doc
        // Make editor read-only during switch wait to prevent any edits from landing in limbo
        if (prevId && editor && !editor.isDestroyed) {
          editor.commands.clearBlockSelection?.();
          if (scrollContainerRef.current) {
            noteCache.updateScrollTop(prevId, scrollContainerRef.current.scrollTop);
          }
          try {
            await saveNow();
          } catch (err: any) {
            console.error("Failed to flush edits before note switch:", err);
          }

          const saveErr = lastSaveErrorRef.current;
          const errMsg = String(saveErr?.message || saveErr || "");
          const isMissingRow =
            errMsg === "NOTE_NOT_FOUND" ||
            errMsg.includes("NOTE_NOT_FOUND") ||
            errMsg.includes("Query returned no rows") ||
            errMsg.includes("QueryReturnedNoRows");

          if (isMissingRow) {
            console.warn(`[switch] Note ${prevId} missing from SQLite during note switch. Routing to orphan recovery.`);
            const currentContent = JSON.stringify(editor.getJSON());
            let recoverySucceeded = false;
            if (onRecoverOrphan) {
              try {
                await onRecoverOrphan(currentContent, prevId);
                recoverySucceeded = true;
              } catch (recoveryErr) {
                console.error("Orphan recovery failed during note switch:", recoveryErr);
              }
            }
            if (recoverySucceeded) {
              isDirtyRef.current = false;
              consecutiveSaveFailuresRef.current = 0;
              isHalfOpenAttemptRef.current = false;
              if (halfOpenRetryTimerRef.current) {
                clearTimeout(halfOpenRetryTimerRef.current);
                halfOpenRetryTimerRef.current = null;
              }
              saveStatusStore.setBlocked(false);
            } else {
              console.warn(`[switch] Orphan recovery failed for note ${prevId}. Keeping dirty state and opening conflict modal.`);
              // Keep isDirtyRef.current = true and keep localStorage snapshot intact
              onSwitchConflictRef.current?.({
                failedNoteId: prevId,
                targetNoteId: noteId,
                content: currentContent,
                text: editor.getText(),
              });
              return;
            }
          } else if (isDirtyRef.current || consecutiveSaveFailuresRef.current >= 5) {
            console.warn(`[switch] Note switch failed for note ${prevId}. Prompting user conflict options.`);
            onSwitchFailedRef.current?.(prevId, saveErr || new Error("Failed to save editor content before switch"));
            onSwitchConflictRef.current?.({
              failedNoteId: prevId,
              targetNoteId: noteId,
              content: JSON.stringify(editor.getJSON()),
              text: editor.getText(),
            });
            return;
          }
        }

        if (cancelled || editor.isDestroyed) {
          return;
        }

        // 2. ONLY AFTER full flush chain resolves, update active note reference
        // Document identity is published only when its content is ready to apply.
        isDirtyRef.current = false;
        saveAgainRef.current = false;
        activeSavePromiseRef.current = null;

        // 3. High-performance document swap:
        // Clears prosemirror-history undo stack and detaches old document nodes,
        // preventing cross-note history accumulation while keeping the single editor mounted with 0ms flicker.
        const applyDocumentInPlace = (docData: any) => {
          clearFormatMemory(editor);
          applyingDocumentRef.current = true;
          try {
            const applied = editor.commands.setContent(ensureHeadingOneForDoc(docData), { emitUpdate: false, errorOnInvalidContent: true });
            if (!applied) throw new Error("Note content could not be applied");
          } finally {
            applyingDocumentRef.current = false;
          }
          publishInstalledDocument(noteId);
          loadReadOnly(noteId);
          lastSavedDocRef.current = editor.state.doc;
          isDirtyRef.current = false;
          // Reset ProseMirror undo/redo history stack cleanly without leaking document DOM nodes
          try {
            const histPlugin = editor.state.plugins.find((p: any) => p.key?.startsWith?.("history$"));
            if (histPlugin && (histPlugin as any).spec?.state?.init) {
              const emptyHistory = (histPlugin as any).spec.state.init();
              const tr = editor.state.tr.setMeta((histPlugin as any).key, { historyState: emptyHistory });
              editor.view.dispatch(tr);
            }
          } catch { }
        };

        const loadAndApplyDoc = async (rawContent: string, targetId: string, targetScroll: number | undefined, expectedDoc?: ProseMirrorNode) => {
          // Pre-scan and await all code block languages before setContent so lowlight decorates on first render
          await preloadLanguagesForContent(rawContent);
          if (cancelled || editor.isDestroyed ||
              (expectedDoc && (currentNoteIdRef.current !== targetId || editor.state.doc !== expectedDoc))) {
            return;
          }

          let docData: any;
          try {
            docData = JSON.parse(rawContent);
            // Legacy plain text can itself be valid JSON. In particular, 0,
            // false and null must not become an empty title on the next edit.
            if (docData?.type !== "doc" || !Array.isArray(docData.content)) {
              docData = textDocument(rawContent, "");
            }
          } catch {
            docData = parseMarkdownDocument(rawContent, editor.schema);
          }

          const container = scrollContainerRef.current;
          const scrollBeforeApply = container?.scrollTop ?? 0;
          applyDocumentInPlace(docData);

          // A background refresh keeps the live position. Initial restoration
          // only runs if the user hasn't scrolled while the note was loading.
          if (container && targetScroll === undefined) {
            container.scrollTop = scrollBeforeApply;
          } else if (container) {
            const scrollAfterApply = container.scrollTop;
            requestAnimationFrame(() => {
              if (!cancelled && currentNoteIdRef.current === targetId &&
                  scrollContainerRef.current === container && container.scrollTop === scrollAfterApply) {
                container.scrollTop = targetScroll ?? scrollBeforeApply;
                container.scrollLeft = 0;
              }
            });
          }
          return true;
        };

        // 4. Retrieve incoming note from in-memory LRU cache
        const cached = noteCache.get(noteId) ?? (!prevId && (initialContent || content) ? {
          content: initialContent || content || "", scrollTop: 0, baseUpdatedAt: "", unsaved: false,
        } : undefined);
        if (cached) {
          const applied = await loadAndApplyDoc(cached.content, noteId, cached.scrollTop);
          if (!applied) return;
          if (cached.unsaved) {
            lastSavedDocRef.current = null;
            isDirtyRef.current = true;
          }
          noteCache.persistActiveToLocalStorage(noteId, cached.content, cached.baseUpdatedAt, cached.unsaved);

          const revalidationDoc = editor.state.doc;
          // Background Stale-While-Revalidate: verify with SQLite without blocking UI
          // Verify boot snapshots against the complete row once. Later switches
          // can use the revision to avoid transferring identical attachments.
          getNote(noteId, prevId ? cached : undefined)
            .then(async (fullNote) => {
              if (currentNoteIdRef.current === noteId && !cancelled &&
                  !editor.isDestroyed && editor.state.doc === revalidationDoc) {
                const reconciliation = reconcileSnapshotWithDb(cached, fullNote);
                if (reconciliation.action === "recover_orphan_as_new") {
                  if (onRecoverOrphan) {
                    const recoveryDoc = editor.state.doc;
                    Promise.resolve(onRecoverOrphan(reconciliation.content, noteId))
                      .then(async (newNoteId) => {
                        if (currentNoteIdRef.current === noteId && !editor.isDestroyed) {
                          if (newNoteId && (!editor.state.doc.eq(recoveryDoc) || isDirtyRef.current)) {
                            // User typed edits while recovery was in flight!
                            // Transfer ownership to newNoteId so edits persist to the replacement row
                            publishInstalledDocument(newNoteId);
                            noteCache.delete(noteId);
                            clearActiveNoteSnapshot(noteId);
                            isDirtyRef.current = true;
                            await saveNow();
                            return;
                          }
                        }
                        noteCache.delete(noteId);
                        clearActiveNoteSnapshot(noteId);
                      })
                      .catch((err) => {
                        console.error("Orphan recovery failed:", err);
                      });
                  }
                } else if (reconciliation.action === "keep_snapshot_and_mark_dirty") {
                  // User had unsaved edits based on this DB row; re-apply snapshot and mark editor dirty
                  isDirtyRef.current = true;
                  saveNow();
                } else if (reconciliation.action === "apply_db" && fullNote) {
                  const applied = fullNote.content === cached.content ||
                    await loadAndApplyDoc(fullNote.content, noteId, undefined, revalidationDoc);
                  if (applied) {
                    const scroll = scrollContainerRef.current?.scrollTop ?? cached.scrollTop;
                    installedRevisionRef.current = fullNote.updated_at;
                    noteCache.set(noteId, fullNote.content, fullNote.updated_at, fullNote.title, scroll, false);
                    noteCache.persistActiveToLocalStorage(noteId, fullNote.content, fullNote.updated_at, false);
                    const { content: _body, ...summary } = fullNote;
                    onDocumentLoadedRef.current?.(summary);
                  }
                } else if (reconciliation.action === "noop" && fullNote) {
                  const { content: _body, ...summary } = fullNote;
                  onDocumentLoadedRef.current?.(summary);
                } else if (reconciliation.action === "evict_orphan") {
                  noteCache.delete(noteId);
                  clearActiveNoteSnapshot(noteId);
                }
              }
            })
            .catch(() => { });
        } else {
          // CACHE MISS: fetch from SQLite asynchronously
          try {
            const fullNote = await getNote(noteId);
            if (!fullNote) {
              const error = new Error("Note could not be loaded");
              error.name = "NoteUnavailableError";
              throw error;
            }
            if (!cancelled && !editor.isDestroyed) {
              noteCache.set(noteId, fullNote.content, fullNote.updated_at, fullNote.title, 0, false);
              const applied = await loadAndApplyDoc(fullNote.content, noteId, 0);
              if (applied) {
                noteCache.persistActiveToLocalStorage(noteId, fullNote.content, fullNote.updated_at, false);
                const { content: _body, ...summary } = fullNote;
                onDocumentLoadedRef.current?.(summary);
              }
            }
          } catch (err) {
            console.error("Failed to load note from SQLite:", err);
            if (!cancelled && prevId) onSwitchFailedRef.current?.(prevId, err instanceof Error && err.name === "NoteUnavailableError" ? err : new Error("Failed to load note"));
          }
        }
      } catch (error) {
        console.error("Could not apply note document", error);
        if (!cancelled && prevId) onSwitchFailedRef.current?.(prevId, new Error("Failed to load note"));
      } finally {
        if (!cancelled && editor && !editor.isDestroyed) {
          if (noteId) {
            onInitialDocumentSettledRef.current?.(noteId, currentNoteIdRef.current === noteId);
          }
          editor.setEditable(Boolean(currentNoteIdRef.current) && !readOnlyRef.current, false);
          if (currentNoteIdRef.current === noteId && editor.isEditable) {
            const active = document.activeElement;
            if (!active || active === document.body || active === editor.view.dom) {
              editor.commands.focus("end", { scrollIntoView: false });
            }
          }
        }
        if ((import.meta as any).env?.DEV) {
          const switchDuration = performance.now() - switchStart;
          console.debug(
            `[performSwitch lock duration] ${switchDuration.toFixed(3)} ms (prevId=${prevId}, nextId=${noteId})`
          );
        }
      }
    };

    performSwitch();

    return () => {
      cancelled = true;
      if (halfOpenRetryTimerRef.current) {
        clearTimeout(halfOpenRetryTimerRef.current);
        halfOpenRetryTimerRef.current = null;
      }
      isHalfOpenAttemptRef.current = false;
    };
  }, [noteId, editor, saveNow, loadReadOnly, publishInstalledDocument]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !editor) return;

    let maxScroll = 0;
    let guardingEdge = false;
    const atTop = (top: number) => top <= 0;
    const atBottom = (top: number) => top >= maxScroll - 1;

    // WKWebView can still rubber-band a transparent window at its edges despite
    // overscroll-behavior. Intercept only outward vertical wheel input there.
    const guardEdge = (event: WheelEvent) => {
      const { deltaX, deltaY } = event;
      if (!event.cancelable || event.ctrlKey || deltaY === 0 ||
          Math.abs(deltaX) > Math.abs(deltaY)) return;

      const top = container.scrollTop;
      if (deltaY < 0 ? !atTop(top) : !atBottom(top)) return;

      for (let target = event.target instanceof Element ? event.target : null;
        target && target !== container; target = target.parentElement) {
        const remaining = target.scrollHeight - target.clientHeight;
        const canScroll = remaining > 0 &&
          (deltaY < 0 ? target.scrollTop > 0 : target.scrollTop < remaining - 1);
        if (canScroll && /^(auto|scroll|overlay)$/.test(getComputedStyle(target).overflowY)) return;
      }
      event.preventDefault();
    };

    const syncEdgeGuard = (top: number) => {
      const atEdge = atTop(top) || atBottom(top);
      if (atEdge === guardingEdge) return;
      // Removing a non-passive listener as auto-scroll starts stalls WebKit.
      // The guard already passes through all mid-document input. Let the next
      // ordinary scroll or resize detach it after the pointer gesture.
      if (!atEdge && (isBlockAutoScroll(container, top) || isBlockGestureActive())) return;
      guardingEdge = atEdge;
      if (atEdge) container.addEventListener("wheel", guardEdge, { passive: false });
      else container.removeEventListener("wheel", guardEdge);
    };

    const measureScrollRange = () => {
      maxScroll = container.scrollHeight - container.clientHeight;
      syncEdgeGuard(container.scrollTop);
    };

    const handleScroll = () => {
      const top = container.scrollTop;
      syncEdgeGuard(top);
      const activeNoteId = currentNoteIdRef.current;
      if (activeNoteId) noteCache.updateScrollTop(activeNoteId, top);
    };

    // The content frame includes editor zoom and spacing. Resize notifications
    // refresh the scroll range without reading document geometry on each scroll.
    const resize = new ResizeObserver(measureScrollRange);
    resize.observe(container);
    if (container.firstElementChild) resize.observe(container.firstElementChild);
    measureScrollRange();
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      resize.disconnect();
      container.removeEventListener("wheel", guardEdge);
      container.removeEventListener("scroll", handleScroll);
    };
  }, [editor]);

  // Register lightweight zero-overhead diagnostic metrics for memory profiling
  useEffect(() => {
    if (typeof window !== "undefined") {
      (window as any).__RAYNOTE_DIAGNOSTICS__ = {
        getCachedNotesCount: () => noteCache.size,
        getCachedBytes: () => noteCache.totalBytes,
        getEditorInstanceCount: () => (editorRef.current && !editorRef.current.isDestroyed ? 1 : 0),
        getMountedEditorDomCount: () => document.querySelectorAll(".tiptap").length,
        getMountedEditorChildrenCount: () => document.querySelector(".tiptap")?.childElementCount || 0,
        getMountedCodeBlocksCount: () => document.querySelectorAll(".code-block-wrapper").length,
      };
    }
    return () => {
      delete (window as any).__RAYNOTE_EDITOR__;
      delete (window as any).__RAYNOTE_DIAGNOSTICS__;
    };
  }, []);

  const selectionBoxRef = useRef<HTMLDivElement>(null);

  // Notion-style Block Drag & Auto-Scroll
  useBlockDrag({ editor, scrollContainerRef, rubberBandRef: selectionBoxRef });

  // Refocus on window activation without replacing the caret or selection.
  useEffect(() => {
    if (!editor) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const refocus = () => {
      if (editor.isDestroyed || !editor.isEditable || editor.isFocused) return;
      const active = document.activeElement;
      if (!active || active === document.body || active === editor.view.dom) {
        editor.commands.focus(undefined, { scrollIntoView: false });
      }
    };

    window.addEventListener("focus", refocus);
    getCurrentWindow().listen("app-focused", refocus).then(stop => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("focus", refocus);
    };
  }, [editor]);

  /**
   * Keystroke auto-focus restoration
   */
  useEffect(() => {
    if (!editor) return;
    let armedUntil = 0;
    const arm = () => {
      armedUntil = Date.now() + 1500;
    };

    window.addEventListener("focus", arm);
    let isCleanedUp = false;
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .listen("app-focused", arm)
      .then((fn) => {
        if (isCleanedUp) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => { });

    const onKeyDown = (e: KeyboardEvent) => {
      if (Date.now() > armedUntil) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return;
      const a = document.activeElement;
      if (a && a !== document.body) return;
      if (!editor.isDestroyed && editor.isEditable && !editor.isFocused) {
        editor.view.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      isCleanedUp = true;
      window.removeEventListener("focus", arm);
      window.removeEventListener("keydown", onKeyDown, true);
      unlisten?.();
    };
  }, [editor]);

  /**
   * External Link click interceptor
   */
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handleLinkClick = (e: MouseEvent) => {
      const link = (e.target as HTMLElement).closest("a");
      if (!link) return;

      const href = link.getAttribute("href");
      if (!href || href === "#") return;

      e.preventDefault();
      e.stopPropagation();

      const isReadOnly = readOnlyRef.current || !editorRef.current?.isEditable;

      if (isReadOnly) {
        safeOpenUrl(href, { onNavigateNote: onNavigateToNoteRef.current });
        return;
      }

      // In edit mode without Cmd key: preview the link in the popover
      if (editorRef.current && !editorRef.current.isDestroyed) {
        const view = editorRef.current.view;
        let pos: number;
        try {
          pos = view.posAtDOM(link, 0);
        } catch {
          return;
        }
        const $pos = view.state.doc.resolve(pos);
        const linkType = view.state.schema.marks.link;
        const mark = linkType.isInSet($pos.nodeAfter?.marks ?? []);
        if (mark?.attrs.href !== href) return;
        const linkRange = getMarkRange($pos, linkType, mark.attrs);
        if (!linkRange) return;

        setLinkPopover({
          isOpen: true,
          mode: "preview",
          data: {
            text: view.state.doc.textBetween(linkRange.from, linkRange.to, " "),
            href,
            ...linkRange,
            anchorEl: link,
            isNew: false,
          },
        });
      }
    };

    container.addEventListener("click", handleLinkClick);
    return () => {
      container.removeEventListener("click", handleLinkClick);
    };
  }, []);

  /**
   * Flush uncommitted edits on component unmount to prevent data loss.
   */
  useEffect(() => {
    return () => {
      saveNow();
      if (scrollContainerRef.current && currentNoteIdRef.current) {
        noteCache.updateScrollTop(currentNoteIdRef.current, scrollContainerRef.current.scrollTop);
      }
    };
  }, []);

  // Register editor flush handler so exit and blur handlers can synchronously commit dirty state
  useEffect(() => {
    registerEditorFlush(async () => {
      await saveNow();
      if (isDirtyRef.current) {
        throw lastSaveErrorRef.current || new Error("Unsaved changes could not be persisted");
      }
    });
    registerEditorRecovery({
      getNoteId: () => currentNoteIdRef.current,
      read: id => currentNoteIdRef.current === id && editorRef.current && !editorRef.current.isDestroyed
        ? { content: JSON.stringify(editorRef.current.getJSON()) } : null,
      handoff: (sourceId, targetId, content, title) => {
        const live = editorRef.current;
        if (currentNoteIdRef.current !== sourceId || !live || live.isDestroyed) return true;
        if (JSON.stringify(live.getJSON()) !== content) return false;
        publishInstalledDocument(targetId);
        noteSwitchGenerationRef.current += 1;
        currentTitleRef.current = title;
        titleStore.setTitle(title);
        lastSavedDocRef.current = live.state.doc;
        isDirtyRef.current = false;
        saveAgainRef.current = false;
        lastSaveErrorRef.current = null;
        consecutiveSaveFailuresRef.current = 0;
        isHalfOpenAttemptRef.current = false;
        if (debounceTimer.current) { clearTimeout(debounceTimer.current); debounceTimer.current = null; }
        if (halfOpenRetryTimerRef.current) { clearTimeout(halfOpenRetryTimerRef.current); halfOpenRetryTimerRef.current = null; }
        saveStatusStore.setSaved();
        return true;
      },
    });
    registerEditorDiscard((id) => {
      if (currentNoteIdRef.current !== id) return;
      // Retire only this installed document. Trash restores reuse the same ID,
      // so persisting it as a discard flag would suppress future saves.
      currentNoteIdRef.current = null;
      noteSwitchGenerationRef.current += 1;
      editorRef.current?.setEditable(false, false);
      firstPendingChangeTimeRef.current = null;
      isDirtyRef.current = false;
      saveAgainRef.current = false;
      lastSaveErrorRef.current = null;
      consecutiveSaveFailuresRef.current = 0;
      isHalfOpenAttemptRef.current = false;
      saveStatusStore.reset();
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
      if (halfOpenRetryTimerRef.current) {
        clearTimeout(halfOpenRetryTimerRef.current);
        halfOpenRetryTimerRef.current = null;
      }
    });
    return () => {
      registerEditorFlush(null);
      registerEditorDiscard(null);
      registerEditorRecovery(null);
    };
  }, [saveNow, publishInstalledDocument]);

  // Flush pending update on window blur / defocus
  useEffect(() => {
    const handleBlur = () => {
      if (isDirtyRef.current) {
        if (debounceTimer.current) {
          clearTimeout(debounceTimer.current);
        }
        saveNow();
      }
    };
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("blur", handleBlur);
    };
  }, [saveNow]);

  const handleWrapperClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      // React portal events bubble through EditorContent even when the popup is in document.body.
      if (!target || !e.currentTarget.contains(target)) return;

      // Clicks inside .tiptap or its child elements are handled natively by ProseMirror
      if (target.closest(".tiptap")) return;
      if (target.closest(".floating-code-block-toolbar")) return;
      if (target.closest(".document-tick-slider")) return;

      // If a drag just concluded, ignore
      if (Date.now() - getLastDragEndTime() < 300) return;

      if (!editor || editor.isDestroyed) return;

      // Clear any active block selection
      editor.commands.clearBlockSelection?.();

      const tiptapDom = editor.view.dom as HTMLElement | null;
      const editorRect = tiptapDom?.getBoundingClientRect();

      if (editorRect) {
        // Clicks in top padding or above editor text -> focus at start
        if (e.clientY < editorRect.top + 60) {
          editor.chain().focus("start").run();
          return;
        }

        // Clicks strictly below editor content -> focus at end
        if (e.clientY > editorRect.bottom) {
          editor.chain().focus("end").run();
          return;
        }

        // Clicks in side margins -> place caret at corresponding line
        const clampedX = Math.max(
          editorRect.left + 10,
          Math.min(editorRect.right - 10, e.clientX)
        );
        const pos = editor.view.posAtCoords({ left: clampedX, top: e.clientY });
        if (pos) {
          editor.chain().focus().setTextSelection(pos.pos).run();
          return;
        }
      }

      editor.chain().focus("end").run();
    },
    [editor]
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();

      if (!editor || editor.isDestroyed) return;

      const target = e.target as HTMLElement | null;
      if (target?.closest(".find-bar") || target?.closest(".document-tick-slider")) {
        return;
      }

      const resolved = resolveContextMenuState(editor, { x: e.clientX, y: e.clientY });
      if (resolved) {
        setContextMenuState(resolved);
      }
    },
    [editor]
  );

  const toggleReadOnly = () => {
    if (!editor || editor.isDestroyed || currentNoteIdRef.current !== noteId ||
        (!editor.isEditable && !readOnlyRef.current)) return;
    const locked = !readOnlyRef.current;
    readOnlyRef.current = locked;
    setReadOnly(locked);
    onReadOnlyNoteChangeRef.current?.(locked ? noteId : null);
    editor.setEditable(!locked, false);
    try {
      const key = `raynote:read-only:${noteId}`;
      if (locked) localStorage.setItem(key, "true");
      else localStorage.removeItem(key);
    } catch (error) {
      console.error("Could not save the note's read-only setting", error);
    }
  };

  if (!editor) return null;

  return (
    <div className="editor-wrapper relative h-full flex flex-col min-h-0">
      <FindBar
        isOpen={Boolean(isFindOpen)}
        onClose={() => onCloseFind?.()}
        editor={editor}
        readOnly={readOnly}
      />
      <div
        ref={scrollContainerRef}
        data-scroll-container
        onClick={handleWrapperClick}
        onContextMenu={handleContextMenu}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden relative"
      >
        <div
          style={{ zoom: zoomLevel, "--editor-zoom": zoomLevel ?? 1 } as React.CSSProperties}
          className="editor-content-frame relative"
        >
          <SmoothCaret
            editor={editor}
            zoomLevel={zoomLevel}
            isFindOpen={Boolean(isFindOpen)}
          />
          <ImageFullscreenContext.Provider value={isFullscreen}>
            <EditorContent editor={editor} />
          </ImageFullscreenContext.Provider>
          {!readOnly && <FloatingCodeBlockToolbar
            editor={editor}
            scrollContainerRef={scrollContainerRef}
            zoomLevel={zoomLevel}
          />}
        </div>
        {showBlockControls && !readOnly && !contextMenuState && (
          <FullscreenBlockControls key={noteId} editor={editor} zoomLevel={zoomLevel} scrollContainerRef={scrollContainerRef}
            onMenu={(point) => setContextMenuState(resolveContextMenuState(editor, point))} />
        )}
        <div ref={selectionBoxRef} className="block-drag-overlay" aria-hidden="true"
          style={{ "--drag-zoom": zoomLevel ?? 1 } as React.CSSProperties}>
          <div className="block-drag-marquee" />
        </div>
      </div>
      <DocumentTickSlider scrollContainerRef={scrollContainerRef} />
      <div className="editor-status-footer">
        {installedDocument?.noteId === noteId && (
          <EditorCharCount key={installedDocument.revision} editor={editor} />
        )}
      </div>
      {!readOnly && <BottomToolbar editor={editor} />}
      <EditorContextMenu
        editor={editor}
        menuState={contextMenuState}
        readOnly={readOnly}
        onToggleReadOnly={toggleReadOnly}
        onClose={() => setContextMenuState(null)}
      />
      <LinkPopover
        editor={editor}
        isOpen={linkPopover.isOpen}
        mode={linkPopover.mode}
        linkData={linkPopover.data}
        onClose={closeLinkPopover}
        onNavigateNote={onNavigateToNoteRef.current}
        onSwitchToEdit={() => setLinkPopover((prev) => ({ ...prev, mode: "edit" }))}
      />
    </div>
  );
}
