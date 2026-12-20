// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { getExtensions } from "../extensions";
import { smartToggleBlockFormat } from "../formatMemory";
import { markdownToTipTapHtml } from "../markdownUtils";
import { noteContentToMarkdown } from "../../lib/utils";

describe("heading lists", () => {
  let editor: Editor;
  beforeEach(() => {
    editor = new Editor({ extensions: getExtensions(), content: "<p><strong>Plan</strong></p>" });
    editor.commands.setTextSelection(3);
  });
  afterEach(() => editor.destroy());

  for (const list of ["bulletList", "orderedList", "taskList"] as const) {
    for (const level of [1, 2, 3] as const) {
      const heading = `heading${level}` as const;
      it(`keeps H${level} and ${list} independent in both directions`, () => {
        smartToggleBlockFormat(editor, heading);
        smartToggleBlockFormat(editor, list);
        expect(editor.isActive(list)).toBe(true);
        expect(editor.isActive("heading", { level })).toBe(true);
        expect(editor.getHTML()).toContain(`<h${level}><strong>Plan</strong>`);
        editor.commands.setContent(editor.getJSON());
        editor.commands.setTextSelection(4);
        smartToggleBlockFormat(editor, heading);
        expect(editor.isActive(list)).toBe(true);
        expect(editor.isActive("paragraph")).toBe(true);
        smartToggleBlockFormat(editor, heading);
        smartToggleBlockFormat(editor, list);
        expect(editor.isActive(list)).toBe(false);
        expect(editor.isActive("heading", { level })).toBe(true);
        editor.state.doc.check();
      });
    }

    it(`allows an empty H2 to become a ${list} before typing`, () => {
      editor.commands.setContent("<p>Title</p><h2></h2>");
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      smartToggleBlockFormat(editor, list);
      editor.commands.insertContent("First item");
      expect(editor.state.doc.lastChild?.type.name).toBe(list);
      expect(editor.isActive("heading", { level: 2 })).toBe(true);
      expect(editor.state.selection.$from.parent.textContent).toBe("First item");
    });

    it(`keeps mixed heading levels across a selected ${list}`, () => {
      editor.commands.setContent("<h1>First</h1><h2>Second</h2><h3>Third</h3>");
      editor.commands.selectAll();
      smartToggleBlockFormat(editor, list);
      const items = editor.state.doc.firstChild!.content.content;
      expect(items.map(item => item.firstChild?.attrs.level)).toEqual([1, 2, 3]);
      editor.state.doc.check();
    });

    it(`continues H2 on Enter and exits an empty ${list} item`, () => {
      smartToggleBlockFormat(editor, "heading2");
      smartToggleBlockFormat(editor, list);
      editor.commands.setTextSelection(editor.state.selection.$from.end());
      const enter = () => editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", bubbles: true, cancelable: true,
      }));
      enter();
      expect(editor.state.doc.firstChild?.childCount).toBe(2);
      expect(editor.isActive("heading", { level: 2 })).toBe(true);
      enter();
      expect(editor.isActive(list)).toBe(false);
      expect(editor.state.doc.firstChild?.firstChild?.firstChild?.attrs.level).toBe(2);
      editor.state.doc.check();
    });

    it(`round trips ${list} through Markdown`, () => {
      smartToggleBlockFormat(editor, "heading2");
      smartToggleBlockFormat(editor, list);
      if (list === "taskList") editor.commands.updateAttributes("taskItem", { checked: true });
      const md = noteContentToMarkdown(JSON.stringify(editor.getJSON()));
      const prefix = list === "taskList" ? "- [x]" : list === "orderedList" ? "1." : "-";
      expect(md.trim()).toBe(`${prefix} ## **Plan**`);
      editor.commands.setContent(markdownToTipTapHtml(md));
      editor.commands.setTextSelection(4);
      expect(editor.isActive(list)).toBe(true);
      expect(editor.isActive("heading", { level: 2 })).toBe(true);
      if (list === "taskList") expect(editor.getAttributes("taskItem").checked).toBe(true);
    });
  }

  it("distinguishes escaped hashes from headings in loose task lists", () => {
    editor.commands.setContent(markdownToTipTapHtml("- [x] ### Done\n\n- [ ] \\## Literal"));
    const list = editor.state.doc.firstChild!;
    expect(list.child(0).firstChild?.attrs.level).toBe(3);
    expect(list.child(1).firstChild?.type.name).toBe("paragraph");
    expect(list.child(1).textContent.trim()).toBe("## Literal");
  });

  it("retains a heading when switching list types", () => {
    smartToggleBlockFormat(editor, "heading3");
    for (const list of ["orderedList", "bulletList", "taskList", "orderedList"] as const) {
      smartToggleBlockFormat(editor, list);
      expect(editor.state.doc.firstChild?.type.name).toBe(list);
      expect(editor.isActive("heading", { level: 3 })).toBe(true);
    }
  });
});
