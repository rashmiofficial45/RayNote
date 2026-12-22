// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { getExtensions } from "../extensions";

let editor: Editor;
afterEach(() => editor?.destroy());

function backspace(ctrlKey = false) {
  const event = new KeyboardEvent("keydown", { key: "Backspace", ctrlKey, cancelable: true });
  editor.view.someProp("handleKeyDown", handler => handler(editor.view, event));
}

it.each([
  { type: "image", attrs: { src: "data:image/png;base64,AA==" } },
  { type: "iframe", attrs: { src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" } },
  { type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: "graph LR\nA-->B" }] },
])("selects a preceding $type before deleting it, keeping prose out of hidden source", block => {
  editor = new Editor({ extensions: getExtensions(), content: { type: "doc", content: [
    { type: "heading", attrs: { level: 1 } }, block,
    { type: "paragraph", content: [{ type: "text", text: "Keep me" }] },
  ] } });
  const before = editor.state.doc;
  editor.commands.setTextSelection(before.child(0).nodeSize + before.child(1).nodeSize + 1);
  backspace();
  expect(editor.state.doc.eq(before)).toBe(true);
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  expect(editor.state.selection.from).toBe(before.child(0).nodeSize);
  backspace();
  expect(editor.getText().trim()).toBe("Keep me");
  expect(editor.state.doc.childCount).toBe(2);
  editor.commands.undo();
  expect(editor.state.doc.eq(before)).toBe(true);
  editor.commands.setNodeSelection(before.child(0).nodeSize);
  const { from, to } = editor.state.selection;
  editor.view.someProp("handleTextInput", handler =>
    handler(editor.view, from, to, "A", () => editor.state.tr.insertText("A", from, to)));
  expect(editor.state.doc.child(1).eq(before.child(1))).toBe(true);
  expect(editor.state.doc.child(2).textContent).toBe("AKeep me");
  editor.commands.setTextSelection(before.child(0).nodeSize + before.child(1).nodeSize + 1);
  const afterTyping = editor.state.doc;
  backspace(true);
  expect(editor.state.doc.eq(afterTyping)).toBe(true);
});

it("clears selected cells without deleting the rest of the table", () => {
  editor = new Editor({ extensions: getExtensions(), content:
    "<table><tr><td>Remove</td><td>Remove</td><td>Keep</td></tr></table>" });
  const before = editor.state.doc;
  const cells: number[] = [];
  before.descendants((node, pos) => { if (node.type.name === "tableCell") cells.push(pos); });
  editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(before, cells[0], cells[1])));
  backspace(true);
  expect(editor.getText().trim()).toBe("Keep");
  expect(editor.state.doc.firstChild?.firstChild?.childCount).toBe(3);
  editor.commands.undo();
  expect(editor.state.doc.eq(before)).toBe(true);
});

it("preserves unrelated paragraphs when the selection spans part of a quote", () => {
  editor = new Editor({ extensions: getExtensions(), content:
    "<blockquote><p>First</p><p>Second</p><p>Keep</p></blockquote>" });
  editor.commands.setTextSelection({ from: 2, to: 15 });
  backspace(true);
  expect(editor.getText().trim()).toBe("Keep");
});

it.each([
  "<blockquote><p>Remove</p><p>Keep</p></blockquote>",
  "<ul><li><p>Remove</p><ul><li><p>Keep</p></li></ul></li></ul>",
  "<table><tr><td><p>Remove</p><p>Keep</p></td></tr></table>",
])("clears only the active line inside a multi-block container in %s", html => {
  editor = new Editor({ extensions: getExtensions(), content: html });
  const before = editor.state.doc;
  before.descendants((node, pos) => {
    if (node.isText && node.text === "Remove") editor.commands.setTextSelection(pos + 2);
  });
  backspace(true);
  expect(editor.getText().trim()).toBe("Keep");
  editor.view.dispatch(editor.state.tr.insertText("New"));
  expect(editor.getText().trim().split(/\s+/)).toEqual(["New", "Keep"]);
});
