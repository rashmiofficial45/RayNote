// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { SearchExtension, searchPluginKey, type SearchStorage } from "../searchExtension";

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

function largeSearchViewport(content: string) {
  vi.useFakeTimers();
  const viewport = document.createElement("div");
  viewport.dataset.scrollContainer = "";
  editor = new Editor({ element: viewport, extensions: [StarterKit, SearchExtension], content });
  const rect = new DOMRect(0, 0, 500, 400);
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(editor.view.dom, "getBoundingClientRect").mockReturnValue(rect);
  const search = (editor.storage as { search?: SearchStorage }).search!;
  const highlighted = () => searchPluginKey.getState(editor.state).find().map((hit: Decoration) => hit.from);
  return { viewport, search, highlighted };
}

it("paints visible hits on scroll without moving the selection or dropping offscreen matches", () => {
  const { viewport, search, highlighted } = largeSearchViewport("<p>cat</p>".repeat(1000));
  let first = 0;
  const locate = vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }) =>
    ({ pos: search.results[first + (top > 200 ? 20 : 0)].from, inside: -1 }));
  const doc = editor.state.doc;
  editor.commands.setSearchTerm("cat");
  vi.advanceTimersByTime(25);
  expect(search.results).toHaveLength(1000);
  expect(highlighted().length).toBeLessThan(200);
  first = 650;
  locate.mockClear();
  for (let i = 0; i < 6; i++) viewport.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(25);
  expect(locate).toHaveBeenCalledTimes(2);
  expect(highlighted()).toContain(search.results[660].from);
  expect(highlighted()).not.toContain(search.results[40].from);
  expect(highlighted()).toContain(search.results[0].from);
  expect(editor.state.selection.from).toBe(search.results[0].from);
  expect(editor.state.doc).toBe(doc);

  editor.commands.previousSearchResult();
  expect(editor.state.selection.from).toBe(search.results[999].from);
  expect(highlighted()).toContain(search.results[999].from);
  expect(highlighted()).not.toContain(search.results[0].from);
  expect(editor.view.dom.querySelectorAll(".search-match-active")).toHaveLength(1);
  expect(editor.commands.replaceCurrentResult("dog")).toBe(true);
  expect(editor.state.doc.lastChild?.textContent).toBe("dog");
  expect(search.results).toHaveLength(999);
  expect(editor.commands.replaceAllResults("fox")).toBe(true);
  expect(editor.state.doc.textContent).toBe("fox".repeat(999) + "dog");
  editor.commands.undo();
  expect(editor.state.doc.textContent).toBe("cat".repeat(999) + "dog");
});

it("tracks a horizontal code scroll and cancels queued paint work on clear", () => {
  const { viewport, search, highlighted } = largeSearchViewport("<pre><code>" + "cat ".repeat(1000) + "</code></pre><p>end</p>");
  vi.spyOn(editor.view, "posAtCoords").mockImplementation(({ top }) =>
    ({ pos: top > 200 ? 4001 : 1, inside: 0 }));
  let scroll = 0;
  vi.spyOn(editor.view, "coordsAtPos").mockImplementation(pos =>
    ({ left: pos * 8 - scroll, right: pos * 8 - scroll, top: 60, bottom: 80 }));
  editor.commands.setSearchTerm("cat");
  vi.advanceTimersByTime(25);
  const code = viewport.querySelector("pre")!;
  scroll = 16000;
  code.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(25);
  expect(highlighted()).toContain(search.results[505].from);
  expect(highlighted().length).toBeLessThan(200);
  code.dispatchEvent(new Event("scroll"));
  editor.commands.clearSearch();
  const dispatch = vi.spyOn(editor.view, "dispatch");
  viewport.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(200);
  expect(dispatch).not.toHaveBeenCalled();
  expect(highlighted()).toHaveLength(0);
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
