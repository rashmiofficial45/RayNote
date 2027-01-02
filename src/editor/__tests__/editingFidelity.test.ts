// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { getExtensions } from "../extensions";
import { resizeCrop, type CropHandle } from "../cropGeometry";
import { prepareImport } from "../importDocument";
import { dismissNoteLinkPicker } from "../InternalNoteLink";
import { noteContentToMarkdown } from "../../lib/utils";

const text = (value: string, ...marks: string[]): JSONContent => ({ type: "text", text: value, ...(marks.length && { marks: marks.map(type => ({ type })) }) });
const p = (...content: JSONContent[]): JSONContent => ({ type: "paragraph", ...(content.length && { content }) });
const h = (level: number, value: string): JSONContent => ({ type: "heading", attrs: { level }, content: [text(value)] });
const item = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });
const shape = (node: JSONContent): unknown => node.type === "text" ? [node.text, ...(node.marks ?? []).map(mark => mark.type).sort()]
  : { [node.type!]: (node.content ?? []).map(shape), ...(node.attrs?.checked !== undefined && { checked: node.attrs.checked }) };

let editor: Editor;
const open = (...content: JSONContent[]) => {
  editor = new Editor({ extensions: getExtensions(), content: { type: "doc", content: [h(1, "T"), ...content] } });
};
const body = () => editor.getJSON().content!.slice(1);
const press = (key: string, shiftKey = false) => {
  const event = new KeyboardEvent("keydown", { key, code: key, shiftKey, cancelable: true });
  return Boolean(editor.view.someProp("handleKeyDown", handle => handle(editor.view, event)));
};
afterEach(() => editor?.destroy());

it("closes the note picker and leaves what was typed", () => {
  open(p());
  editor.commands.setTextSelection(4);
  editor.commands.insertContent("[[");
  expect(dismissNoteLinkPicker(editor)).toBe(true);
  expect(dismissNoteLinkPicker(editor)).toBe(false);
  expect(editor.state.doc.child(1).textContent).toBe("[[");
});

describe("headings in lists", () => {
  it.each([[0, ["", "Plan ahead"]], [5, ["Plan ", "ahead"]]])("splits at offset %i on Enter", (offset, expected) => {
    open({ type: "bulletList", content: [item(h(2, "Plan ahead")), item(p(text("next")))] });
    editor.commands.setTextSelection(6 + (offset as number));
    expect(press("Enter")).toBe(true);
    expect(body()[0].content!.map(li => JSON.stringify((li as JSONContent).content![0].content?.[0]?.text ?? "").slice(1, -1))).toEqual([...(expected as string[]), "next"]);
  });
});

describe("Enter over several blocks", () => {
  const list = { type: "bulletList", content: [item(p(text("abcd")))] };
  const quote = { type: "blockquote", content: [p(text("abcd"))] };
  const code = { type: "codeBlock", attrs: { language: "js" }, content: [text("abcd")] };
  it.each([["heading to list", h(2, "abcd"), list], ["heading to quote", h(2, "abcd"), quote], ["code to list", code, list], ["paragraph to quote", p(text("abcd")), quote]])(
    "replaces a selection from a %s", (_name, first, second) => {
      open(first, second, p(text("end")));
      const found: number[] = [];
      editor.state.doc.descendants((node, pos) => { if (node.text === "abcd") found.push(pos); });
      editor.commands.setTextSelection({ from: found[0], to: found[1] + 2 });
      expect(press("Enter")).toBe(true);
      expect(editor.state.doc.textContent).toBe("Tcdend");
      editor.commands.undo();
      expect(editor.state.doc.textContent).toBe("Tabcdabcdend");
    });
  it("starts a new item when the selection spans list items", () => {
    open({ type: "bulletList", content: [item(p(text("abcd"))), item(p(text("middle"))), item(p(text("efgh")))] });
    editor.commands.setTextSelection({ from: 8, to: 26 });
    expect(press("Enter")).toBe(true);
    expect(body().map(shape)).toEqual([{ bulletList: [{ listItem: [{ paragraph: [["ab"]] }] }, { listItem: [{ paragraph: [["gh"]] }] }] }]);
  });
  it("splits a selection over paragraphs in a table cell", () => {
    open({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p(), p(), p(text("abcd")), p()] }] }] });
    editor.commands.setTextSelection({ from: 7, to: 13 });
    expect(press("Enter")).toBe(true);
    expect(editor.state.doc.textContent).toBe("Tcd");
  });
});

describe("Tab", () => {
  it("keeps focus in a list item that can't be indented", () => {
    open({ type: "bulletList", content: [item(p(text("one")))] });
    editor.commands.setTextSelection(7);
    const before = body();
    expect(press("Tab")).toBe(true);
    expect(body()).toEqual(before);
  });

  const code = (value: string, from: number, to: number) => {
    open({ type: "codeBlock", attrs: { language: "js" }, content: [text(value)] });
    editor.commands.setTextSelection({ from: 4 + from, to: 4 + to });
  };
  const state = () => {
    const { from, to, $from } = editor.state.selection;
    return [$from.parent.textContent, $from.parent.textContent.slice(from - 4, to - 4)];
  };
  it("indents whole lines from a partial selection and keeps it", () => {
    code("aa\nbb\n\ncc", 1, 5);
    press("Tab");
    expect(state()).toEqual(["  aa\n  bb\n\ncc", "a\n  bb"]);
    press("Tab");
    expect(state()[0]).toBe("    aa\n    bb\n\ncc");
    press("Tab", true);
    press("Tab", true);
    expect(state()).toEqual(["aa\nbb\n\ncc", "a\nbb"]);
  });
  it("does not indent a line the selection only reaches", () => {
    code("aa\nbb", 0, 3);
    press("Tab");
    expect(state()[0]).toBe("  aa\nbb");
  });
  it("removes a tab or spaces when outdenting", () => {
    code("\taa\n  bb\ncc", 0, 10);
    press("Tab", true);
    expect(state()[0]).toBe("aa\nbb\ncc");
  });
});

describe("crop with a locked ratio", () => {
  const bounds = { width: 400, height: 300 };
  const start = { x: 100, y: 75, width: 200, height: 150 };
  const handles: CropHandle[] = ["n", "s", "e", "w", "nw", "ne", "sw", "se"];
  it.each(handles)("keeps the ratio, the far edge and the bounds from %s", handle => {
    for (const ratio of [1, 4 / 3, 16 / 9]) for (const dx of [-900, -60, 35, 900]) for (const dy of [-900, -45, 20, 900]) {
      const from = { ...start, height: start.width / ratio };
      const crop = resizeCrop(from, handle, dx, dy, bounds, ratio);
      expect(crop.width / crop.height).toBeCloseTo(ratio);
      expect(Math.min(crop.x, crop.y)).toBeGreaterThanOrEqual(-1e-9);
      expect(crop.x + crop.width).toBeLessThanOrEqual(400 + 1e-9);
      expect(crop.y + crop.height).toBeLessThanOrEqual(300 + 1e-9);
      if (handle.includes("w")) expect(crop.x + crop.width).toBeCloseTo(from.x + from.width);
      else expect(crop.x).toBe(from.x);
      if (handle.includes("n")) expect(crop.y + crop.height).toBeCloseTo(from.y + from.height);
      else expect(crop.y).toBe(from.y);
    }
  });
  it("still resizes freely", () => {
    expect(resizeCrop(start, "nw", -30, 20, bounds)).toEqual({ x: 70, y: 95, width: 230, height: 130 });
  });
});

describe("Markdown round trips", () => {
  const roundTrip = (...blocks: JSONContent[]) => {
    const content = [h(1, "T"), ...blocks];
    const markdown = noteContentToMarkdown(JSON.stringify({ type: "doc", content }), "T");
    return { markdown, before: content.map(shape), after: prepareImport({ name: "T.md", content: markdown }).doc.content!.map(shape) };
  };
  it.each<[string, JSONContent[]]>([
    ["bold punctuation inside a word", [p(text("foo"), text("(bar)", "bold"), text("baz"))]],
    ["italic punctuation after text", [p(text("word"), text("&amp;", "italic"))]],
    ["touching marks", [p(text("a", "bold"), text("b", "italic"), text("c", "strike"))]],
    ["empty and checked tasks", [{ type: "taskList", content: [
      { type: "taskItem", attrs: { checked: false }, content: [p()] },
      { type: "taskItem", attrs: { checked: true }, content: [p()] },
      { type: "taskItem", attrs: { checked: false }, content: [p(text("b"))] }] }]],
    ["text after an empty line in a list", [{ type: "orderedList", attrs: { start: 10 }, content: [item(p(), p(text("kept"))), item(p(text("z")))] }]],
    ["an exclamation mark before a link", [p(text("Wow!"), { ...text("link"), marks: [{ type: "link", attrs: { href: "https://e.com" } }] })]],
    ["code after an empty line in a list", [{ type: "bulletList", content: [item(p(), { type: "codeBlock", attrs: { language: "js" }, content: [text("a\n\nb")] })] },
      { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p(), { type: "codeBlock", attrs: { language: "js" }, content: [text("x")] }] }] }]],
    ["lists after an empty line in a list", [{ type: "bulletList", content: [item(p(), { type: "bulletList", content: [item(p(text("b")))] })] }]],
    ["an empty line before a nested list", [{ type: "bulletList", content: [item(p(text("a")), p(), { type: "bulletList", content: [item(p(text("b")))] })] }]],
  ])("keeps %s", (_name, blocks) => {
    const { before, after } = roundTrip(...blocks);
    expect(after).toEqual(before);
  });
  // The same cases are in the Rust exporter's tests.
  it.each<[JSONContent[], string]>([
    [[text("foo"), text("(bar)", "bold"), text("baz")], "foo<strong>(bar)</strong>baz"],
    [[text("see "), text("(bar)", "bold"), text(", ok")], "see **(bar)**, ok"],
    [[text("a", "bold"), text("b", "italic")], "**a**<em>b</em>"],
    [[text("in"), text("side", "bold")], "in**side**"],
    [[text("a!", "bold"), text("b", "italic")], "<strong>a!</strong>*b*"],
  ])("uses a tag only where Markdown needs one", (nodes, expected) => {
    expect(roundTrip(p(...nodes)).markdown).toBe(`# T\n\n${expected}\n`);
  });
});
