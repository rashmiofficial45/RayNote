import { TableView } from "@tiptap/extension-table";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type ColumnResizingOptions,
  TableMap,
  cellAround,
  columnResizing,
  columnResizingPluginKey,
  updateColumnsOnResize,
} from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";

export class ResizableTableView extends TableView {
  update(node: ProseMirrorNode) {
    if (!super.update(node)) return false;

    // TipTap restores the minimum width on undo but can leave the fixed width in place.
    let column = 0;
    node.firstChild?.forEach(cell => {
      for (let span = 0; span < cell.attrs.colspan; span++, column++) {
        if (!cell.attrs.colwidth?.[span]) {
          const col = this.colgroup.children.item(column) as HTMLTableColElement | null;
          if (col?.style.width) col.style.removeProperty("width");
        }
      }
    });
    return true;
  }
}

function findHandle(view: EditorView, event: MouseEvent, handleWidth: number, lastColumnResizable: boolean) {
  const cell = (event.target as Element | null)?.closest?.("td, th");
  if (!cell || !view.dom.contains(cell)) return -1;

  const { left, right } = cell.getBoundingClientRect();
  const onLeft = Math.abs(event.clientX - left) <= handleWidth;
  if (!onLeft && Math.abs(event.clientX - right) > handleWidth) return -1;

  // The event already identifies the cell. WebKit's caret hit test at a zoomed
  // border can instead return an adjacent cell or a position outside the table.
  const $cell = cellAround(view.state.doc.resolve(view.posAtDOM(cell, 0)));
  if (!$cell?.nodeAfter) return -1;

  const table = $cell.node(-1);
  const map = TableMap.get(table);
  const start = $cell.start(-1);
  if (onLeft) {
    const index = map.map.indexOf($cell.pos - start);
    return index > 0 && index % map.width !== 0 ? start + map.map[index - 1] : -1;
  }

  const column = map.colCount($cell.pos - start) + $cell.nodeAfter.attrs.colspan - 1;
  return lastColumnResizable || column < map.width - 1 ? $cell.pos : -1;
}

function unzoomedColumnWidth(cell: HTMLTableCellElement, colspan: number, colwidth: number[] | null) {
  const savedWidth = colwidth?.[colspan - 1];
  if (savedWidth) return savedWidth;

  const fixedWidths = colwidth?.filter((width) => width > 0) ?? [];
  const fixedWidth = fixedWidths.reduce((sum, width) => sum + width, 0);
  return (cell.offsetWidth - fixedWidth) / (colspan - fixedWidths.length);
}

export function createTableColumnResizing(options: ColumnResizingOptions) {
  const { handleWidth = 5, cellMinWidth = 25, defaultCellMinWidth = 100, lastColumnResizable = true } = options;
  const plugin = columnResizing(options);
  const activeResizes = new WeakMap<EditorView, {
    doc: ProseMirrorNode;
    cancel: () => void;
    stop: () => void;
  }>();

  // Reuse ProseMirror's table node view, resize state and handle decorations.
  // Only the mouse handling needs to account for the editor's CSS zoom.
  const events = plugin.props.handleDOMEvents!;
  function setHandle(view: EditorView, handle: number) {
    if (columnResizingPluginKey.getState(view.state)?.activeHandle !== handle) {
      view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setHandle: handle }));
    }
  }

  events.mousemove = (view, event) => {
    if (view.editable && !activeResizes.has(view)) {
      setHandle(view, findHandle(view, event, handleWidth, lastColumnResizable));
    }
  };

  events.mousedown = (view, event) => {
    if (!view.editable || event.button !== 0 || activeResizes.has(view)) return false;

    // Presses can arrive without a prior mousemove over the handle.
    const handle = findHandle(view, event, handleWidth, lastColumnResizable);
    setHandle(view, handle);
    if (handle < 0) return false;

    const doc = view.state.doc;
    const $cell = doc.resolve(handle);
    const cellNode = $cell.nodeAfter!;
    const cell = view.nodeDOM(handle) as HTMLTableCellElement | null;
    const table = cell?.closest("table");
    const colgroup = table?.querySelector<HTMLTableColElement>(":scope > colgroup");
    const win = view.dom.ownerDocument.defaultView;
    if (!cell?.offsetWidth || !table || !colgroup || !win) return false;

    const scale = cell.getBoundingClientRect().width / cell.offsetWidth;
    if (scale <= 0) return false;

    const tableNode = $cell.node(-1);
    const map = TableMap.get(tableNode);
    const start = $cell.start(-1);
    const column = map.colCount(handle - start) + cellNode.attrs.colspan - 1;
    const startX = event.clientX;
    const startWidth = unzoomedColumnWidth(cell, cellNode.attrs.colspan, cellNode.attrs.colwidth);
    const listeners = new AbortController();

    function widthAt(clientX: number) {
      return Math.max(cellMinWidth, Math.round(startWidth + (clientX - startX) / scale));
    }

    function stop() {
      activeResizes.delete(view);
      listeners.abort();
    }

    function cancel() {
      stop();
      const currentHandle = columnResizingPluginKey.getState(view.state)?.activeHandle ?? -1;
      if (currentHandle >= 0 && table!.contains(view.nodeDOM(currentHandle))) {
        const currentTable = view.state.doc.resolve(currentHandle).node(-1);
        updateColumnsOnResize(currentTable, colgroup!, table!, defaultCellMinWidth);
      }
      setHandle(view, -1);
    }

    function finish(up: MouseEvent) {
      if (!view.editable || doc !== view.state.doc) return cancel();
      stop();
      const width = widthAt(up.clientX);
      const tr = view.state.tr.setMeta(columnResizingPluginKey, { setDragging: false });
      if (width !== Math.round(startWidth)) {
        let lastOffset = -1;
        for (let row = 0; row < map.height; row++) {
          const offset = map.map[row * map.width + column];
          if (offset === lastOffset) continue;
          lastOffset = offset;
          const { attrs } = tableNode.nodeAt(offset)!;
          const widths = attrs.colwidth?.slice() ?? Array<number>(attrs.colspan).fill(0);
          widths[column - map.colCount(offset)] = width;
          tr.setNodeMarkup(start + offset, null, { ...attrs, colwidth: widths });
        }
      }
      if (!tr.docChanged) updateColumnsOnResize(tableNode, colgroup!, table!, defaultCellMinWidth);
      view.dispatch(tr);
    }

    activeResizes.set(view, { doc, cancel, stop });
    const listenerOptions = { capture: true, signal: listeners.signal };
    win.addEventListener("mousemove", (move) => {
      // WKWebView can report the dragged button only through the legacy field.
      if ((move.buttons & 1) === 0 && move.which !== 1) return cancel();
      updateColumnsOnResize(tableNode, colgroup, table, defaultCellMinWidth, column, widthAt(move.clientX));
    }, listenerOptions);
    win.addEventListener("mouseup", finish, listenerOptions);
    win.addEventListener("blur", cancel, { signal: listeners.signal });
    view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: { startX, startWidth } }));
    event.preventDefault();
    return true;
  };

  plugin.spec.view = (view) => ({
    update() {
      const resize = activeResizes.get(view);
      if (resize && (resize.doc !== view.state.doc || !view.editable)) resize.cancel();
    },
    destroy() { activeResizes.get(view)?.stop(); },
  });

  return plugin;
}
