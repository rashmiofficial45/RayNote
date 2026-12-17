// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { prepareImport, embedAttachments } from "../importDocument";
import { extractTitleFromMarkdown } from "../../lib/utils";

describe("File import", () => {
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
