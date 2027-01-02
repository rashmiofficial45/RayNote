// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import { readFileSync } from "node:fs";
import { getExtensions } from "../extensions";
import { prepareImport } from "../importDocument";
import { sliceToMarkdown } from "../markdownUtils";
import { extractAutoTitleAndBody } from "../pasteTitleExtension";
import { escapeMarkdownText, noteContentToMarkdown, noteContentToPlainText, serializeMarkdownInline } from "../../lib/utils";

const text = (value: string, ...marks: NonNullable<JSONContent["marks"]>) => ({ type: "text", text: value, ...(marks.length && { marks }) });
const p = (value = ""): JSONContent => ({ type: "paragraph", ...(value && { content: [text(value)] }) });
const h1 = (value: string): JSONContent => ({ type: "heading", attrs: { level: 1 }, content: [text(value)] });
const li = (...content: JSONContent[]): JSONContent => ({ type: "listItem", content });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });
const link = { type: "link", attrs: { href: "https://example.com" } };

let editor: Editor;
let title = "Untitled";
function open(content: JSONContent) {
  title = "Untitled";
  editor = new Editor({ content, extensions: getExtensions(undefined, {
    getCurrentTitle: () => title, onSetTitle: value => { title = value; },
  }) });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
}
afterEach(() => editor?.destroy());

/** The path ProseMirror takes for text from the keyboard, dictation or an expander. */
function insert(value: string) {
  const { view } = editor;
  const { from, to } = view.state.selection;
  const insertion = () => view.state.tr.insertText(value, from, to);
  if (!view.someProp("handleTextInput", handle => handle(view, from, to, value, insertion))) view.dispatch(insertion());
}
function paste(value: string) {
  open(doc(p()));
  const event = { clipboardData: { getData: (type: string) => type === "text/plain" ? value : "", files: [] }, preventDefault() {} };
  editor.view.someProp("handlePaste", handle => handle(editor.view, event as never, Slice.empty));
  return editor.getJSON().content!;
}
const textOf = (node: JSONContent): string => node.type === "hardBreak" ? "\n" : node.text ?? (node.content ?? []).map(textOf).join("");

describe("typed and dictated text", () => {
  it.each(['She said "hello"', "wait...", "Copyright (c)", "the word **bold**", "see `code`", "5 * 3 * 2"])(
    "keeps %s when it arrives in one piece", value => {
      open(doc(h1("T"), p()));
      insert(value);
      expect(editor.state.doc.child(1).textContent).toBe(value);
    });

  it("still formats Markdown typed one key at a time", () => {
    open(doc(h1("T"), p()));
    for (const key of "**bold**") insert(key);
    expect(editor.getJSON().content![1].content).toMatchObject([text("bold", { type: "bold" })]);
  });

  it("does not add following words to a link", () => {
    open(doc(h1("T"), { type: "paragraph", content: [text("Beta", link)] }));
    for (const key of " a b") insert(key);
    expect(editor.getJSON().content![1].content).toMatchObject([text("Beta", link), { type: "text", text: " a b" }]);
    expect(editor.getJSON().content![1].content![1].marks).toBeUndefined();
  });

  it("never collapses spaces inside links", () => {
    const css = readFileSync("src/index.css", "utf8");
    const rule = /\.tiptap strike a \{([^}]*)\}/.exec(css)![1];
    expect(rule).toMatch(/white-space:\s*inherit/);
  });
});

describe("pasting into a new note", () => {
  it("keeps code, comparisons and indentation", () => {
    const value = "Notes on types\n    Array<string> and Map<K, V>\n\tif (a<b) return &lt;";
    expect(paste(value).map(textOf)).toEqual([value]);
  });
  it("keeps unsupported tags next to Markdown", () => {
    const blocks = paste("# Types\n\n- Array<string>\n- press <kbd>K</kbd>");
    expect(blocks.map(node => node.type)).toEqual(["heading", "bulletList"]);
    expect(textOf(blocks[1])).toBe("Array<string>press <kbd>K</kbd>");
  });
  it("links addresses and leaves the punctuation after them", () => {
    const [block] = paste("See https://example.com/a_b, or me@example.com.");
    expect(block.content!.filter(node => node.marks).map(node => [textOf(node), node.marks![0].attrs!.href])).toEqual([
      ["https://example.com/a_b", "https://example.com/a_b"], ["me@example.com", "mailto:me@example.com"],
    ]);
    expect(textOf(block)).toBe("See https://example.com/a_b, or me@example.com.");
  });
  it.each([
    ["my_variable_name is broken", "my_variable_name is broken"],
    ["2 * 3 * 4 = 24", "2 * 3 * 4 = 24"],
    ["https://example.com/my_page_name", "https://example.com/my_page_name"],
    ["__Bold__ and _italic_ *too*", "Bold and italic too"],
  ])("titles %s", (value, expected) => expect(extractAutoTitleAndBody(value)?.title).toBe(expected));
  it("adds no empty line to a code block", () => {
    expect(textOf(paste("# T\n\n```js\na\n\nb\n```")[1])).toBe("a\n\nb");
  });
});

describe("importing Markdown", () => {
  const load = (content: string) => prepareImport({ name: "file.md", content });
  it.each([
    ["See [setup](./setup.md)", "See [setup](./setup.md)"],
    ["Press <kbd>K</kbd>", "Press <kbd>K</kbd>"],
    ["H<sub>2</sub>O", "H<sub>2</sub>O"],
    ['<a href="#part">Jump</a>', '<a href="#part">Jump</a>'],
    ["#### Deep", "Deep"],
  ])("keeps the document's formatting around %s", (source, expected) => {
    const { title: name, doc: result } = load(`# Doc\n\n${source}\n\n- a\n- b`);
    expect(name).toBe("Doc");
    expect(result.content!.slice(-1)[0].type).toBe("bulletList");
    expect(textOf(result.content![1])).toBe(expected);
  });
  it("keeps table cells past the last heading", () => {
    const { doc: result } = load("# Doc\n\n| a | b |\n|:--|---|\n| 1 | 2 | 3 \\| x | 4 |\n| 5 |\n\nAfter");
    const rows = result.content![1].content!.map(row => row.content!.map(textOf));
    expect(rows).toEqual([["a", "b", "", ""], ["1", "2", "3 | x", "4"], ["5", "", "", ""]]);
    expect(textOf(result.content![2])).toBe("After");
    expect(load("# Doc\n\nItem | Price\n--- | ---\nBook | 4 | new").doc.content![1].content!.map(row => row.content!.map(textOf)))
      .toEqual([["Item", "Price", ""], ["Book", "4", "new"]]);
  });
  it("keeps comments and link definitions nothing refers to", () => {
    const { doc: result } = load("# Doc\n\nText <!-- inline --> [used][a]\n\n<!-- TODO: later -->\n\n[a]: https://a.com\n\n[b]: https://b.com");
    expect(result.content!.map(textOf)).toEqual(["Doc", "Text <!-- inline --> used", "<!-- TODO: later -->", "[b]: https://b.com"]);
    expect(load("# Doc\n\n<!-- note --> <span>text</span>").doc.content!.map(textOf)[1]).toBe("<!-- note --> <span>text</span>");
  });
  it("accepts a percent sign in an image filename", () => {
    expect([...load("# Doc\n\n![a](50%-off.png)\n\n![b](<100% real.png>)").images.keys()]).toEqual(["50%-off.png", "100% real.png"]);
  });
  it("keeps footnotes and disclosure blocks as text", () => {
    const { doc: result } = load("# Doc\n\nHi[^1] **there**\n\n<details><summary>More</summary>secret</details>\n\n[^1]: The note");
    const value = result.content!.map(textOf);
    expect(value).toEqual(["Doc", "Hi[^1] there", "<details><summary>More</summary>secret</details>", "[^1]: The note"]);
  });
  it("keeps the target of an unsupported reference link", () => {
    expect(load("# Doc\n\n[a][ref]\n\n[ref]: ./other.md").doc.content!.map(textOf)).toEqual(["Doc", "[a][ref]", "[ref]: ./other.md"]);
  });
});

describe("copying and exporting", () => {
  it("copies text without escapes or RayNote's own tags", () => {
    open(doc(p("Meeting: 10:30 with snake_case"), p(), p("if a < b && c > d [urgent]")));
    const { doc: note } = editor.state;
    expect(sliceToMarkdown(note.slice(1, note.content.size - 1)))
      .toBe("Meeting: 10:30 with snake_case\n\n\nif a < b && c > d [urgent]");
  });

  // The same cases are in export_escapes_only_text_that_would_change_meaning in Rust.
  it.each([
    ["Ship v1.2.3 - done (really). Time: 10:30.", "Ship v1.2.3 - done (really). Time: 10:30."],
    ["snake_case and a < b && c > d, AT&T", "snake_case and a < b && c > d, AT&T"],
    ["C:\\dir", "C:\\dir"],
    ["__init__ and _x_", "\\_\\_init\\_\\_ and \\_x\\_"],
    ["**bold** [a](b) ~~c~~ `d`", "\\*\\*bold\\*\\* \\[a\\](b) \\~\\~c\\~\\~ \\`d\\`"],
    ["Array<string> &amp; &lt;", "Array&lt;string> &amp;amp; &amp;lt;"],
    ["1. one", "1\\. one"], ["- item", "\\- item"], ["> quote", "&gt; quote"], ["# tag #x", "\\# tag #x"],
    ["---", "\\---"], ["see https://example.com", "see https\\://example.com"],
  ])("escapes %s only where needed", (value, expected) => {
    expect(escapeMarkdownText(value)).toBe(expected);
    const note = doc(h1("T"), p(value));
    const imported = prepareImport({ name: "T.md", content: noteContentToMarkdown(JSON.stringify(note), "T") });
    expect(imported.doc.content!.map(textOf)).toEqual(["T", value]);
  });
  it("leaves addresses inside links readable", () => {
    expect(serializeMarkdownInline(text("https://e.com/a_b", { type: "link", attrs: { href: "https://e.com/a_b" } })))
      .toBe("[https://e.com/a_b](https://e.com/a_b)");
  });
  it("does not repeat a title taken from the first paragraph", () => {
    const note = JSON.stringify(doc({ type: "paragraph", content: [text("First line"), { type: "hardBreak" }, text("Body")] }));
    expect(noteContentToMarkdown(note, "First line")).toBe("First line  \nBody\n");
    expect(noteContentToMarkdown(note, "Other")).toMatch(/^# Other\n\nFirst line/);
  });
  it("keeps markers, nesting and table rows in plain text", () => {
    const row = (...cells: string[]) => ({ type: "tableRow", content: cells.map(cell => ({ type: "tableCell", content: [p(cell)] })) });
    expect(noteContentToPlainText(JSON.stringify(doc(
      h1("T"),
      { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [p("a")] }, { type: "taskItem", attrs: { checked: false }, content: [p("b")] }] },
      { type: "orderedList", attrs: { start: 3 }, content: [li(p("three")), li(p("four"), { type: "bulletList", content: [li(p("nested"))] })] },
      { type: "table", content: [row("x", "y")] },
    )))).toBe("T\n[x] a\n[ ] b\n3. three\n4. four\n   - nested\nx\ty");
  });
});

it("leaves spacing utilities in control of padding and margin", () => {
  const reset = /(?:^|\n)\* \{([^}]*)\}/.exec(readFileSync("src/index.css", "utf8"))![1];
  expect(reset).not.toMatch(/padding|margin/);
});
