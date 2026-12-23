import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "../lib/storage";
import { useEffect, useRef, useCallback, useState } from "react";
import { Editor } from "@tiptap/react";
import { blockSelectionPluginKey } from "../extensions/BlockSelection";
import { TextSelection } from "@tiptap/pm/state";

interface SmoothCaretProps {
  editor: Editor | null;
  zoomLevel?: number;
  isFindOpen?: boolean;
}

export interface CaretCoords {
  left: number;
  top: number;
  bottom: number;
  right?: number;
}

/** Preserve the browser's visual line affinity at wraps and inline boundaries. */
export function getSelectionCaretCoords(view: Editor["view"], from: number, side: number): CaretCoords {
  const selection = view.dom.ownerDocument.getSelection();
  if (selection?.isCollapsed && selection.rangeCount && selection.anchorNode &&
      view.dom.contains(selection.anchorNode)) {
    try {
      // Ignore a stale DOM selection while ProseMirror is updating its selection.
      if (view.posAtDOM(selection.anchorNode, selection.anchorOffset) === from) {
        const range = selection.getRangeAt(0);
        const rect = Array.from(range.getClientRects()).find(rect => rect.height > 0);
        if (rect) return rect;
      }
    } catch {
      // Empty blocks and transient node views may have no measurable DOM range.
    }
  }
  return view.coordsAtPos(from, side);
}

/** Match WebKit's text selection box, even when the editor uses CSS zoom.
 * Snap the edges in screen space before converting to the layer's units. */
export function measureCaretBox(
  coords: CaretCoords,
  origin: Pick<DOMRect, "left" | "top">,
  zoom: number,
  scale: number,
) {
  const snap = (value: number) => Math.round(value * scale) / scale;
  const top = snap(coords.top);
  const height = snap(coords.bottom) - top;
  const width = Math.max(1, snap(height / 12));
  return {
    x: (snap(coords.left - width / 2) - origin.left) / zoom,
    y: (top - origin.top) / zoom,
    height: height / zoom,
    width: width / zoom,
  };
}

function canDrawCaret(editor: Editor) {
  if (editor.isDestroyed || document.hidden || !editor.view.hasFocus() || editor.view.editable === false) return false;
  const { state } = editor;
  return state.selection instanceof TextSelection && state.selection.empty &&
    !blockSelectionPluginKey.getState(state)?.selectedPositions.length;
}

export function isInvalidCoords(coords: CaretCoords | null | undefined): boolean {
  if (!coords) return true;
  return coords.bottom <= coords.top || !Number.isFinite(coords.left + coords.top + coords.bottom);
}

export class SmoothCaretRetryController {
  public retryCount = 0;
  public readonly maxRetries = 3;

  public handleCoords(
    coords: CaretCoords | null | undefined,
    scheduleRetry: () => void
  ): boolean {
    if (isInvalidCoords(coords)) {
      if (this.retryCount < this.maxRetries) {
        this.retryCount++;
        scheduleRetry();
        return true;
      }
      return false; // Limit reached: cap to prevent CPU runaway
    }
    this.retryCount = 0;
    return true;
  }

  public reset(): void {
    this.retryCount = 0;
  }
}

export function SmoothCaret({
  editor,
  zoomLevel = 1.2,
  isFindOpen,
}: SmoothCaretProps) {
  const caretRef = useRef<HTMLDivElement>(null);
  const lastPosRef = useRef<{ x: number; y: number; height: number } | null>(null);
  const blinkTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMouseDownRef = useRef(false);
  const retryControllerRef = useRef(new SmoothCaretRetryController());
  const rafIdRef = useRef<number | null>(null);
  const pendingImmediateRef = useRef(false);

  const [isEnabled, setIsEnabled] = useState(() => {
    const saved = safeLocalStorageGetItem("notefast_smooth_caret");
    return saved === null ? true : saved === "true";
  });

  // Sync dataset attribute on document root so CSS can toggle native caret cleanly
  useEffect(() => {
    document.documentElement.dataset.smoothCaret = isEnabled ? "true" : "false";
    try {
      safeLocalStorageSetItem("notefast_smooth_caret", String(isEnabled));
    } catch {}
  }, [isEnabled]);

  // Listen to toggle events from Command Palette or shortcuts
  useEffect(() => {
    const handleToggle = (e: CustomEvent<{ enabled: boolean }>) => {
      setIsEnabled(e.detail.enabled);
    };
    window.addEventListener("notefast_toggle_smooth_caret" as any, handleToggle);
    return () => {
      window.removeEventListener("notefast_toggle_smooth_caret" as any, handleToggle);
    };
  }, []);

  const hideCaret = useCallback(() => {
    if (blinkTimeoutRef.current !== null) {
      clearTimeout(blinkTimeoutRef.current);
      blinkTimeoutRef.current = null;
    }
    const caret = caretRef.current;
    if (caret) {
      caret.style.opacity = "0";
      caret.classList.remove("is-blinking", "is-smooth");
    }
    lastPosRef.current = null;
    isMouseDownRef.current = false;
  }, []);

  /**
   * Executes layout reads (coordsAtPos, getBoundingClientRect) strictly inside
   * a single requestAnimationFrame after ProseMirror has completed its DOM update.
   */
  const renderCaretFrame = useCallback(() => {
    rafIdRef.current = null;
    const caret = caretRef.current;
    if (!editor || !caret || !isEnabled || !canDrawCaret(editor)) {
      hideCaret();
      return;
    }
    const { state, view } = editor;

    try {
      const { from, $from } = state.selection;
      const inCode = $from.parent?.type.name === "codeBlock";
      // After a newline WebKit can return an empty range, or the end of
      // the previous line. Measure the following glyph (or trailing BR).
      const lineStart = inCode && ($from.parentOffset === 0 ||
        $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset) === "\n");
      const coords = lineStart
        ? view.coordsAtPos(from, 1)
        : getSelectionCaretCoords(view, from, $from.parentOffset === 0 ? 1 : -1);
      const parent = caret.parentElement;
      if (!parent || !coords) return;

      // In WebKit, if DOM isn't laid out yet upon mounting, coords may be all zeros.
      // Cap retries to 3 frames (~25ms) to prevent infinite 100% CPU spinning.
      if (isInvalidCoords(coords)) {
        hideCaret();
        retryControllerRef.current.handleCoords(coords, () => {
          if (rafIdRef.current === null) {
            rafIdRef.current = requestAnimationFrame(renderCaretFrame);
          }
        });
        return;
      }
      retryControllerRef.current.reset();

      // The overlay is outside the horizontally scrolling <pre>. Don't paint
      // a caret over its border or the surrounding note when the user pans.
      if (inCode) {
        const block = view.nodeDOM($from.before()) as HTMLElement | null;
        const pre = block?.tagName === "PRE" ? block : block?.querySelector("pre");
        if (pre && pre.scrollWidth > pre.clientWidth) {
          const bounds = pre.getBoundingClientRect();
          if (coords.left < bounds.left || coords.left > bounds.right) {
            hideCaret();
            return;
          }
        }
      }
      const box = measureCaretBox(coords, parent.getBoundingClientRect(), zoomLevel || 1, window.devicePixelRatio || 1);
      const prev = lastPosRef.current;
      // Retarget the transition from the current rendered position while typing.
      // A wrap, paragraph break or click must never glide across intervening text.
      const glide = prev && !pendingImmediateRef.current && !isMouseDownRef.current &&
        !view.composing && Math.abs(box.y - prev.y) < 1 &&
        Math.abs(box.height - prev.height) < 1 && Math.abs(box.x - prev.x) <= box.height * 2;
      pendingImmediateRef.current = false;
      isMouseDownRef.current = false;
      lastPosRef.current = box;
      caret.classList.toggle("is-smooth", Boolean(glide));
      caret.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`;
      caret.style.height = `${box.height}px`;
      caret.style.width = `${box.width}px`;
      caret.style.opacity = "1";
      caret.classList.remove("is-blinking");

      if (blinkTimeoutRef.current !== null) clearTimeout(blinkTimeoutRef.current);
      blinkTimeoutRef.current = setTimeout(() => {
        blinkTimeoutRef.current = null;
        if (canDrawCaret(editor)) caret.classList.add("is-blinking");
      }, 500);
    } catch {
      // A node view may disappear between the transaction and this frame.
      hideCaret();
    }
  }, [editor, zoomLevel, isEnabled, hideCaret]);

  /**
   * Schedules a single rAF pass without reading layout inside transaction handlers.
   */
  const scheduleCaretUpdate = useCallback((immediate = false) => {
    if (!isEnabled || !editor || !caretRef.current) return;
    if (immediate) {
      pendingImmediateRef.current = true;
    }
    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(renderCaretFrame);
    }
  }, [editor, isEnabled, renderCaretFrame]);

  useEffect(() => {
    if (!editor || !isEnabled) {
      hideCaret();
      return;
    }

    const dom = editor.view?.dom;

    const handleMouseDown = () => {
      isMouseDownRef.current = true;
      if (caretRef.current) {
        caretRef.current.classList.remove("is-smooth");
      }
    };

    const handleComposition = () => {
      scheduleCaretUpdate(true);
    };

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && dom) {
      try {
        resizeObserver = new ResizeObserver(() => {
          scheduleCaretUpdate(true);
        });
        resizeObserver.observe(dom);
      } catch {}
    }

    const handleCodeScroll = (event: Event) => {
      if (event.target instanceof HTMLPreElement && editor.state.selection.$from.parent?.type.name === "codeBlock") {
        scheduleCaretUpdate(true);
      }
    };

    if (dom) {
      dom.addEventListener("scroll", handleCodeScroll, { capture: true, passive: true });
      dom.addEventListener("mousedown", handleMouseDown, { capture: true });
      dom.addEventListener("compositionstart", handleComposition);
      dom.addEventListener("compositionupdate", handleComposition);
      dom.addEventListener("compositionend", handleComposition);
      dom.addEventListener("load", handleComposition, { capture: true });
    }
    // Mouse selection may change its visual affinity without changing the PM offset.
    const handleSelectionChange = () => scheduleCaretUpdate(isMouseDownRef.current);
    dom?.ownerDocument.addEventListener("selectionchange", handleSelectionChange);
    // The main viewport already moves the overlay with the note.

    // Zero layout reads inside transaction handlers: only mark dirty & schedule 1 rAF
    const handleTransaction = () => {
      scheduleCaretUpdate(false);
    };

    const handleFocus = () => {
      retryControllerRef.current.reset();
      scheduleCaretUpdate(true);
    };

    const handleBlur = () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      hideCaret();
    };

    const handleRestartOnShow = () => {
      if (!document.hidden && editor && editor.view?.hasFocus()) {
        scheduleCaretUpdate(true);
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        handleBlur();
      } else {
        handleRestartOnShow();
      }
    };

    editor.on("transaction", handleTransaction);
    editor.on("selectionUpdate", handleTransaction);
    editor.on("focus", handleFocus);
    editor.on("blur", handleBlur);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("focus", handleRestartOnShow);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("panel-will-hide" as any, handleBlur);
    window.addEventListener("panel-did-show" as any, handleRestartOnShow);
    window.addEventListener("resize", handleFocus);

    // Initial position on mount
    scheduleCaretUpdate(true);

    return () => {
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch {}
      }
      if (dom) {
        dom.removeEventListener("scroll", handleCodeScroll, true);
        dom.removeEventListener("mousedown", handleMouseDown, { capture: true });
        dom.removeEventListener("compositionstart", handleComposition);
        dom.removeEventListener("compositionupdate", handleComposition);
        dom.removeEventListener("compositionend", handleComposition);
        dom.removeEventListener("load", handleComposition, { capture: true });
      }
      dom?.ownerDocument.removeEventListener("selectionchange", handleSelectionChange);
      editor.off("transaction", handleTransaction);
      editor.off("selectionUpdate", handleTransaction);
      editor.off("focus", handleFocus);
      editor.off("blur", handleBlur);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("focus", handleRestartOnShow);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("panel-will-hide" as any, handleBlur);
      window.removeEventListener("panel-did-show" as any, handleRestartOnShow);
      window.removeEventListener("resize", handleFocus);

      handleBlur();
    };
  }, [editor, scheduleCaretUpdate, isEnabled, hideCaret]);

  // Update on zoom change
  useEffect(() => {
    lastPosRef.current = null;
    scheduleCaretUpdate(true);
  }, [zoomLevel, scheduleCaretUpdate]);

  // Re-measure on find bar open/close
  useEffect(() => {
    scheduleCaretUpdate(true);
  }, [isFindOpen, scheduleCaretUpdate]);

  // Re-measure caret directly on font-family or font-size change
  useEffect(() => {
    let disposed = false;
    const handleFontChange = () => {
      if (disposed) return;
      lastPosRef.current = null;
      scheduleCaretUpdate(true);
    };

    window.addEventListener("notefast_font_changed", handleFontChange);
    document.fonts?.ready?.then(handleFontChange).catch(() => {});
    document.fonts?.addEventListener?.("loadingdone", handleFontChange);

    return () => {
      disposed = true;
      window.removeEventListener("notefast_font_changed", handleFontChange);
      document.fonts?.removeEventListener?.("loadingdone", handleFontChange);
    };
  }, [scheduleCaretUpdate]);

  return (
    <div className="notefast-smooth-caret-layer" aria-hidden="true">
      <div ref={caretRef} className="notefast-smooth-caret" />
    </div>
  );
}
