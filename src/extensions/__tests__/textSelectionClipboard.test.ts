// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clickTracker } from "../../editor/clickSelectionExtension";
import { resolveContextMenuState } from "../../editor/contextMenuUtils";
import { getExtensions } from "../../editor/extensions";
import { sliceToMarkdown } from "../../editor/markdownUtils";
import { blockSelectionPluginKey } from "../BlockSelection";

describe("Text selection and block selection", () => {
  const label = "FIELD=";
  const value = "sample1234".repeat(7);
  const from = 1 + label.length;
  const to = from + value.length;
  let editor: Editor;
  let paragraph: HTMLElement;

  beforeEach(() => {
    // Separate fixtures must not register as consecutive multi-clicks.
    clickTracker.count = 0;
    editor = new Editor({
      extensions: getExtensions(),
      content: `<p>${label}${value}</p><p>Next</p>`,
      editorProps: { clipboardTextSerializer: slice => sliceToMarkdown(slice) },
    });
    paragraph = editor.view.dom.querySelector("p")!;
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: to, inside: 0 });
  });

  afterEach(() => {
    editor.destroy();
    vi.restoreAllMocks();
  });

  function mouse(type: string, init: MouseEventInit = {}) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, ...init });
    paragraph.dispatchEvent(event);
    return event;
  }

  function clipboard(type: "copy" | "cut") {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const data = new DataTransfer();
    Object.defineProperty(event, "clipboardData", { value: data });
    editor.view.dom.dispatchEvent(event);
    return data;
  }

  it("keeps Shift-click in text mode when extending a caret across wrapped text", () => {
    editor.commands.setTextSelection(from);
    expect(mouse("mousedown", { shiftKey: true }).defaultPrevented).toBe(false);
    editor.commands.setTextSelection({ from, to });
    mouse("click", { shiftKey: true });
    expect(clipboard("copy").getData("text/plain")).toBe(value);
    expect(resolveContextMenuState(editor)?.type).toBe("text-selected");
    expect(editor.view.dom.querySelector("[data-block-selected]")).toBeNull();
  });

  it.each(["metaKey", "ctrlKey"])("ignores %s pressed at the end of a text drag", modifier => {
    mouse("mousedown");
    editor.commands.setTextSelection({ from, to });
    mouse("click", { [modifier]: true });
    const data = clipboard("copy");
    expect(data.getData("text/plain")).toBe(value);
    expect(data.getData("text/html")).not.toContain(label);
    expect(editor.state.selection).toMatchObject({ from, to });
  });

  it("retires stale block selection before cutting a newer text range", () => {
    editor.commands.selectBlock(0);
    editor.commands.setTextSelection({ from, to });
    expect(clipboard("cut").getData("text/plain")).toBe(value);
    expect(editor.state.doc.firstChild?.textContent).toBe(label);
    expect(editor.state.doc.lastChild?.textContent).toBe("Next");
  });

  it("still copies intentional Command-click blocks and extends them with Shift-click", () => {
    editor.commands.setTextSelection({ from, to });
    mouse("mousedown", { metaKey: true });
    mouse("click", { metaKey: true });
    expect(editor.state.selection.empty).toBe(true);
    expect(clipboard("copy").getData("text/plain")).toBe(label + value);
    const second = editor.state.doc.firstChild!.nodeSize;
    vi.mocked(editor.view.posAtCoords).mockReturnValue({ pos: second + 1, inside: second });
    mouse("mousedown", { shiftKey: true });
    mouse("click", { shiftKey: true });
    expect(blockSelectionPluginKey.getState(editor.state)?.selectedPositions).toEqual([0, second]);
    expect(clipboard("copy").getData("text/plain")).toContain("Next");
  });

  it("clears a previous block immediately when a new text drag begins", () => {
    editor.commands.selectBlock(0);
    expect(mouse("mousedown").defaultPrevented).toBe(false);
    expect(blockSelectionPluginKey.getState(editor.state)?.selectedPositions).toEqual([]);
    editor.commands.setTextSelection({ from, to });
    expect(clipboard("copy").getData("text/plain")).toBe(value);
  });
});
