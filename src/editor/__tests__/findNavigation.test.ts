// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { SearchExtension, searchPluginKey } from "../searchExtension";

let editor: Editor;
afterEach(() => {
  editor?.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function search(content: string) {
  editor = new Editor({ extensions: [StarterKit, SearchExtension], content });
  editor.commands.setSearchTerm("cat");
}

function checkActive(index: number, count: number) {
  const all = editor.view.dom.querySelectorAll(".search-match");
  expect(all).toHaveLength(count);
  expect(searchPluginKey.getState(editor.state).find()).toHaveLength(count);
  expect(editor.view.dom.querySelectorAll(".search-match-active")).toHaveLength(1);
  expect(all[index].classList.contains("search-match-active")).toBe(true);
}

it("reuses matches and only patches two highlights per navigation, including wraparound", () => {
  search("<p>cat cat cat</p>".repeat(100));
  const create = vi.spyOn(DecorationSet, "create");
  const inline = vi.spyOn(Decoration, "inline");
  const scan = vi.spyOn(editor.state.doc, "descendants");
  editor.commands.previousSearchResult();
  checkActive(299, 300);
  editor.commands.nextSearchResult();
  checkActive(0, 300);
  editor.commands.nextSearchResult();
  checkActive(1, 300);
  expect(scan).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(inline.mock.calls.length).toBeLessThanOrEqual(12);
});

it("uses fresh offsets before the debounce and cancels the obsolete rescan", () => {
  vi.useFakeTimers();
  search("<p>cat cat cat</p>");
  editor.commands.insertContentAt(1, "hello ");
  editor.commands.nextSearchResult();
  expect(editor.state.selection.from).toBe(11);
  checkActive(1, 3);
  const scan = vi.spyOn(editor.state.doc, "descendants");
  vi.advanceTimersByTime(160);
  expect(scan).not.toHaveBeenCalled();
  editor.commands.replaceCurrentResult("dog");
  expect(editor.getText()).toBe("hello cat dog cat");
  checkActive(1, 2);
  editor.commands.undo();
  editor.commands.previousSearchResult();
  checkActive(0, 3);
});

it("rebuilds decorations when switching queries inside a single transaction", () => {
  search("<p>dog cat dog</p>");
  editor.chain().setSearchTerm("dog").nextSearchResult().run();
  checkActive(1, 2);
  editor.chain().nextSearchResult().previousSearchResult().run();
  checkActive(1, 2);
  editor.commands.clearSearch();
  expect(editor.view.dom.querySelector(".search-match")).toBeNull();
});

it("targets the occurrence selected when opening Find", () => {
  search("<p>cat cat cat</p>");
  editor.commands.setTextSelection({ from: 5, to: 8 });
  editor.commands.setSearchTerm("cat", { rememberSelection: true });
  editor.commands.replaceCurrentResult("dog");
  expect(editor.getText()).toBe("cat dog cat");
});

it.each([0, 160])("replaces the highlighted hit after a new earlier match (%i ms)", delay => {
  vi.useFakeTimers();
  search("<p>cat cat</p>");
  editor.commands.nextSearchResult();
  editor.commands.insertContentAt(1, "cat ");
  vi.advanceTimersByTime(delay);
  editor.commands.replaceCurrentResult("dog");
  expect(editor.getText()).toBe("cat cat dog");
});

it("does not replace another occurrence when the highlighted text was just deleted", () => {
  vi.useFakeTimers();
  search("<p>cat cat</p>");
  editor.commands.deleteSelection();
  expect(editor.commands.replaceCurrentResult("dog")).toBe(false);
  expect(editor.getText()).toBe(" cat");
  vi.advanceTimersByTime(160);
  checkActive(0, 1);
});

it("undoes a single replacement separately from rapid typing around it", () => {
  search("<p>ca</p>");
  editor.commands.insertContentAt(3, "t");
  editor.commands.setSearchTerm("cat");
  editor.commands.replaceCurrentResult("dog");
  editor.commands.clearSearch();
  editor.commands.insertContent("!");
  expect(editor.getText()).toBe("dog!");
  editor.commands.undo();
  expect(editor.getText()).toBe("dog");
  editor.commands.undo();
  expect(editor.getText()).toBe("cat");
  editor.commands.undo();
  expect(editor.getText()).toBe("ca");
});
