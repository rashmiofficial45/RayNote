import type { Node } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { DecorationSet, type Decoration, type EditorView } from "@tiptap/pm/view";

// Non-wrapping code has one visual row per newline. Keep complete tokens in
// plugin state (including multi-line strings), but avoid thousands of live
// spans in WebKit's editable DOM. The text itself stays completely mounted.
const BUFFER = 12;
type BlockWindow = { pos: number; end: number; lines: number[]; first: number; last: number };

export function codeHighlightViewport() {
  const indices = new WeakMap<Node, Map<number, number[]>>();
  let windows: BlockWindow[] = [];
  let source: DecorationSet | undefined;
  let painted: DecorationSet | undefined;
  let container: HTMLElement | null = null;
  let frame = 0;

  // Carry only unchanged large blocks across a transaction. The highlighter
  // already visits changed blocks, so this never scans unrelated paragraphs.
  function remap(tr: Transaction) {
    const existing = indices.get(tr.before);
    indices.delete(tr.doc);
    existing?.forEach((lines, pos) => {
      const next = tr.mapping.map(pos);
      if (tr.doc.nodeAt(next) === tr.before.nodeAt(pos)) record(tr.doc, next, lines);
    });
  }

  function record(doc: Node, pos: number, lines: number[]) {
    let blocks = indices.get(doc);
    if (!blocks) {
      blocks = new Map();
      indices.set(doc, blocks);
    }
    blocks.set(pos, lines);
  }

  function index(doc: Node, pos: number, block: Node, count: number) {
    if (count < 1000) {
      indices.get(doc)?.delete(pos);
      return;
    }
    if (indices.get(doc)?.has(pos)) return;
    const text = block.textContent;
    const lines = [0];
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines.push(i + 1);
    if (lines.length >= 120) record(doc, pos, lines);
  }

  function decorations(doc: Node, all: DecorationSet, root?: HTMLElement) {
    const blocks = indices.get(doc);
    if (!blocks?.size) {
      if (windows.length) {
        windows = [];
        source = painted = undefined;
      }
      return all;
    }
    if (source !== all) {
      // A change above the block moves its position, while a change inside
      // the block replaces its line index. Preserve the viewport in both cases.
      const moved = new Map(windows.map(w => [w.lines, w]));
      const edited = new Map(windows.map(w => [w.pos, w]));
      windows = Array.from(blocks, ([pos, lines]) => {
        const old = moved.get(lines) ?? edited.get(pos);
        return {
          pos, end: pos + doc.nodeAt(pos)!.nodeSize, lines,
          first: old?.first ?? 0, last: old?.last ?? BUFFER * 3,
        };
      }).sort((a, b) => a.pos - b.pos);
      source = all;
      painted = undefined;
    }
    if (!container && !root?.closest("[data-scroll-container]")) return all;
    if (painted) return painted;
    const tokens: Decoration[] = [];
    function include(from: number, to: number) {
      if (from < to) for (const token of all.find(from, to)) tokens.push(token);
    }
    let start = 0;
    for (const { pos, end, lines, first, last } of windows) {
      include(start, pos);
      include(first < lines.length ? pos + 1 + lines[first] : end - 1,
        last < lines.length ? pos + lines[last] : end - 1);
      start = end;
    }
    include(start, doc.content.size);
    painted = DecorationSet.create(doc, tokens);
    return painted;
  }

  function attach(view: EditorView) {
    function measure() {
      frame = 0;
      if (!container || view.isDestroyed || view.composing) return;
      const viewport = container.getBoundingClientRect();
      let changed = false;
      for (const w of windows) {
        const bounds = (view.nodeDOM(w.pos) as HTMLElement | null)?.getBoundingClientRect();
        if (!bounds?.height || bounds.bottom < viewport.top || bounds.top > viewport.bottom) continue;
        // Measure in viewport pixels to account for the editor's CSS zoom.
        const row = bounds.height / w.lines.length;
        const first = Math.max(0, Math.floor((viewport.top - bounds.top) / row));
        const last = Math.min(w.lines.length, Math.ceil((viewport.bottom - bounds.top) / row));
        if ((w.first === 0 || first > w.first + 4) &&
            (w.last >= w.lines.length || last < w.last - 4)) continue;
        w.first = Math.max(0, first - BUFFER);
        w.last = Math.min(w.lines.length, last + BUFFER);
        changed = true;
      }
      if (changed || !painted) {
        painted = undefined;
        // Repaint decorations without changing the selection, history or note.
        view.updateState(view.state);
      }
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure);
    }
    let observer: ResizeObserver | undefined;
    let previous: DecorationSet | undefined;
    function detach() {
      container?.removeEventListener("scroll", schedule);
      view.dom.removeEventListener("compositionend", schedule);
      observer?.disconnect();
      observer = undefined;
      container = null;
      previous = undefined;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }
    function update() {
      const parent = windows.length ? view.dom.closest<HTMLElement>("[data-scroll-container]") : null;
      if (container && container !== parent) detach();
      if (!parent) return;
      if (!container) {
        container = parent;
        container.addEventListener("scroll", schedule, { passive: true });
        view.dom.addEventListener("compositionend", schedule);
        if (typeof ResizeObserver !== "undefined") observer = new ResizeObserver(schedule);
        observer?.observe(container);
        observer?.observe(view.dom);
      } else if (previous === source) return;
      previous = source;
      schedule();
    }
    update();
    return { update, destroy: detach };
  }

  return { remap, index, decorations, attach };
}
