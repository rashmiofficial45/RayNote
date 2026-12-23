import { Plugin, TextSelection, type Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

// The code scroller uses unzoomed CSS units, whereas coordsAtPos returns
// screen pixels. Correct the horizontal axis before ProseMirror reveals the
// selection vertically in the normal note viewport.
export function revealCodeColumn(view: EditorView) {
  const { $head } = view.state.selection;
  if ($head.parent.type.name !== "codeBlock" || !view.hasFocus()) return;
  const block = view.nodeDOM($head.before()) as HTMLElement | null;
  const pre = block?.tagName === "PRE" ? block : block?.querySelector("pre");
  if (!pre || pre.scrollWidth <= pre.clientWidth) return;
  const rect = pre.getBoundingClientRect();
  if (!rect.width || !pre.offsetWidth) return;
  const zoom = rect.width / pre.offsetWidth;
  const caret = view.coordsAtPos($head.pos, 1);
  const offset = (caret.left - rect.left) / zoom;
  const inset = Math.min(14, pre.clientWidth / 4);
  if (offset < inset) pre.scrollLeft += offset - inset;
  else if (offset > pre.clientWidth - inset) pre.scrollLeft += offset - pre.clientWidth + inset;
}

// Keep in sync with the two-space tab stops on .tiptap pre code.
const nextColumn = (column: number, char: string) =>
  column + (char === "\t" ? 2 - column % 2 : 1);

function lineStart(text: string, offset: number) {
  return offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
}

// Code lines never soft-wrap. Moving by their offsets avoids asking WebKit
// to measure the rectangles of every syntax token above the caret.
export function codeBlockNavigation() {
  // A new selection from typing, a pointer or Undo resets the desired column.
  // Weak keys avoid retaining an old selection's entire document.
  const columns = new WeakMap<Selection, number>();
  return new Plugin({
    props: {
      handleDOMEvents: {
        mousedown(view) {
          columns.delete(view.state.selection);
          return false;
        },
      },
      handleKeyDown(view, event) {
        const down = event.key === "ArrowDown";
        if ((!down && event.key !== "ArrowUp") || event.altKey || event.metaKey || event.ctrlKey ||
            event.isComposing || event.keyCode === 229 || view.composing || !view.editable) return false;

        const { state } = view;
        const { selection } = state;
        if (!(selection instanceof TextSelection) || (!selection.empty && !event.shiftKey)) return false;
        const { $head, $anchor } = selection;
        if ($head.parent.type.name !== "codeBlock" || !$head.sameParent($anchor)) return false;

        const text = $head.parent.textContent;
        const offset = $head.parentOffset;
        const start = lineStart(text, offset);
        const next = text.indexOf("\n", offset);
        // Leave the existing block exit commands and cross-block selection intact.
        if (down ? next < 0 : start === 0) return false;
        const target = down ? next + 1 : lineStart(text, start - 1);
        const end = down ? text.indexOf("\n", target) : start - 1;
        const line = text.slice(target, end < 0 ? text.length : end);
        const prefix = text.slice(start, offset);
        // Let WebKit resolve bidirectional text, graphemes and variable-width glyphs.
        if (/[^\t -~]/.test(prefix) || /[^\t -~]/.test(line)) return false;

        let column = columns.get(selection);
        if (column === undefined) {
          column = 0;
          for (const char of prefix) column = nextColumn(column, char);
        }
        let index = 0;
        for (let x = 0; index < line.length && x < column; index++) {
          x = nextColumn(x, line[index]);
        }
        const head = $head.start() + target + index;
        const moved = TextSelection.create(state.doc, event.shiftKey ? selection.anchor : head, head);
        columns.set(moved, column);
        view.dispatch(state.tr.setSelection(moved).scrollIntoView());
        return true;
      },
    },
  });
}
