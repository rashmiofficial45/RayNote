import { useEffect, useRef } from "react";
import type { Editor } from "@tiptap/react";
import {
  blockSelectionPluginKey,
  getCachedAllBlocks,
  getBlockDom,
  setLastDragEndTime,
} from "./BlockSelection";
import { calculateAutoScrollSpeed, scrollBlockBy } from "./useAutoScroll";

export const HIT_TOLERANCE_PX = 0;

export interface ContentRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface CachedBlockRect {
  index: number;
  pos: number;
  nodeSize: number;
  docTop: number;
  docBottom: number;
  docLeft: number;
  docRight: number;
  contentRects?: ContentRect[];
}

type MeasuredBlock = CachedBlockRect & { previewRect: ContentRect };

/**
 * Computes the real content rectangles for a block DOM element in container coordinates.
 * Most blocks use the bounds already measured by the drag. For a wrapped
 * code block or table, use its visible content instead of the outer wrapper.
 */
export function getBlockContentRects(
  dom: HTMLElement,
  containerRect: DOMRect,
  scrollTop: number,
  blockRect?: DOMRect
): ContentRect[] {
  const content = dom.tagName === "DIV" && dom.childElementCount
    ? dom.querySelector("pre:not([hidden]), table")
    : null;
  const r = content?.getBoundingClientRect() ?? blockRect ?? dom.getBoundingClientRect();
  return [
    {
      left: r.left - containerRect.left,
      right: r.right - containerRect.left,
      top: r.top - containerRect.top + scrollTop,
      bottom: r.bottom - containerRect.top + scrollTop,
    },
  ];
}

/**
 * Checks if two 2D rectangles intersect with the given tolerance.
 */
export function rectsIntersect(
  minX1: number,
  maxX1: number,
  minY1: number,
  maxY1: number,
  minX2: number,
  maxX2: number,
  minY2: number,
  maxY2: number,
  tolerance: number = HIT_TOLERANCE_PX
): boolean {
  return (
    Math.max(minX1, minX2) <= Math.min(maxX1, maxX2) + tolerance &&
    Math.max(minY1, minY2) <= Math.min(maxY1, maxY2) + tolerance
  );
}

/**
 * Binary search to find which block contains docY in O(log n) time.
 * Falls back to closest block if docY is between blocks.
 */
export function findBlockIndexByDocY(
  cachedBlocks: CachedBlockRect[],
  docY: number,
  snapToNearest: boolean = false
): number {
  if (cachedBlocks.length === 0) return -1;

  for (let i = 0; i < cachedBlocks.length; i++) {
    const b = cachedBlocks[i];
    if (docY >= b.docTop && docY <= b.docBottom) {
      return i;
    }
  }

  if (!snapToNearest) return -1;

  if (docY <= cachedBlocks[0].docTop) return 0;
  if (docY >= cachedBlocks[cachedBlocks.length - 1].docBottom) return cachedBlocks.length - 1;

  let low = 0;
  let high = cachedBlocks.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const b = cachedBlocks[mid];
    if (docY >= b.docTop && docY <= b.docBottom) return mid;
    if (docY < b.docTop) high = mid - 1;
    else low = mid + 1;
  }
  return Math.max(0, Math.min(cachedBlocks.length - 1, low));
}

/**
 * Finds the range of blocks that intersect the selection rectangle.
 * Intersects with the REAL content rects of each block (not full-width block container)
 * so that rubber-band rectangles in empty margins select nothing.
 */
export function getIntersectingBlockIndices(
  cachedBlocks: CachedBlockRect[],
  minDocY: number,
  maxDocY: number,
  minDocX?: number,
  maxDocX?: number,
  _isGutterDrag?: boolean
): { minIdx: number; maxIdx: number; selectedIndices: number[] } | null {
  if (cachedBlocks.length === 0) return null;

  const selectedIndices: number[] = [];
  const isPointHit = Math.abs(maxDocY - minDocY) < 1;

  for (let i = 0; i < cachedBlocks.length; i++) {
    const b = cachedBlocks[i];
    const bHeight = b.docBottom - b.docTop;

    let yHits = false;
    if (isPointHit) {
      yHits = minDocY >= b.docTop && minDocY <= b.docBottom;
    } else {
      const vThreshold = Math.min(8, Math.max(2, bHeight * 0.25));
      yHits = maxDocY >= b.docTop + vThreshold && minDocY <= b.docBottom;
    }

    if (!yHits) continue;

    // Horizontal check against REAL content rects
    if (minDocX !== undefined && maxDocX !== undefined) {
      let xHits = false;
      if (b.contentRects && b.contentRects.length > 0) {
        for (const cr of b.contentRects) {
          if (
            rectsIntersect(
              minDocX,
              maxDocX,
              minDocY,
              maxDocY,
              cr.left,
              cr.right,
              cr.top,
              cr.bottom,
              HIT_TOLERANCE_PX
            )
          ) {
            xHits = true;
            break;
          }
        }
      } else {
        // Fallback for tests or blocks without contentRects
        xHits = maxDocX >= b.docLeft + HIT_TOLERANCE_PX && minDocX <= b.docRight - HIT_TOLERANCE_PX;
      }

      if (!xHits) continue;
    }

    selectedIndices.push(i);
  }

  if (selectedIndices.length === 0) return null;

  return {
    minIdx: selectedIndices[0],
    maxIdx: selectedIndices[selectedIndices.length - 1],
    selectedIndices,
  };
}

export interface UseBlockDragProps {
  editor: Editor | null;
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  rubberBandRef: React.RefObject<HTMLDivElement | null>;
}

export function useBlockDrag({
  editor,
  scrollContainerRef,
  rubberBandRef,
}: UseBlockDragProps) {
  const dragRef = useRef({
    isDragging: false,
    pointerId: -1,
    capturedEl: null as HTMLElement | null,
    startRelX: 0,
    startDocY: 0,
    currentPointerX: 0,
    currentPointerY: 0,
    cachedBlocks: new Map<number, MeasuredBlock>(),
    sourceDoc: null as Editor["state"]["doc"] | null,
    zoom: 1,
    selectedPositions: [] as number[],
    hasMoved: false,
    isAboveFirstBlock: false,
    isBelowLastBlock: false,
    isLeftMargin: false,
    isRightMargin: false,
    isEmptyBlock: false,
    isBeyondText: false,
    rafId: null as number | null,
  });

  useEffect(() => {
    if (!editor || !scrollContainerRef.current) return;

    const scrollContainer = scrollContainerRef.current;

    // Read the search path and only the blocks touched by this gesture.
    // Positions are relative to the document, so scrolling keeps the cache valid.
    const measureBlocks = (bounds: DOMRect, scrollTop: number, top: number, bottom: number) => {
      const { view } = editor;
      const { doc } = view.state;
      const blocks = getCachedAllBlocks(doc);
      const { cachedBlocks, zoom } = dragRef.current;
      const children = view.dom.children;
      const flat = children.length === doc.childCount && blocks.length === doc.childCount;
      const read = (i: number) => {
        const cached = cachedBlocks.get(i);
        if (cached) return cached;
        const block = blocks[i];
        const child = flat && block.node === doc.child(i) ? children[i] : null;
        const dom = child instanceof HTMLElement && child.tagName === "P" && block.node.type.name === "paragraph"
          ? child : getBlockDom(view, block.pos);
        if (!dom) return null;
        const rect = dom.getBoundingClientRect();
        const contentRects = getBlockContentRects(dom, bounds, scrollTop, rect);
        // List markers sit outside an LI's border box. Include them in both
        // hit testing and the temporary highlight, just like the final decoration.
        const item = dom.tagName === "LI" ? dom : dom.closest("li");
        const list = item?.parentElement;
        if (list?.matches("ul, ol")) {
          contentRects[0].left = list.getBoundingClientRect().left - bounds.left;
        }
        const image = dom.classList.contains("notefast-image-block")
          ? dom.querySelector(".image-node-box")?.getBoundingClientRect() : null;
        const measured: MeasuredBlock = {
          index: i, pos: block.pos, nodeSize: block.nodeSize,
          docTop: rect.top - bounds.top + scrollTop,
          docBottom: rect.bottom - bounds.top + scrollTop,
          docLeft: rect.left - bounds.left,
          docRight: rect.right - bounds.left,
          contentRects,
          previewRect: image ? {
            top: image.top - bounds.top + scrollTop - 2 * zoom,
            bottom: image.bottom - bounds.top + scrollTop + 2 * zoom,
            left: image.left - bounds.left,
            right: image.right - bounds.left,
          } : contentRects[0],
        };
        cachedBlocks.set(i, measured);
        return measured;
      };
      let low = 0;
      let high = blocks.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        const row = read(mid);
        if (!row) { low = 0; break; }
        if (row.docBottom < top) low = mid + 1;
        else high = mid;
      }
      const rows: MeasuredBlock[] = [];
      // Keep a neighbor on either side for nearest-line clicks in a gap.
      for (let i = Math.max(0, low - 1); i < blocks.length; i++) {
        const row = read(i);
        if (!row) continue;
        rows.push(row);
        if (row.docTop > bottom) break;
      }
      return rows;
    };

    // Keep live highlights outside the editable document. Repeatedly updating
    // ProseMirror decorations during auto-scroll forces WebKit to reflow text.
    const marks = new Map<number, HTMLElement>();
    const clearMarks = () => {
      for (const element of marks.values()) element.remove();
      marks.clear();
    };
    const previewSelection = (rows: MeasuredBlock[], box: HTMLElement, top: number, bottom: number) => {
      const inset = 8 * dragRef.current.zoom;
      const visible = new Set<number>();
      for (const row of rows) {
        const rect = row.previewRect;
        if (rect.bottom < top || rect.top > bottom) continue;
        visible.add(row.pos);
        if (marks.has(row.pos)) continue;
        const mark = document.createElement("div");
        mark.className = "block-drag-highlight";
        mark.style.transform = `translate3d(${rect.left - inset}px, ${rect.top}px, 0)`;
        mark.style.width = `${rect.right - rect.left + 2 * inset}px`;
        mark.style.height = `${Math.max(1, rect.bottom - rect.top)}px`;
        box.append(mark);
        marks.set(row.pos, mark);
      }
      for (const [pos, mark] of marks) {
        if (!visible.has(pos)) {
          mark.remove();
          marks.delete(pos);
        }
      }
    };

    const scheduleDrag = () => {
      const state = dragRef.current;
      if (state.isDragging && state.hasMoved && state.rafId === null) {
        state.rafId = requestAnimationFrame(() => {
          state.rafId = null;
          updateDrag(true);
        });
      }
    };

    const onResize = () => {
      dragRef.current.cachedBlocks.clear();
      clearMarks();
      if (dragRef.current.hasMoved) scheduleDrag();
    };

    // Suppress native text dragging without changing inherited user-select
    // for every element in a long note at drag start and release.
    const preventTextSelection = (event: Event) => event.preventDefault();

    const cleanupDrag = () => {
      const state = dragRef.current;
      if (!state.isDragging) return;

      state.isDragging = false;
      state.cachedBlocks.clear();
      state.sourceDoc = null;
      clearMarks();
      state.selectedPositions = [];

      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
      }

      if (state.capturedEl && state.pointerId !== -1) {
        try {
          state.capturedEl.releasePointerCapture(state.pointerId);
        } catch {
          // Ignore if pointer capture already lost
        }
        state.capturedEl = null;
        state.pointerId = -1;
      }

      // Hide rubber-band box
      const box = rubberBandRef.current;
      if (box) {
        box.style.display = "none";
      }

      document.body.classList.remove("is-block-dragging");
      scrollContainer.removeEventListener("selectstart", preventTextSelection);

      scrollContainer.removeEventListener("scroll", scheduleDrag);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("keydown", handleKeyDown, true);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        updateSelectedPositionsInView([]);
        cleanupDrag();
      } else if (dragRef.current.hasMoved && !["Shift", "Meta", "Control", "Alt"].includes(e.key)) {
        // Clipboard and editing shortcuts must see the current selection.
        handlePointerUp();
      }
    };

    const updateSelectedPositionsInView = (positions: number[]) => {
      if (!editor || editor.isDestroyed) return;

      const anchorPos = positions.length > 0 ? positions[0] : null;
      const headPos = positions.length > 0 ? positions[positions.length - 1] : null;

      const view = editor.view;
      const tr = view.state.tr.setMeta(blockSelectionPluginKey, {
        anchor: anchorPos,
        head: headPos,
        selectedPositions: positions,
      });

      view.dispatch(tr);
    };

    const updateDrag = (live: boolean) => {
      const state = dragRef.current;
      if (!state.isDragging || editor.isDestroyed) return;
      if (state.sourceDoc !== editor.view.state.doc) return cleanupDrag();
      const container = scrollContainerRef.current;
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      const curRelX = Math.max(0, Math.min(containerRect.width, state.currentPointerX - containerRect.left));
      if (live) {
        const speed = calculateAutoScrollSpeed(state.currentPointerY, container);
        if (speed !== 0 && scrollBlockBy(container, speed)) scheduleDrag();
      }
      const scrollTop = container.scrollTop;
      const currentDocY = Math.max(0, Math.min(containerRect.height, state.currentPointerY - containerRect.top)) + scrollTop;
      const minDocY = Math.min(state.startDocY, currentDocY);
      const maxDocY = Math.max(state.startDocY, currentDocY);
      const minDocX = Math.min(state.startRelX, curRelX);
      const maxDocX = Math.max(state.startRelX, curRelX);
      // While moving, only visible rows need a preview. Resolve the complete
      // range once on release, including rows scrolled out of the viewport.
      const rows = live
        ? measureBlocks(containerRect, scrollTop, Math.max(minDocY, scrollTop), Math.min(maxDocY, scrollTop + containerRect.height))
        : measureBlocks(containerRect, scrollTop, minDocY, maxDocY);
      const hit = getIntersectingBlockIndices(rows, minDocY, maxDocY, minDocX, maxDocX);
      const selected = hit ? hit.selectedIndices.map(i => rows[i]) : [];
      if (!live) {
        state.selectedPositions = selected.map(row => row.pos);
        return;
      }

      const box = rubberBandRef.current;
      if (box) {
        box.style.display = "block";
        const marquee = box.firstElementChild as HTMLElement | null;
        if (marquee) {
          marquee.style.transform = `translate3d(${minDocX}px, ${minDocY}px, 0)`;
          marquee.style.width = `${maxDocX - minDocX}px`;
          marquee.style.height = `${maxDocY - minDocY}px`;
        }
        previewSelection(selected, box, scrollTop, scrollTop + containerRect.height);
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const state = dragRef.current;
      if (!state.isDragging || (e.pointerId != null && e.pointerId !== state.pointerId)) return;

      if (e.buttons !== 1) {
        handlePointerUp();
        return;
      }

      // Momentum scrolling can move the document under a stationary click.
      // Cross the threshold in screen coordinates before following scroll.
      if (!state.hasMoved && Math.abs(e.clientX - state.currentPointerX) <= 3 &&
          Math.abs(e.clientY - state.currentPointerY) <= 3) return;
      if (!state.hasMoved && blockSelectionPluginKey.getState(editor.view.state)?.selectedPositions.length) {
        updateSelectedPositionsInView([]);
      }
      state.hasMoved = true;
      state.currentPointerX = e.clientX;
      state.currentPointerY = e.clientY;
      scheduleDrag();
    };

    const handlePointerCancel = (event: PointerEvent) => {
      if (event.pointerId == null || event.pointerId === dragRef.current.pointerId) cleanupDrag();
    };

    const handlePointerUp = (event?: PointerEvent) => {
      const state = dragRef.current;
      if (event?.pointerId != null && event.pointerId !== state.pointerId) return;
      if (editor.isDestroyed || state.sourceDoc !== editor.view.state.doc) return cleanupDrag();
      if (state.hasMoved && event?.pointerId != null) {
        state.currentPointerX = event.clientX;
        state.currentPointerY = event.clientY;
      }
      if (state.isDragging) {
        // Pointer-up can arrive before the pending movement frame.
        if (state.hasMoved) updateDrag(false);
        if (!state.hasMoved) {
          // Always clear block selection when clicking without dragging
          updateSelectedPositionsInView([]);

          // Click in empty space without dragging
          if (state.isAboveFirstBlock) {
            // Clicked in top padding or above the first line -> place caret at start of note
            editor.chain().focus("start").run();
          } else if (state.isBelowLastBlock) {
            // Click below the last line -> put caret at the end of the note
            editor.chain().focus("end").run();
          } else {
            // Margin, empty block, or beyond text -> place caret at closest position on that line
            const clickPos = editor.view.posAtCoords({
              left: state.currentPointerX,
              top: state.currentPointerY,
            });
            if (clickPos) {
              editor.commands.setTextSelection(clickPos.pos);
            } else {
              const rows = measureBlocks(scrollContainer.getBoundingClientRect(), scrollContainer.scrollTop, state.startDocY, state.startDocY);
              const blockIdx = findBlockIndexByDocY(rows, state.startDocY, true);
              if (blockIdx >= 0 && blockIdx < rows.length) {
                const b = rows[blockIdx];
                const targetPos = state.isRightMargin || state.isBeyondText
                  ? Math.max(b.pos, b.pos + b.nodeSize - 1)
                  : Math.min(editor.state.doc.content.size, b.pos + 1);
                editor.commands.setTextSelection(targetPos);
              }
            }
            editor.view.focus();
          }
        } else {
          updateSelectedPositionsInView(state.selectedPositions);
          setLastDragEndTime(Date.now());
          if (state.selectedPositions.length) editor.view.focus();
        }
      }
      cleanupDrag();
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || dragRef.current.isDragging) return; // Only primary mouse button

      const target = e.target as HTMLElement | null;
      if (!target) return;

      // Ignore task checkbox clicks so checkboxes toggle normally
      if (
        target.tagName === "INPUT" ||
        target.closest('input[type="checkbox"]') ||
        target.closest("label")
      ) {
        return;
      }

      // Ignore clicks on resize handles, titlebar drag regions, toolbars, tick sliders
      if (
        target.closest("[data-resize-handle]") ||
        target.closest(".tiptap table") ||
        target.closest("[data-tauri-drag-region]") ||
        target.closest(".floating-code-block-toolbar, .mermaid-controls") ||
        target.closest(".document-tick-slider")
      ) {
        return;
      }

      // Ignore Shift+Click and ⌘+Click (handled in editor plugin)
      if (e.shiftKey || e.metaKey || e.ctrlKey) {
        return;
      }

      const view = editor.view;
      const tiptapDom = view.dom;
      const editorRect = tiptapDom.getBoundingClientRect();
      const style = window.getComputedStyle(tiptapDom);
      // Computed paddings are local CSS pixels. Pointer events and DOMRects
      // are in viewport pixels, including the editor frame's CSS zoom.
      const scale = editorRect.width / tiptapDom.offsetWidth;
      const zoom = Number.isFinite(scale) && scale > 0 ? scale : 1;
      const paddingLeft = (parseFloat(style.paddingLeft) || 40) * zoom;
      const paddingRight = (parseFloat(style.paddingRight) || 40) * zoom;

      // The text column: horizontal area where the editor renders text
      const textColumnLeft = editorRect.left + paddingLeft;
      const textColumnRight = editorRect.right - paddingRight;

      // Find top of first block and bottom of last block
      let firstBlockTop = editorRect.top;
      let lastBlockBottom = editorRect.top;
      const children = tiptapDom.children;
      if (children.length > 0) {
        for (let i = 0; i < children.length; i++) {
          const child = children[i] as HTMLElement;
          if (child && child.offsetHeight > 0) {
            firstBlockTop = child.getBoundingClientRect().top;
            break;
          }
        }
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i] as HTMLElement;
          if (child && child.offsetHeight > 0) {
            lastBlockBottom = child.getBoundingClientRect().bottom;
            break;
          }
        }
      }

      const isLeftMargin = e.clientX < textColumnLeft;
      const isRightMargin = e.clientX > textColumnRight;
      const isAboveFirstBlock = e.clientY < firstBlockTop;
      const isBelowLastBlock = e.clientY > lastBlockBottom;

      const blockEl = target.closest("p, li, h1, h2, h3, blockquote, pre");
      const isEmptyBlock = Boolean(
        target === tiptapDom ||
        target.classList.contains("is-empty") ||
        target.closest(".is-empty") ||
        (blockEl && (!blockEl.textContent || blockEl.textContent.trim() === ""))
      );

      let isBeyondText = false;
      if (!isEmptyBlock && blockEl) {
        try {
          const range = document.createRange();
          range.selectNodeContents(blockEl);
          const rects = range.getClientRects();
          let textRight = -1;
          for (let i = 0; i < rects.length; i++) {
            if (rects[i].right > textRight) {
              textRight = rects[i].right;
            }
          }
          if (textRight > 0 && e.clientX > textRight + 8) {
            isBeyondText = true;
          }
        } catch {
          // Ignore
        }
      }

      const isInEmptyArea =
        isLeftMargin ||
        isRightMargin ||
        isAboveFirstBlock ||
        isBelowLastBlock ||
        isEmptyBlock ||
        isBeyondText;

      // Pointer starts inside text column on actual text -> default ProseMirror selection.
      // Do NOT start block selection, do NOT call preventDefault!
      if (!isInEmptyArea) {
        return;
      }

      // Pointer starts in empty area -> rubber-band block selection!
      e.preventDefault();

      const container = scrollContainerRef.current;
      if (!container) return;

      const containerRect = container.getBoundingClientRect();
      const scrollTop = container.scrollTop;
      const startDocY = e.clientY - containerRect.top + scrollTop;
      const startRelX = e.clientX - containerRect.left;

      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // Fallback
      }

      document.body.classList.add("is-block-dragging");
      scrollContainer.addEventListener("selectstart", preventTextSelection);

      const state = dragRef.current;
      state.isDragging = true;
      state.pointerId = e.pointerId;
      state.capturedEl = target;
      state.startRelX = startRelX;
      state.startDocY = startDocY;
      state.currentPointerX = e.clientX;
      state.currentPointerY = e.clientY;
      state.cachedBlocks.clear();
      state.sourceDoc = view.state.doc;
      state.zoom = zoom;
      state.selectedPositions = [];
      state.hasMoved = false;
      state.isAboveFirstBlock = isAboveFirstBlock;
      state.isBelowLastBlock = isBelowLastBlock;
      state.isLeftMargin = isLeftMargin;
      state.isRightMargin = isRightMargin;
      state.isEmptyBlock = isEmptyBlock;
      state.isBeyondText = isBeyondText;

      scrollContainer.addEventListener("scroll", scheduleDrag, { passive: true });
      window.addEventListener("resize", onResize, { passive: true });
      window.addEventListener("pointermove", handlePointerMove, { passive: true });
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("keydown", handleKeyDown, true);
    };

    const handleWindowBlur = () => {
      cleanupDrag();
    };

    const handleVisibilityOrHide = () => {
      cleanupDrag();
    };

    scrollContainer.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityOrHide);
    window.addEventListener("panel-will-hide" as any, handleVisibilityOrHide);

    return () => {
      scrollContainer.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityOrHide);
      window.removeEventListener("panel-will-hide" as any, handleVisibilityOrHide);
      cleanupDrag();
    };
  }, [editor, scrollContainerRef, rubberBandRef]);
}
