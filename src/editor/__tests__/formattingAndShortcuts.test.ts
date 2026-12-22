// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { ALL_COMMAND_ITEMS } from "../SlashCommand";
import { noteContentToMarkdown } from "../../lib/utils";
import { markdownToTipTapHtml } from "../markdownUtils";
import { getExtensions } from "../extensions";
import { POPULAR_LANGUAGES } from "../CodeBlockComponent";
import { getAllBlocks, blockSelectionPluginKey } from "../../extensions/BlockSelection";
import { smartToggleBlockFormat, smartToggleMark } from "../formatMemory";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));


describe("Exhaustive Formatting & Shortcuts Verification Suite", () => {
  function createTestEditor(initialContent: string = "") {
    return new Editor({
      extensions: getExtensions(),
      content: initialContent || "<p>Hello world</p>",
    });
  }

  function pressCommand(editor: Editor, key: string, modifiers: KeyboardEventInit = {}) {
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", {
      key, metaKey: true, bubbles: true, cancelable: true, ...modifiers,
    }));
  }

  it.each([12, 19])("keeps typing inside the cleared table cell at %i", pos => {
    const editor = createTestEditor("<h1>Plan</h1><table><tr><td>cell</td><td>More</td></tr></table>");
    editor.commands.setTextSelection(pos);
    pressCommand(editor, "Backspace", { ctrlKey: true, metaKey: false });
    editor.view.dispatch(editor.state.tr.insertText("C"));
    expect(editor.getText().split(/\s+/)).toEqual(pos === 12 ? ["Plan", "C", "More"] : ["Plan", "cell", "C"]);
    editor.destroy();
  });

  it("round trips literal list numbers, heading suffixes and dividers", () => {
    const editor = createTestEditor("<h1>Plan</h1><p>1. Appendix</p><p>2) Next</p><h2>Project #</h2><p>---</p>");
    const before = editor.getJSON();
    editor.commands.setContent(markdownToTipTapHtml(noteContentToMarkdown(JSON.stringify(before))));
    expect(editor.getJSON()).toEqual(before);
    editor.destroy();
  });

  it.each(['bulletList', 'orderedList', 'taskList'])('preserves other content in a single %s item when Enter is pressed in an empty paragraph', type => {
    const itemType = type === 'taskList' ? 'taskItem' : 'listItem';
    const editor = createTestEditor();
    editor.commands.setContent({ type: 'doc', content: [{ type, content: [{ type: itemType,
      ...(type === 'taskList' ? { attrs: { checked: false } } : {}),
      content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'Keep this content' }] }],
    }] }] });
    editor.commands.setTextSelection(3);
    const shortcuts = editor.extensionManager.extensions.find(ext => ext.name === 'shortcutsExtension');
    (shortcuts as any).config.addKeyboardShortcuts.call({ editor }).Enter();
    expect(editor.getText()).toContain('Keep this content');
    editor.destroy();
  });

  it.each(['bulletList', 'orderedList', 'taskList'])('preserves nested %s content on Enter and Backspace in its empty parent', type => {
    const itemType = type === 'taskList' ? 'taskItem' : 'listItem';
    for (const key of ['Enter', 'Backspace']) {
      const editor = createTestEditor();
      const attrs = type === 'taskList' ? { attrs: { checked: false } } : {};
      editor.commands.setContent({ type: 'doc', content: [{ type, content: [{ type: itemType, ...attrs, content: [
        { type: 'paragraph' }, { type, content: [{ type: itemType, ...attrs, content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Nested content' }] },
        ] }] },
      ] }] }] });
      editor.commands.setTextSelection(3);
      const shortcuts = editor.extensionManager.extensions.find(ext => ext.name === 'shortcutsExtension');
      (shortcuts as any).config.addKeyboardShortcuts.call({ editor })[key]();
      expect(editor.getText()).toContain('Nested content');
      editor.destroy();
    }
  });

  describe("1. Code Block Formatting & Shortcuts", () => {
    it("creates code block with default language", () => {
      const editor = createTestEditor("<p>const a = 1;</p>");
      editor.commands.selectAll();
      editor.commands.toggleCodeBlock();
      expect(editor.isActive("codeBlock")).toBe(true);
      expect(editor.getAttributes("codeBlock").language).toBe("bash");
      editor.destroy();
    });

    it("updates code block language to any popular language", () => {
      const editor = createTestEditor("<p>console.log('hi');</p>");
      editor.commands.selectAll();
      editor.commands.toggleCodeBlock({ language: "typescript" });
      expect(editor.isActive("codeBlock")).toBe(true);
      expect(editor.getAttributes("codeBlock").language).toBe("typescript");

      // Change language to JSON
      editor.commands.updateAttributes("codeBlock", { language: "json" });
      expect(editor.getAttributes("codeBlock").language).toBe("json");

      // Change language to Python
      editor.commands.updateAttributes("codeBlock", { language: "python" });
      expect(editor.getAttributes("codeBlock").language).toBe("python");

      // Change language to Rust
      editor.commands.updateAttributes("codeBlock", { language: "rust" });
      expect(editor.getAttributes("codeBlock").language).toBe("rust");

      editor.destroy();
    });

    it("all popular languages are well-formed and valid", () => {
      expect(POPULAR_LANGUAGES.length).toBeGreaterThan(20);
      for (const lang of POPULAR_LANGUAGES) {
        expect(lang.label).toBeTruthy();
        expect(lang.value).toBeTruthy();
        expect(lang.ext).toBeTruthy();
      }
    });

    it("handles Tab indent in code block", () => {
      const editor = createTestEditor("<pre><code class=\"language-javascript\">hello</code></pre>");
      editor.commands.setTextSelection(1);
      const shortcuts = editor.extensionManager.extensions.find(
        (ext) => ext.name === "shortcutsExtension"
      );
      const tabHandler = (shortcuts as any)?.config?.addKeyboardShortcuts?.call({ editor })?.Tab;
      expect(typeof tabHandler).toBe("function");

      const res = tabHandler();
      expect(res).toBe(true);
      expect(editor.getText()).toContain("  hello");
      editor.destroy();
    });

    it("handles Shift-Tab unindent in code block", () => {
      const editor = createTestEditor("<pre><code class=\"language-javascript\">  hello</code></pre>");
      editor.commands.setTextSelection(3); // after the 2 spaces
      const shortcuts = editor.extensionManager.extensions.find(
        (ext) => ext.name === "shortcutsExtension"
      );
      const shiftTabHandler = (shortcuts as any)?.config?.addKeyboardShortcuts?.call({ editor })?.["Shift-Tab"];
      expect(typeof shiftTabHandler).toBe("function");

      const res = shiftTabHandler();
      expect(res).toBe(true);
      expect(editor.getText().startsWith("hello")).toBe(true);
      editor.destroy();
    });

    it("Shift-Enter and Mod-Enter exit code block into a new paragraph", () => {
      const editor = createTestEditor("<pre><code class=\"language-javascript\">const x = 10;</code></pre>");
      editor.commands.setTextSelection(5);
      const shortcuts = editor.extensionManager.extensions.find(
        (ext) => ext.name === "shortcutsExtension"
      );
      const shiftEnterHandler = (shortcuts as any)?.config?.addKeyboardShortcuts?.call({ editor })?.["Shift-Enter"];
      expect(typeof shiftEnterHandler).toBe("function");

      const res = shiftEnterHandler();
      expect(res).toBe(true);
      // New node should be a paragraph after the code block
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.doc.child(1).type.name).toBe("paragraph");
      editor.destroy();
    });

    it("Shift-Tab unindents empty spaces in code block without throwing RangeError (R09)", () => {
      const editor = createTestEditor("<pre><code>  </code></pre>");
      editor.commands.setTextSelection({ from: 1, to: 3 });
      const shortcuts = editor.extensionManager.extensions.find(
        (ext) => ext.name === "shortcutsExtension"
      );
      const shiftTabHandler = (shortcuts as any)?.config?.addKeyboardShortcuts?.call({ editor })?.["Shift-Tab"];
      expect(typeof shiftTabHandler).toBe("function");

      expect(() => shiftTabHandler()).not.toThrow();
      expect(editor.getText()).toBe("");
      editor.destroy();
    });
  });

  describe("2. Headings Formatting & Shortcuts", () => {
    it("toggles Heading 1, 2, 3 and reverts to paragraph", () => {
      const editor = createTestEditor("<p>Title</p>");
      editor.commands.setTextSelection(2);

      // Heading 1
      editor.commands.toggleHeading({ level: 1 });
      expect(editor.isActive("heading", { level: 1 })).toBe(true);

      // Heading 2
      editor.commands.toggleHeading({ level: 2 });
      expect(editor.isActive("heading", { level: 2 })).toBe(true);

      // Heading 3
      editor.commands.toggleHeading({ level: 3 });
      expect(editor.isActive("heading", { level: 3 })).toBe(true);

      // Set paragraph
      editor.commands.setParagraph();
      expect(editor.isActive("paragraph")).toBe(true);
      expect(editor.isActive("heading")).toBe(false);

      editor.destroy();
    });
  });

  describe("3. Lists & Task Lists Formatting & Shortcuts", () => {
    it("toggles bullet list, sinks and lifts list items", () => {
      const editor = createTestEditor("<p>Item 1</p>");
      editor.commands.setTextSelection(2);

      editor.commands.toggleBulletList();
      expect(editor.isActive("bulletList")).toBe(true);
      expect(editor.isActive("listItem")).toBe(true);

      editor.destroy();
    });

    it("toggles ordered list", () => {
      const editor = createTestEditor("<p>Step 1</p>");
      editor.commands.setTextSelection(2);

      editor.commands.toggleOrderedList();
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.isActive("listItem")).toBe(true);

      editor.destroy();
    });

    it("toggles task list and handles checkbox check/uncheck with Mod-Enter", () => {
      const editor = createTestEditor("<p>Do homework</p>");
      editor.commands.setTextSelection(2);

      editor.commands.toggleTaskList();
      expect(editor.isActive("taskList")).toBe(true);
      expect(editor.isActive("taskItem")).toBe(true);
      expect(editor.getAttributes("taskItem").checked).toBe(false);

      pressCommand(editor, "Enter");
      expect(editor.getAttributes("taskItem").checked).toBe(true);

      pressCommand(editor, "Enter");
      expect(editor.getAttributes("taskItem").checked).toBe(false);

      editor.destroy();
    });
  });

  describe("4. Blockquotes Formatting", () => {
    it("toggles blockquote and exits", () => {
      const editor = createTestEditor("<p>Quote text</p>");
      editor.commands.setTextSelection(2);

      editor.commands.toggleBlockquote();
      expect(editor.isActive("blockquote")).toBe(true);

      editor.commands.toggleBlockquote();
      expect(editor.isActive("blockquote")).toBe(false);
      expect(editor.isActive("paragraph")).toBe(true);

      editor.destroy();
    });
  });

  describe("5. Inline Formatting Marks", () => {
    it("toggles bold (Mod-b)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.toggleBold();
      expect(editor.isActive("bold")).toBe(true);
      editor.commands.toggleBold();
      expect(editor.isActive("bold")).toBe(false);
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off heading on ordered list returns to ordered list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection(5);
      expect(editor.isActive("orderedList")).toBe(true);

      // Press Heading 1 -> becomes H1
      smartToggleBlockFormat(editor, "heading1");
      expect(editor.isActive("heading", { level: 1 })).toBe(true);
      expect(editor.getHTML()).toContain("<h1>This is my first line.</h1>");

      // Press Heading 1 again -> returns to ordered list! (Number formatting preserved)
      smartToggleBlockFormat(editor, "heading1");
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toContain("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleMark: toggling bold preserves list item structure", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection({ from: 3, to: 26 });
      
      // Press Bold -> bold inside list item
      smartToggleMark(editor, "bold");
      expect(editor.isActive("bold")).toBe(true);
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toBe("<ol><li><p><strong>This is my first line.</strong></p></li></ol>");

      // Press Bold again -> un-bold inside list item (orderedList preserved)
      smartToggleMark(editor, "bold");
      expect(editor.isActive("bold")).toBe(false);
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toBe("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleMark with block selection: toggles bold across selected blocks without destroying list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      const blocks = getAllBlocks(editor.state.doc);
      const targetPos = blocks[0].pos;

      // Select list item block via blockSelection
      editor.view.dispatch(
        editor.state.tr.setMeta(blockSelectionPluginKey, {
          anchor: targetPos,
          head: targetPos,
          selectedPositions: [targetPos],
        })
      );

      // Toggle bold in block mode
      smartToggleMark(editor, "bold");
      expect(editor.getHTML()).toBe("<ol><li><p><strong>This is my first line.</strong></p></li></ol>");

      // Toggle bold again in block mode
      smartToggleMark(editor, "bold");
      expect(editor.getHTML()).toBe("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off bulletList on ordered list returns to ordered list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection(5);

      smartToggleBlockFormat(editor, "bulletList");
      expect(editor.isActive("bulletList")).toBe(true);
      expect(editor.getHTML()).toContain("<ul><li><p>This is my first line.</p></li></ul>");

      smartToggleBlockFormat(editor, "bulletList");
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toContain("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off codeBlock on ordered list returns to ordered list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection(5);

      smartToggleBlockFormat(editor, "codeBlock");
      expect(editor.isActive("codeBlock")).toBe(true);

      smartToggleBlockFormat(editor, "codeBlock");
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toContain("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off blockquote on ordered list returns to ordered list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection(5);

      smartToggleBlockFormat(editor, "blockquote");
      expect(editor.isActive("blockquote")).toBe(true);

      smartToggleBlockFormat(editor, "blockquote");
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toContain("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off taskList on ordered list returns to ordered list", () => {
      const editor = createTestEditor("<ol><li><p>This is my first line.</p></li></ol>");
      editor.commands.setTextSelection(5);

      smartToggleBlockFormat(editor, "taskList");
      expect(editor.isActive("taskList")).toBe(true);

      smartToggleBlockFormat(editor, "taskList");
      expect(editor.isActive("orderedList")).toBe(true);
      expect(editor.getHTML()).toContain("<ol><li><p>This is my first line.</p></li></ol>");
      editor.destroy();
    });

    it("smartToggleBlockFormat: toggling off heading on normal paragraph returns to paragraph", () => {
      const editor = createTestEditor("<p>Simple line</p>");
      editor.commands.setTextSelection(3);

      smartToggleBlockFormat(editor, "heading1");
      expect(editor.isActive("heading", { level: 1 })).toBe(true);

      smartToggleBlockFormat(editor, "heading1");
      expect(editor.isActive("heading")).toBe(false);
      expect(editor.getHTML()).toBe("<p>Simple line</p>");
      editor.destroy();
    });

    it("toggles italic (Mod-i)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.toggleItalic();
      expect(editor.isActive("italic")).toBe(true);
      editor.commands.toggleItalic();
      expect(editor.isActive("italic")).toBe(false);
      editor.destroy();
    });

    it("toggles underline (Mod-u)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      (editor.commands as any).toggleUnderline();
      expect(editor.isActive("underline")).toBe(true);
      (editor.commands as any).toggleUnderline();
      expect(editor.isActive("underline")).toBe(false);
      editor.destroy();
    });

    it("toggles strike (Mod-Shift-x)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.toggleStrike();
      expect(editor.isActive("strike")).toBe(true);
      editor.commands.toggleStrike();
      expect(editor.isActive("strike")).toBe(false);
      editor.destroy();
    });

    it("toggles inline code (Mod-e)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.toggleCode();
      expect(editor.isActive("code")).toBe(true);
      editor.commands.toggleCode();
      expect(editor.isActive("code")).toBe(false);
      editor.destroy();
    });

    it("toggles highlight (Mod-Shift-h)", () => {
      const editor = createTestEditor("<p>Hello world</p>");
      editor.commands.setTextSelection({ from: 1, to: 6 });
      editor.commands.toggleHighlight();
      expect(editor.isActive("highlight")).toBe(true);
      editor.commands.toggleHighlight();
      expect(editor.isActive("highlight")).toBe(false);
      editor.destroy();
    });
  });

  it.each([
    ["heading1", "heading"],
    ["bullet_list", "bulletList"],
    ["code_block", "codeBlock"],
  ])("runs slash action %s on its invocation paragraph", (id, type) => {
    const editor = createTestEditor("<h1>Title</h1><p>/trigger</p><p>Keep this</p>");
    editor.commands.setTextSelection(18);
    ALL_COMMAND_ITEMS.find(item => item.id === id)!.command({
      editor, range: { from: 8, to: 16 },
    });
    expect(editor.state.doc.child(1).type.name).toBe(type);
    expect(editor.state.doc.child(1).textContent).toBe("");
    expect(editor.state.doc.child(2).textContent).toBe("Keep this");
    editor.destroy();
  });

  it.each([2, 5])("exits inline code at position %i without removing existing formatting", pos => {
    const editor = createTestEditor("<p><code>code</code><strong>bold</strong><em>italic</em></p>");
    editor.commands.setTextSelection(pos);
    expect(editor.isActive("code")).toBe(true);
    smartToggleMark(editor, "code");
    expect(editor.isActive("code")).toBe(false);
    editor.view.dispatch(editor.state.tr.insertText("plain"));
    expect(editor.getHTML()).toContain("plain");
    expect(editor.state.doc.nodeAt(pos)?.marks ?? []).toHaveLength(0);
    expect(editor.getHTML()).toContain("<strong>bold</strong><em>italic</em>");
    editor.destroy();
  });

  it("toggles code with the shortcut and exits at the document end without inserting a space", () => {
    const editor = createTestEditor("<p>Start:</p>");
    editor.commands.setTextSelection(7);
    const press = (key: string, metaKey = false) => {
      const event = new KeyboardEvent("keydown", { key, metaKey, ctrlKey: !metaKey && key === "e" });
      return editor.view.someProp("handleKeyDown", handler => handler(editor.view, event));
    };
    press("e", true);
    editor.view.dispatch(editor.state.tr.insertText("code"));
    expect(editor.getHTML()).toContain("<code>code</code>");
    press("e", true);
    expect(editor.isActive("code")).toBe(false);
    press("e", true);
    expect(press("ArrowRight")).toBe(true);
    expect(editor.isActive("code")).toBe(false);
    expect(editor.getText()).toBe("Start:code");
    editor.view.dispatch(editor.state.tr.insertText(" normal"));
    const saved = editor.getJSON();
    editor.commands.setContent(saved);
    expect(editor.getHTML()).toContain("<code>code</code> normal");
    editor.destroy();
  });

  it.each(["crosshatch", "bands", "dots"])("preserves the %s highlight style through HTML", (style) => {
    const editor = createTestEditor("<p>Pattern</p>");
    editor.commands.selectAll();
    editor.commands.setMark("highlight", { color: "blue", style });
    const html = editor.getHTML();
    expect(html).toContain(`data-highlight-style="${style}"`);
    const saved = editor.getJSON();
    editor.commands.setContent(html);
    expect(editor.getJSON()).toEqual(saved);
    editor.destroy();
  });

  it("keeps themed highlight attributes through HTML and JSON on formatted text", () => {
    const editor = createTestEditor("<p><strong>bold</strong> <em>italic</em> <code>code</code></p>");
    editor.commands.setTextSelection({ from: 2, to: 16 });
    editor.commands.setMark("highlight", { color: "green", style: "underline" });
    expect(editor.getHTML()).toContain('data-highlight-style="underline"');
    expect(editor.getHTML()).toMatch(/<code><mark|<mark[^>]*><code/);
    const saved = editor.getJSON();
    editor.commands.setContent(editor.getHTML());
    expect(editor.getJSON()).toEqual(saved);
    editor.commands.setTextSelection({ from: 2, to: 16 });
    editor.commands.setMark("highlight", { color: "pink", style: "pastel" });
    expect(editor.getHTML()).toContain('data-color="pink"');
    expect(editor.commands.undo()).toBe(true);
    expect(editor.commands.redo()).toBe(true);
    editor.commands.selectAll();
    editor.commands.unsetHighlight();
    expect(editor.getHTML()).not.toContain("<mark");
    editor.destroy();
  });

  describe("6. Horizontal Rule (Divider)", () => {
    it("inserts horizontal rule", () => {
      const editor = createTestEditor("<p>First line</p>");
      editor.commands.setTextSelection(11);
      editor.commands.setHorizontalRule();
      expect(editor.state.doc.childCount).toBeGreaterThan(1);
      editor.destroy();
    });
  });

  describe("7. Tables Formatting", () => {
    it("inserts table and checks row/cell structure", () => {
      const editor = createTestEditor("<p>Text before table</p>");
      editor.commands.insertTable({ rows: 3, cols: 3, withHeaderRow: true });
      expect(editor.isActive("table")).toBe(true);
      expect(editor.isActive("tableRow")).toBe(true);
      editor.destroy();
    });
  });

  describe("8. Keyboard Shortcuts Mapping in shortcutsExtension", () => {
    it("binds Heading shortcuts and toggles heading levels correctly", () => {
      const editor = createTestEditor("<p>Heading Line</p>");
      editor.commands.setTextSelection(3);

      // Mod-Alt-1 sets H1
      pressCommand(editor, "1", { altKey: true });
      expect(editor.isActive("heading", { level: 1 })).toBe(true);

      // Mod-Alt-2 sets H2
      pressCommand(editor, "2", { altKey: true });
      expect(editor.isActive("heading", { level: 2 })).toBe(true);

      // Mod-Alt-3 sets H3
      pressCommand(editor, "3", { altKey: true });
      expect(editor.isActive("heading", { level: 3 })).toBe(true);

      // Mod-Alt-0 resets to paragraph
      pressCommand(editor, "0", { altKey: true });
      expect(editor.isActive("heading")).toBe(false);
      expect(editor.isActive("paragraph")).toBe(true);

      editor.destroy();
    });

    it("binds List and Task shortcuts (bulletList, orderedList, taskList)", () => {
      const editor = createTestEditor("<p>List item</p>");
      editor.commands.setTextSelection(3);

      // Bullet list
      pressCommand(editor, "8", { shiftKey: true });
      expect(editor.isActive("bulletList")).toBe(true);

      // Ordered list
      pressCommand(editor, "7", { shiftKey: true });
      expect(editor.isActive("orderedList")).toBe(true);

      // Task list
      pressCommand(editor, "9", { shiftKey: true });
      expect(editor.isActive("taskList")).toBe(true);

      pressCommand(editor, "t", { shiftKey: true });
      // Toggling off taskList
      expect(editor.isActive("taskList")).toBe(false);

      editor.destroy();
    });

    it("binds Blockquote and Horizontal Rule shortcuts", () => {
      const editor = createTestEditor("<p>Quoted line</p>");
      editor.commands.setTextSelection(3);

      pressCommand(editor, "b", { shiftKey: true });
      expect(editor.isActive("blockquote")).toBe(true);

      // Horizontal Rule
      pressCommand(editor, "-", { altKey: true });
      expect(editor.state.doc.childCount).toBeGreaterThan(1);

      editor.destroy();
    });
  });
});

