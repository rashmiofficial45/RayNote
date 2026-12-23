// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getExtensions, lowlight } from "../extensions";

const lines = Array.from({ length: 300 }, (_, i) => 'echo "row' + i + ' $USER" && printf "%s" "$HOME"');
const text = lines.join("\n");
const code = (source: string) => ({
  type: "codeBlock", attrs: { language: "bash" }, content: [{ type: "text", text: source }],
});
let editor: Editor;
let host: HTMLElement;
let block: HTMLPreElement;
let top: number;

function scroll(offset: number) {
  top = -offset;
  host.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(35);
}

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  host.dataset.scrollContainer = "";
  document.body.append(host);
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 300));
  const element = document.createElement("div");
  host.append(element);
  editor = new Editor({ element, extensions: getExtensions() });
  editor.commands.setContent({
    type: "doc", content: [code("echo 1"), code(text), code("echo 2")],
  });
  block = element.querySelectorAll("pre")[1];
  vi.spyOn(block, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 400, 6000));
  scroll(0);
});

afterEach(() => {
  editor.destroy();
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function colored(row: number) {
  return Array.from(block.querySelectorAll(".hljs-string")).some(s => s.textContent?.includes('row' + row + ' '));
}

it("keeps the full document and selection while repainting visible syntax without re-parsing", () => {
  expect(block.textContent).toBe(text);
  expect(colored(0)).toBe(true);
  expect(colored(292)).toBe(false);
  editor.commands.setTextSelection({ from: 40, to: text.length - 50 });
  const state = editor.state;
  const highlight = vi.spyOn(lowlight, "highlight");
  const dispatch = vi.spyOn(editor.view, "dispatch");
  scroll(5600);
  expect(colored(0)).toBe(false);
  expect(colored(292)).toBe(true);
  expect(block.textContent).toBe(text);
  expect(editor.state).toBe(state);
  expect(dispatch).not.toHaveBeenCalled();
  expect(highlight).not.toHaveBeenCalled();
  const blocks = host.querySelectorAll("pre");
  for (const i of [0, 2]) expect(blocks[i].querySelector(".hljs-built_in")?.textContent).toBe("echo");
});

it("retains highlighting after edits before and inside the block, undo, and switching notes", () => {
  scroll(2800);
  editor.view.dispatch(editor.state.tr.insertText("abc", 3));
  expect(colored(148)).toBe(true);
  expect(colored(0)).toBe(false);
  const offset = editor.state.doc.firstChild!.nodeSize + 1 + text.indexOf("row148");
  editor.view.dispatch(editor.state.tr.insertText("test", offset));
  expect(block.textContent).toBe(text.replace("row148", "testrow148"));
  expect(editor.commands.undo()).toBe(true);
  expect(block.textContent).toBe(text);
  expect(colored(148)).toBe(true);
  editor.commands.setContent({ type: "doc", content: [code("echo 4")] });
  const update = vi.spyOn(editor.view, "updateState");
  scroll(0);
  expect(update).not.toHaveBeenCalled();
  expect(host.querySelector(".hljs-built_in")?.textContent).toBe("echo");
});

it("does not rewrite composing text and cancels scheduled paints on teardown", () => {
  const composing = vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  scroll(5600);
  expect(colored(0)).toBe(true);
  composing.mockReturnValue(false);
  editor.view.dom.dispatchEvent(new Event("compositionend"));
  vi.advanceTimersByTime(35);
  expect(colored(292)).toBe(true);
  const update = vi.spyOn(editor.view, "updateState");
  host.dispatchEvent(new Event("scroll"));
  editor.destroy();
  update.mockClear();
  scroll(0);
  expect(update).not.toHaveBeenCalled();
});
