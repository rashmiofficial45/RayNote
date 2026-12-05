// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { columnResizingPluginKey } from "@tiptap/pm/tables";
import { getExtensions } from "../extensions";

describe("table column resizing", () => {
  it("installs the resize plugin when the editor starts read-only and becomes editable", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = new Editor({ element, extensions: getExtensions(), editable: false });
    editor.setEditable(true);
    expect(columnResizingPluginKey.getState(editor.state)).toBeDefined();
    editor.destroy();
    element.remove();
  });

  it.each([
    { buttons: 1, which: 0 },
    { buttons: 0, which: 1 },
  ])("resizes on the first press at 140% with buttons=$buttons and which=$which", ({ buttons, which }) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = new Editor({
      element,
      extensions: getExtensions(),
      content: `<h1>Table</h1><table>
        <tr><th>A</th><th>B</th></tr>
        <tr><td>C</td><td>D</td></tr>
      </table>`,
    });

    try {
      const [firstCell, secondCell] = element.querySelectorAll("th");
      Object.defineProperty(firstCell, "offsetWidth", { value: 200 });
      Object.defineProperty(secondCell, "offsetWidth", { value: 200 });
      vi.spyOn(firstCell, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 40, 280, 56));
      vi.spyOn(secondCell, "getBoundingClientRect").mockReturnValue(new DOMRect(380, 40, 280, 56));
      vi.spyOn(editor.view, "posAtCoords").mockReturnValue(null);

      firstCell.dispatchEvent(new MouseEvent("mousemove", { clientX: 379, bubbles: true }));
      expect(element.querySelectorAll(".column-resize-handle")).toHaveLength(2);
      firstCell.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
      expect(element.querySelector(".column-resize-handle")).toBeNull();

      const down = new MouseEvent("mousedown", { clientX: 381, bubbles: true, cancelable: true });
      secondCell.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      const move = new MouseEvent("mousemove", { clientX: 437, buttons });
      Object.defineProperty(move, "which", { value: which });
      window.dispatchEvent(move);
      expect(element.querySelector("col")?.style.width).toBe("240px");
      expect(editor.state.doc.child(1).child(0).child(0).attrs.colwidth).toBeNull();
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: 437 }));

      const table = editor.state.doc.child(1);
      const widths: (number[] | null)[][] = [];
      table.forEach((row) => {
        const rowWidths: (number[] | null)[] = [];
        row.forEach((cell) => rowWidths.push(cell.attrs.colwidth));
        widths.push(rowWidths);
      });
      expect(widths).toEqual([
        [[240], null],
        [[240], null],
      ]);

      expect(editor.commands.undo()).toBe(true);
      expect(editor.state.doc.child(1).child(0).child(0).attrs.colwidth).toBeNull();
      expect(element.querySelector("col")?.style.width).toBe("");
      expect(editor.commands.redo()).toBe(true);
      expect(element.querySelector("col")?.style.width).toBe("240px");
    } finally {
      editor.destroy();
      element.remove();
    }
  });
});
