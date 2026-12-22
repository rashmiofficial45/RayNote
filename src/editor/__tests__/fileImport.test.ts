// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { prepareImport, embedAttachments } from "../importDocument";
import { extractTitleFromMarkdown, noteContentToMarkdown } from "../../lib/utils";

describe("File import", () => {
  it("keeps JSON examples with content arrays literal during Markdown export", () => {
    const example = '{"content":[{"type":"text","text":"partial"}],"other":"keep me"}';
    expect(noteContentToMarkdown(example, "Example")).toBe(example);
  });

  it("preserves embedded images with Markdown punctuation in filenames and quoted titles", () => {
    const attrs = { alt: 'Plan] [revised].png', title: 'A "quote" and \\ path', src: 'data:image/png;base64,iVBORw==' };
    const content = noteContentToMarkdown(JSON.stringify({ type: "doc", content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Images" }] },
      { type: "image", attrs },
      { type: "paragraph", content: [{ type: "text", text: "Next line" }] },
    ] }));
    const { doc } = prepareImport({ name: "images.md", content });
    expect(doc.content?.find(n => n.type === "image")?.attrs).toMatchObject(attrs);
    expect(doc.content?.slice(-1)[0]?.content?.[0].text).toBe("Next line");
  });

  it.each(['"Sam\'s plan"', "Sam's plan", "'Sam''s plan'"])("preserves title %s", value => {
    const content = "---\r\ntitle: " + value + "\r\ntags:\r\n  - job\r\n---\r\nBody";
    const imported = prepareImport({ name: "note.md", content });
    expect(imported.title).toBe("Sam's plan");
    expect(extractTitleFromMarkdown(content)).toBe(imported.title);
    expect(imported.doc.content?.[1].content?.[0].text).toBe("Body");
  });

  it("keeps text between dividers and preserves task lists", () => {
    const content = "---\n\nKeep me\n\n---\n\n- [x] Done\n- [ ] Another";
    const { doc } = prepareImport({ name: "list.md", content });
    expect(doc.content?.map(node => node.type)).toEqual(["heading", "horizontalRule", "paragraph", "horizontalRule", "taskList"]);
    expect(doc.content?.[2].content?.[0].text).toBe("Keep me");
    expect(doc.content?.[4].content?.map(node => node.attrs?.checked)).toEqual([true,false]);
  });

  it("keeps text files literal including HTML, spaces and line breaks", () => {
    const content = "# Header\r\n<fake> **text**   \r\n\r\n![alt](x.png)";
    const { title, doc, images } = prepareImport({ name: "doc.TXT", content });
    expect(title).toBe("# Header");
    expect(images.size).toBe(0);
    expect(doc.content?.map(node => node.content?.[0]?.text || "").join("\n")).toBe(content.replace(/\r/g, ""));
  });

  it("matches exported files, never substitutes other folders and preserves image bytes", async () => {
    const content = "# Name\n\n![one](attachments/a%20b.png)\n\n![two](./attachments/a%20b.png)";
    const prepared = prepareImport({ name: "doc.md", content });
    expect(prepared.images.get("attachments/a b.png")).toHaveLength(2);
    const png = new File([new Uint8Array([137,80,78,71])], "a b.png", { type: "image/png" });
    Object.defineProperty(png, "webkitRelativePath", { configurable: true, value: "Root/subdir/a b.png" });
    await expect(embedAttachments(prepared, [png])).rejects.toThrow("Missing");
    Object.defineProperty(png, "webkitRelativePath", { value: "Root/attachments/a b.png" });
    await embedAttachments(prepared, [png]);
    expect(prepared.images.get("attachments/a b.png")?.map(node => node.attrs?.src)).toEqual(Array(2).fill("data:image/png;base64,iVBORw=="));
  });

  it.each(["../a.png","%2e%2e/a.png","file:///a.png","/a.png"])("rejects path %s", path => {
    expect(() => prepareImport({ name: "doc.md", content: "![a](" + path + ")" })).toThrow("relative");
  });
});

describe("Imported document fidelity", () => {
  it("opens legacy raw HTML fragments as literal text", () => {
    const { doc } = prepareImport({ name: "old.md", content: "# Sample <draft> text" });
    expect(doc.content?.[0].content?.[0].text).toContain("Sample <draft> text");
  });

  it("preserves tables, code blocks and images on the same page", () => {
    const content = "# Table\n\n|a|b|\n|---|---|\n|c|d|\n\n~~~js\n0\n~~~\n\n![a](attachments/p.png)";
    const { doc, images } = prepareImport({ name: "table.md", content });
    expect(doc.content?.map(node => node.type)).toContain("table");
    expect(doc.content?.map(node => node.type)).toContain("codeBlock");
    expect(images.size).toBe(1);
  });

  it("keeps paragraphs that begin with a colon-delimited label between rules", () => {
    const content = "---\n\nImportant: do not remove this.\n\n---\n\nEnding";
    expect(JSON.stringify(prepareImport({ name: "label.md", content }).doc)).toContain("Important: do not remove this.");
  });

  it("preserves titles and filenames as data, even when they contain special Markdown characters", () => {
    const content = "---\ntitle: \"Using <br> with **stars**\"\n---\nBody";
    expect(prepareImport({ name: "test.md", content }).title).toBe("Using <br> with **stars**");
    expect(prepareImport({ name: "![image](remote).md", content: "- item" }).title).toBe("![image](remote)");
  });
});

it("preserves a leading table with no outside pipes under a filename heading", () => {
  const { doc, title } = prepareImport({ name: "costs.md", content: "Item | Price\n--- | ---\nBook | 4" });
  expect(title).toBe("costs");
  expect(doc.content?.[1].type).toBe("table");
});

it("keeps explicit H1 links and formatting when a frontmatter title is different", () => {
  const content = "---\ntitle: Meta\n---\n# [**Visible**](https://example.com) heading\n\nBody";
  const { title, doc } = prepareImport({ name: "notes.md", content });
  expect(title).toBe("Visible heading");
  expect(doc.content?.[0].content?.[0].marks?.map(mark => mark.type).sort()).toEqual(["bold", "link"]);
});


describe("Markdown reimport", () => {
  const text = (value: string) => ({ type: "text", text: value });
  const paragraph = (value: string) => ({ type: "paragraph", content: [text(value)] });
  const title = { type: "heading", attrs: { level: 1 }, content: [text("Plan")] };
  const roundTrip = (...blocks: unknown[]) => prepareImport({
    name: "Plan.md",
    content: noteContentToMarkdown(JSON.stringify({ type: "doc", content: [title, ...blocks] })),
  }).doc.content!;

  it("keeps multiline code, paragraph boundaries and neighboring cells", () => {
    const code = '![image](file.png) [x](https://example.org)\nconst a = x | y;\nif (a < 5 && b) return "`**literal**`";';
    const row = (kind: string, ...cells: unknown[][]) => ({
      type: "tableRow", content: cells.map(content => ({ type: kind, content })),
    });
    const table = { type: "table", content: [
      row("tableHeader", [paragraph("Name")], [paragraph("Value")]),
      row("tableCell", [{ type: "codeBlock", attrs: { language: "js" }, content: [text(code)] }], [paragraph("foo")]),
      row("tableCell", [paragraph("First"), paragraph("Second")], [paragraph("Last")]),
    ] };
    expect(roundTrip(table)[1]).toMatchObject(table);
  });

  it("keeps blank paragraphs and tables whose first row contains data", () => {
    const empty = { type: "paragraph" };
    const table = { type: "table", content: [{ type: "tableRow", content: [
      { type: "tableCell", content: [paragraph("First")] },
      { type: "tableCell", content: [paragraph("Second")] },
    ] }] };
    expect(roundTrip(paragraph("Before"), empty, table)).toMatchObject([title, paragraph("Before"), empty, table]);
  });

  it("keeps zero-based lists and hard breaks inside headings", () => {
    const heading = { type: "heading", attrs: { level: 2 }, content: [text("Roadmap"), { type: "hardBreak" }, text("Next")] };
    const list = { type: "orderedList", attrs: { start: 0 }, content: [
      { type: "listItem", content: [paragraph("Zero")] }, { type: "listItem", content: [paragraph("One")] },
    ] };
    expect(roundTrip(heading, list)).toMatchObject([title, heading, list]);
  });
});
