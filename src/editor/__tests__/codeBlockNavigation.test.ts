// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { codeBlockNavigation, revealCodeColumn } from "../codeBlockNavigation";
import { getExtensions } from "../extensions";

let editor: Editor;
afterEach(() => {
  vi.restoreAllMocks();
  editor?.destroy();
});

function openCode(text: string, offset: number) {
  editor = new Editor({
    extensions: getExtensions(),
    content: { type: "doc", content: [
      { type: "codeBlock", content: [{ type: "text", text }] },
    ] },
  });
  editor.commands.setTextSelection(1 + offset);
}

function press(key: string, shiftKey = false) {
  editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  return editor.state.selection.$head.parentOffset;
}

it.each([false, true])("keeps the visual column across tabs, short and empty lines (Shift %s)", shift => {
  openCode("\tabcde\nx\n\nabcdef", 4);
  const { doc, selection } = editor.state;
  const measure = vi.spyOn(editor.view, "endOfTextblock");
  const down = () => press("ArrowDown", shift);
  const up = () => press("ArrowUp", shift);
  expect([down(), down(), down()]).toEqual([8, 9, 15]);
  expect(editor.state.selection.anchor).toBe(shift ? selection.anchor : editor.state.selection.head);
  expect([up(), up(), up()]).toEqual([9, 8, 4]);
  expect(editor.state.selection.empty).toBe(true);
  expect(editor.state.doc).toBe(doc);
  expect(measure).not.toHaveBeenCalled();
});

it("resets the preferred column after typing or repositioning the cursor", () => {
  openCode("abcdef\nx\nabcdef", 5);
  expect(press("ArrowDown")).toBe(8);
  editor.view.dispatch(editor.state.tr.insertText("!"));
  expect(press("ArrowDown")).toBe(12);
  editor.commands.setTextSelection(8);
  expect(press("ArrowUp")).toBe(0);
});

it("navigates leading and trailing blank lines and keeps ArrowDown's normal block exit", () => {
  openCode("\nabc", 0);
  expect(press("ArrowDown")).toBe(1);
  expect(press("ArrowUp")).toBe(0);
  editor.commands.setTextSelection(5);
  expect(press("Enter")).toBe(5);
  expect(press("ArrowUp")).toBe(1);
  expect(press("ArrowDown")).toBe(5);
  press("ArrowDown");
  expect(editor.state.selection.$head.parent.type.name).toBe("paragraph");
  expect(editor.state.doc.firstChild?.textContent).toBe("\nabc\n");
});

it("leaves composition, modified keys and complex graphemes to the native editor", () => {
  openCode("abc\nxyz\n🧑🏽‍💻", 1);
  const plugin = codeBlockNavigation();
  const down = (init: KeyboardEventInit = {}) =>
    plugin.props.handleKeyDown!.call(plugin, editor.view, new KeyboardEvent("keydown", { key: "ArrowDown", ...init }));
  for (const init of [{ isComposing: true }, { keyCode: 229 }, { altKey: true }, { metaKey: true }, { ctrlKey: true }]) {
    expect(down(init)).toBe(false);
  }
  editor.commands.setTextSelection(6);
  expect(down()).toBe(false);
  expect(editor.state.selection.$head.parentOffset).toBe(5);
});

it("reveals a clipped column in local scroll units at 150% zoom without moving a visible caret", () => {
  openCode("x".repeat(200), 100);
  const pre = editor.view.dom.querySelector("pre")!;
  Object.defineProperties(pre, {
    scrollWidth: { value: 1000 }, clientWidth: { value: 200 }, offsetWidth: { value: 200 },
  });
  vi.spyOn(pre, "getBoundingClientRect").mockReturnValue(new DOMRect(30, 10, 300, 100));
  vi.spyOn(editor.view, "hasFocus").mockReturnValue(true);
  const coords = vi.spyOn(editor.view, "coordsAtPos");
  for (const [left, expected] of [[390, 54], [180, 54], [0, 20]]) {
    coords.mockReturnValue({ left, right: left, top: 10, bottom: 30 });
    revealCodeColumn(editor.view);
    expect(pre.scrollLeft).toBe(expected);
  }
});
