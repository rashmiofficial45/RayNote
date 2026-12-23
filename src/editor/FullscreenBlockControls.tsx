import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { GripVertical, Plus } from "lucide-react";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { blockSelectionPluginKey, getBlockDom, type BlockInfo } from "../extensions/BlockSelection";
import { scrollBlockBy } from "../extensions/useAutoScroll";
import { performHaptic } from "../lib/haptics";
import { getBlockSiblings, insertAdjacentBlock, isNoteTitle, moveBlockToBoundary } from "./fullscreenBlockActions";

interface Props {
  editor: Editor;
  zoomLevel?: number;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onMenu: (point: { x: number; y: number }) => void;
}

interface HoveredBlock extends BlockInfo {
  rect: DOMRect;
  element?: HTMLElement;
}

function firstLineCenter(element: HTMLElement, rect: DOMRect): number {
  const line = element.matches("li") ? element.querySelector(":scope > div > p, :scope > p") ?? element : element;
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode;
    const start = text.textContent?.search(/\S/) ?? -1;
    if (start < 0) continue;
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    const first = range.getBoundingClientRect();
    if (first.height > 0) return first.top + first.height / 2;
  }
  return rect.top + Math.min(rect.height, 28) / 2;
}

// Include the outside marker in the visual column of a list item. Its
// height is still the item's own, even in a multiline or nested list.
function blockRect(element: HTMLElement): DOMRect {
  const rect = element.getBoundingClientRect();
  if (element.tagName !== "LI" || !element.parentElement) return rect;
  const list = element.parentElement.getBoundingClientRect();
  return list.width && list.left < rect.left
    ? new DOMRect(list.left, rect.top, rect.right - list.left, rect.height) : rect;
}

interface DragState {
  block: HoveredBlock;
  doc: ProseMirrorNode;
  pointerId: number;
  startY: number;
  pointerY: number;
  pointerX: number;
  started: boolean;
  rows: BlockInfo[];
  rects: Map<number, DOMRect>;
  boundary: number | null;
}

// In a list gutter the pointer targets the list itself. Direct siblings are
// vertically ordered, so only measure the search path and the gap around Y.
function closestListItem(list: Element, y: number): HTMLElement | null {
  const items = list.querySelectorAll<HTMLElement>(":scope > li");
  if (!items.length) return null;
  let left = 0;
  let right = items.length - 1;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (items[mid].getBoundingClientRect().bottom < y) left = mid + 1;
    else right = mid;
  }
  const current = items[left];
  if (left > 0) {
    const top = current.getBoundingClientRect().top;
    const previous = items[left - 1];
    if (y < top && y - previous.getBoundingClientRect().bottom <= top - y) return previous;
  }
  return current;
}

function hoveredBlock(editor: Editor, target: Element, pointerY: number): HoveredBlock | null {
  const { view } = editor;
  const item: HTMLElement | null = target.matches("ol, ul")
    ? closestListItem(target, pointerY) : target.closest("li");
  let element: Element | null = item && view.dom.contains(item) ? item : target;
  if (element !== item || !item) {
    while (element && element.parentElement !== view.dom) element = element.parentElement;
  }
  if (!(element instanceof HTMLElement) || element === view.dom) return null;
  try {
    const { doc } = view.state;
    const position = doc.resolve(view.posAtDOM(element, 0));
    const depth = item && element === item
      ? Array.from({ length: position.depth }, (_, index) => position.depth - index)
        .find((level) => ["listItem", "taskItem"].includes(position.node(level).type.name))
      : 1;
    if (!depth || position.depth < depth) {
      // Leaf blocks such as dividers have no interior ProseMirror position.
      const pos = view.posAtDOM(element, 0);
      const node = doc.nodeAt(pos);
      return node && view.nodeDOM(pos) === element ? { pos, node, nodeSize: node.nodeSize, rect: blockRect(element), element } : null;
    }
    const node = position.node(depth);
    return { pos: position.before(depth), node, nodeSize: node.nodeSize, rect: blockRect(element), element };
  } catch {
    return null;
  }
}

export function FullscreenBlockControls({ editor, zoomLevel = 1, scrollContainerRef, onMenu }: Props) {
  const [hover, setHover] = useState<HoveredBlock | null>(null);
  const [lineCenter, setLineCenter] = useState<number | null>(null);
  const targetRef = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const hoverEdgeRef = useRef<number | undefined>(undefined);
  hoverEdgeRef.current = hover?.rect.left;
  const previewRef = useRef<HTMLDivElement>(null);
  const previewSizeRef = useRef({ width: 0, height: 0 });
  const controlsRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const frameRef = useRef(0);
  const suppressGripClick = useRef(false);

  const stopDrag = () => {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    if (controlsRef.current) delete controlsRef.current.dataset.blockReordering;
    if (dragRef.current?.started) setHover(null);
    dragRef.current = null;
    if (previewRef.current) {
      previewRef.current.hidden = true;
      previewRef.current.replaceChildren();
    }
    if (targetRef.current) targetRef.current.hidden = true;
    if (lineRef.current) lineRef.current.hidden = true;
  };

  useEffect(() => {
    const scroll = scrollContainerRef.current;
    if (!scroll) return;
    const onPointer = (event: PointerEvent) => {
      if (dragRef.current || !(event.target instanceof Element) || controlsRef.current?.contains(event.target)) return;
      if (event.buttons === 1) {
        setHover(null);
        return;
      }
      const block = editor.view.dom.contains(event.target) ? hoveredBlock(editor, event.target, event.clientY) : null;
      if (!block) {
        const bounds = controlsRef.current?.getBoundingClientRect();
        if (bounds && event.clientY >= bounds.top - 4 && event.clientY <= bounds.bottom + 4 &&
            event.clientX >= bounds.left - 4 && event.clientX <= (hoverEdgeRef.current ?? bounds.right) + 5) return;
      }
      setHover((previous) => previous?.node === block?.node && previous?.rect.top === block?.rect.top ? previous : block);
    };
    const onLeave = (event: PointerEvent) => {
      if (!dragRef.current && !(event.relatedTarget instanceof Node && controlsRef.current?.contains(event.relatedTarget))) {
        setHover(null);
      }
    };
    const onScroll = () => {
      if (!dragRef.current) setHover(null);
      else if (dragRef.current.started) scheduleDrop();
    };
    const onUpdate = () => {
      if (dragRef.current) stopDrag();
      setHover(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !dragRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      suppressGripClick.current = true;
      stopDrag();
    };
    scroll.addEventListener("pointermove", onPointer);
    scroll.addEventListener("pointerleave", onLeave);
    scroll.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onUpdate);
    window.addEventListener("blur", onUpdate);
    window.addEventListener("keydown", onKey, true);
    editor.on("update", onUpdate);
    return () => {
      scroll.removeEventListener("pointermove", onPointer);
      scroll.removeEventListener("pointerleave", onLeave);
      scroll.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onUpdate);
      window.removeEventListener("blur", onUpdate);
      window.removeEventListener("keydown", onKey, true);
      editor.off("update", onUpdate);
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      dragRef.current = null;
    };
  }, [editor, scrollContainerRef]);

  useLayoutEffect(() => {
    if (!hover?.element || !hover.element.isConnected) return;
    const rect = blockRect(hover.element);
    setLineCenter(firstLineCenter(hover.element, rect));
    if (rect.left !== hover.rect.left || rect.top !== hover.rect.top) {
      setHover({ ...hover, rect });
    }
  }, [hover, zoomLevel]);

  const openMenu = () => {
    if (!hover || isNoteTitle(hover) || editor.state.doc.nodeAt(hover.pos) !== hover.node) return;
    const tr = editor.state.tr.setMeta(blockSelectionPluginKey, {
      anchor: hover.pos, head: hover.pos, selectedPositions: [hover.pos],
    });
    editor.view.dispatch(tr);
    onMenu({ x: Math.max(8, hover.rect.left), y: hover.rect.top + 24 });
  };

  useEffect(() => {
    const onShortcut = (event: Event) => {
      if (!hover || dragRef.current) return;
      event.preventDefault();
      openMenu();
    };
    window.addEventListener("raynote-open-block-menu", onShortcut);
    return () => window.removeEventListener("raynote-open-block-menu", onShortcut);
  });

  const mountDragPreview = (block: HoveredBlock) => {
    const source = block.element;
    const preview = previewRef.current;
    if (!source || !preview) return;

    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute("id");
    clone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    clone.querySelectorAll("iframe, video, audio, object, embed").forEach((node) => node.remove());
    clone.style.setProperty("margin", "0", "important");

    const contents = document.createElement("div");
    contents.className = "tiptap fullscreen-block-preview-content";
    const fit = Math.min(1,
      Math.min(520, window.innerWidth * 0.64) / Math.max(1, block.rect.width),
      Math.min(460, window.innerHeight * 0.65) / Math.max(1, block.rect.height));
    contents.style.width = `${block.rect.width / zoomLevel}px`;
    contents.style.zoom = String(zoomLevel * fit);
    if (block.pos !== 0) contents.classList.add("is-body-preview");
    const list = source.parentElement;
    if (source.tagName === "LI" && list?.matches("ol, ul")) {
      const wrapper = list.cloneNode(false) as HTMLElement;
      wrapper.removeAttribute("id");
      if (wrapper instanceof HTMLOListElement) {
        const index = Array.prototype.indexOf.call(list.children, source);
        wrapper.start += index;
      }
      wrapper.append(clone);
      contents.append(wrapper);
    } else {
      contents.append(clone);
    }
    preview.replaceChildren(contents);
    preview.hidden = false;
    const { width, height } = preview.getBoundingClientRect();
    previewSizeRef.current = { width, height };
  };

  const positionDragPreview = (drag: DragState) => {
    const preview = previewRef.current;
    if (!preview || preview.hidden) return;
    const { width, height } = previewSizeRef.current;
    const inset = 8;
    const x = Math.max(inset, Math.min(drag.pointerX + 16, window.innerWidth - width - inset));
    const y = Math.max(inset, Math.min(drag.pointerY + 14, window.innerHeight - height - inset));
    preview.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  };

  // Pointer movement and scroll (including edge auto-scroll) drive the drag.
  // A stationary grip should not keep painting the same preview.
  const scheduleDrop = () => {
    if (frameRef.current) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      updateDrop();
    });
  };

  const updateDrop = (continueDrag = true) => {
    const drag = dragRef.current;
    const scroll = scrollContainerRef.current;
    if (!drag?.started || !scroll) return;
    const bounds = scroll.getBoundingClientRect();
    const edge = 56;
    if (continueDrag) {
      if (drag.pointerX >= bounds.left && drag.pointerX < bounds.right &&
          drag.pointerY >= bounds.top && drag.pointerY < bounds.bottom) {
        if (drag.pointerY < bounds.top + edge) scrollBlockBy(scroll, -Math.min(22, (bounds.top + edge - drag.pointerY) / 3));
        else if (drag.pointerY > bounds.bottom - edge) scrollBlockBy(scroll, Math.min(22, (drag.pointerY - bounds.bottom + edge) / 3));
      }
    }
    // Read only the siblings along the search path, in stable document
    // coordinates. The first row measured after scrolling uses the new offset.
    const scrollTop = scroll.scrollTop;
    const y = drag.pointerY + scrollTop;
    const rowAt = (index: number) => {
      const cached = drag.rects.get(index);
      if (cached) return cached;
      const dom = getBlockDom(editor.view, drag.rows[index].pos);
      if (!dom) return null;
      const rect = blockRect(dom);
      const absolute = new DOMRect(rect.left, rect.top + scrollTop, rect.width, rect.height);
      drag.rects.set(index, absolute);
      return absolute;
    };
    drag.boundary = null;
    const target = targetRef.current;
    const line = lineRef.current;
    const hideTarget = () => {
      if (target) target.hidden = true;
      if (line) line.hidden = true;
    };
    let left = 0;
    let right = drag.rows.length - 1;
    while (left < right) {
      const mid = (left + right) >> 1;
      const rect = rowAt(mid);
      if (!rect) return hideTarget();
      if (rect.bottom < y) left = mid + 1;
      else right = mid;
    }
    let rect = rowAt(left);
    if (!rect) return hideTarget();
    if (left && y < rect.top) {
      const previous = rowAt(left - 1);
      if (previous && y - previous.bottom <= rect.top - y) {
        left--;
        rect = previous;
      }
    }
    const row = drag.rows[left];
    const after = y >= rect.top + rect.height / 2;
    const boundary = row.pos + (after ? row.nodeSize : 0);
    if (continueDrag) positionDragPreview(drag);
    // Dropping back on the source or one of its own edges is a no-op.
    // Never redirect it to another row just to find a legal destination.
    if (boundary === drag.block.pos || boundary === drag.block.pos + drag.block.nodeSize ||
        (boundary === 0 && isNoteTitle(row))) return hideTarget();
    drag.boundary = boundary;
    if (!continueDrag || !target || !line) return;
    const top = Math.max(bounds.top, rect.top - scrollTop);
    const bottom = Math.min(bounds.bottom, rect.bottom - scrollTop);
    const edgeY = (after ? rect.bottom : rect.top) - scrollTop;
    const dropY = Math.max(bounds.top + 2, Math.min(bounds.bottom - 2, edgeY));
    target.hidden = line.hidden = false;
    target.style.width = line.style.width = rect.width + "px";
    target.style.height = Math.max(0, bottom - top) + "px";
    target.style.transform = `translate3d(${rect.left}px, ${top}px, 0)`;
    line.style.transform = `translate3d(${rect.left}px, ${dropY}px, 0) translateY(-50%)`;
  };

  const startGrip = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!hover || event.button !== 0 || dragRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    suppressGripClick.current = false;
    if (isNoteTitle(hover)) return;
    const doc = editor.state.doc;
    if (doc.nodeAt(hover.pos) !== hover.node) return;
    dragRef.current = {
      block: hover, doc, pointerId: event.pointerId, startY: event.clientY, pointerY: event.clientY, pointerX: event.clientX,
      started: false, rows: [], rects: new Map(), boundary: null,
    };
    if (controlsRef.current) controlsRef.current.dataset.blockReordering = "";
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  if (!hover || !editor.isEditable) return null;
  const bounds = scrollContainerRef.current?.getBoundingClientRect();
  const scale = Math.max(0.75, Math.min(zoomLevel, (hover.rect.left - 8) / 70));
  const height = 30 * scale;
  const isFramedBlock = hover.node.type.name === "codeBlock" || hover.node.type.name === "table";
  const anchorTop = isFramedBlock ? hover.rect.top : (lineCenter ?? hover.rect.top + height / 2) - height / 2;
  if (bounds && (anchorTop + height / 2 < bounds.top + 56 || anchorTop + height / 2 > bounds.bottom - 36)) return null;
  const top = Math.max(bounds?.top ?? 0, Math.min(
    anchorTop,
    (bounds?.bottom ?? window.innerHeight) - height,
  ));

  return createPortal(
    <>
      <div ref={controlsRef} className="fullscreen-block-controls" role="group" aria-label="Block controls"
        onClick={(event) => event.stopPropagation()}
        style={{ top, left: Math.max(4, hover.rect.left - (isNoteTitle(hover) ? 40 : 70) * scale - 2), fontSize: height }}
        onPointerLeave={(event) => {
          if (!dragRef.current && !(event.relatedTarget instanceof Node && scrollContainerRef.current?.contains(event.relatedTarget))) setHover(null);
        }}>
        <button type="button" aria-label="Add block below" title={isNoteTitle(hover) ? "Add block below" : "Click to add below · Option-click to add above"}
          onPointerDown={(event) => event.preventDefault()}
          onClick={(event) => insertAdjacentBlock(editor, hover, event.altKey)}>
          <Plus strokeWidth={2.1} aria-hidden="true" />
        </button>
        {!isNoteTitle(hover) && <button type="button" className="fullscreen-block-grip" aria-label="Block actions" title="Drag to move · Click or press ⌘/ for block actions"
          onPointerDown={startGrip}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            drag.pointerY = event.clientY;
            drag.pointerX = event.clientX;
            if (!drag.started && Math.abs(event.clientY - drag.startY) >= 4) {
              suppressGripClick.current = true;
              drag.rows = getBlockSiblings(drag.doc, drag.block.pos);
              if (drag.rows.length < 2) return;
              drag.started = true;
              if (controlsRef.current) controlsRef.current.dataset.blockReordering = "moving";
              mountDragPreview(drag.block);
            }
            if (drag.started) scheduleDrop();
          }}
          onPointerUp={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            if (drag.started) {
              drag.pointerY = event.clientY;
              updateDrop(false);
            }
            stopDrag();
            if (drag.started && drag.boundary !== null && drag.doc === editor.state.doc &&
                event.clientX >= 0 && event.clientX < window.innerWidth && event.clientY >= 0 && event.clientY < window.innerHeight) {
              const scroller = scrollContainerRef.current;
              const scrollTop = scroller?.scrollTop ?? 0;
              if (moveBlockToBoundary(editor, drag.block, drag.boundary)) {
                void performHaptic("alignment");
                // Restoring after layout cancels any scroll anchoring or caret reveal from the move.
                scroller?.scrollTo({ top: scrollTop, behavior: "instant" });
              }
            }
          }}
          onPointerCancel={event => { if (event.pointerId === dragRef.current?.pointerId) stopDrag(); }}
          onLostPointerCapture={event => { if (event.pointerId === dragRef.current?.pointerId) stopDrag(); }}
          onClick={() => {
            if (!suppressGripClick.current) openMenu();
            suppressGripClick.current = false;
          }}>
          <GripVertical strokeWidth={2.1} aria-hidden="true" />
        </button>}
      </div>
      <div ref={previewRef} className="fullscreen-block-drag-preview" hidden inert aria-hidden="true" />
      <div ref={targetRef} className="fullscreen-block-drop-target" hidden aria-hidden="true" />
      <div ref={lineRef} className="fullscreen-block-drop-line" hidden aria-hidden="true" />
    </>,
    document.body,
  );
}
