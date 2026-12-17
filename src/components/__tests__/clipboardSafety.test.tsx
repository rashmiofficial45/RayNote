// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import App from "../../App";
import * as clip from "../../lib/clipboard";
import { noteCache } from "../../lib/noteCache";
import { invoke } from "@tauri-apps/api/core";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { redoDepth, undoDepth } from "@tiptap/pm/history";
import { ensureLanguageLoaded } from "../../editor/extensions";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onFocusChanged: vi.fn().mockResolvedValue(() => {}),
    listen: vi.fn().mockResolvedValue(() => {}),
    isFocused: vi.fn().mockResolvedValue(true),
    setFocus: vi.fn().mockResolvedValue(undefined),
  }),
}));

describe("Editor context menu and Find Bar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    noteCache.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function wait(ms = 400) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  async function openEditor() {
    const notes = ["a", "b"].map(id => ({
      id, title: id, preview: id, is_pinned: false, created_at: "2026-01-01", updated_at: "2026-01-01",
      content: JSON.stringify({
        type: "doc",
        content: (id === "a" ? ["Alpha Bravo", "Charlie Delta"] : ["Other Note"])
          .map(text => ({ type: "paragraph", content: [{ type: "text", text }] })),
      }),
    }));
    const saves: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args: any) => {
      if (command === "get_all_notes" || command === "get_recent_notes") return notes;
      if (command === "get_note") return notes.find(n => n.id === args.id);
      if (command === "get_adjacent_note") return "b";
      if (command === "update_note") {
        saves.push(args.content);
        return "2026-01-02";
      }
    });
    vi.stubGlobal("ClipboardItem", undefined);
    const copy = vi.spyOn(clip, "copyToClipboard").mockResolvedValue(true);
    const read = vi.spyOn(clip, "readFromClipboard").mockResolvedValue("");
    await act(async () => root.render(<App />));
    await wait();
    const editor: TiptapEditor = Reflect.get(window, "__RAYNOTE_EDITOR__");
    const initial = "Alpha Bravo\n\nCharlie Delta";
    expect(editor.getText()).toBe(initial);
    vi.spyOn(editor.view, "posAtCoords").mockReturnValue({ pos: 3, inside: 0 });

    async function choose(id: string) {
      await act(async () => {
        editor.view.dom.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
      });
      const item = document.querySelector<HTMLElement>(`[data-menu-item-id="${id}"]`)!;
      expect(item).toBeTruthy();
      await act(async () => item.click());
    }
    return { editor, initial, choose, copy, read, saves };
  }

  it("copies and cuts Select All blocks even with a collapsed text selection", async () => {
    const { editor, choose, copy, initial } = await openEditor();
    await choose("selectAll");
    await choose("copy");
    expect(copy).toHaveBeenCalledWith(initial);
    await choose("cut");
    expect(copy).toHaveBeenNthCalledWith(2, initial);
    expect(editor.getText().trim()).toBe("");
  });

  it.each(["text", "blocks"])("never deletes %s after a failed Cut", async type => {
    const { editor, choose, copy, initial, saves } = await openEditor();
    copy.mockResolvedValue(false);
    if (type === "blocks") await choose("selectAll");
    else act(() => { editor.commands.setTextSelection({ from: 1, to: 6 }); });
    await choose("cut");
    await wait(900);
    expect(copy).toHaveBeenCalledOnce();
    expect(editor.getText()).toBe(initial);
    expect(saves).toEqual([]);
  });

  it("does not cut a new selection after a slow write", async () => {
    const { editor, choose, copy, initial, saves } = await openEditor();
    let done!: (v: boolean) => void;
    copy.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    act(() => { editor.commands.setTextSelection({ from: 1, to: 6 }); });
    await choose("cut");
    act(() => { editor.commands.setTextSelection({ from: 7, to: 12 }); });
    await act(async () => done(true));
    await wait(900);
    expect(copy).toHaveBeenCalledWith("Alpha");
    expect(editor.getText()).toBe(initial);
    expect(saves).toEqual([]);
  });

  it("discards a pending paste when switching notes in the same editor", async () => {
    const { editor, choose, read, saves } = await openEditor();
    let done!: (v: string) => void;
    read.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    await choose("paste");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
    });
    await wait();
    expect(editor.getText()).toBe("Other Note");
    await act(async () => done("Clipboard Text"));
    await wait(900);
    expect(editor.getText()).toBe("Other Note");
    expect(saves).toEqual([]);
  });

  it("pastes literal markup, spaces and line breaks into code", async () => {
    const { editor, choose, read } = await openEditor();
    read.mockResolvedValue("<div>hi</div>\r\n  world");
    act(() => { editor.commands.setTextSelection(3); editor.commands.toggleCodeBlock(); });
    await choose("paste");
    expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(editor.state.doc.firstChild?.textContent).toBe("Al<div>hi</div>\n  worldpha Bravo");
    expect(editor.state.doc.childCount).toBe(2);
  });

  it.each(["codeBlock", "paragraph"])("keeps exact %s text for keyboard & menu copy", async type => {
    const { editor, choose, copy } = await openEditor();
    const selected = type === "codeBlock" ? "  let x = 1;\n  " : "  test  ";
    act(() => {
      editor.commands.setContent({
        type: "doc",
        content: [{ type, content: [{ type: "text", text: selected + "more" }] }],
      });
      editor.commands.setTextSelection({ from: 1, to: selected.length + 1 });
    });
    const data = new DataTransfer();
    const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data });
    act(() => { editor.view.dom.dispatchEvent(event); });
    expect(data.getData("text/plain")).toBe(selected);
    await choose("copy");
    expect(copy).toHaveBeenCalledWith(selected);
  });

  it("keeps selected blocks if the note becomes read-only during Cut", async () => {
    const { editor, choose, copy, initial } = await openEditor();
    let done!: (v: boolean) => void;
    copy.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    await choose("selectAll");
    await choose("cut");
    act(() => { editor.setEditable(false); });
    await act(async () => done(true));
    expect(editor.getText()).toBe(initial);
  });

  it("preserves highlighted code and links, then clears both history stacks on note switch", async () => {
    await ensureLanguageLoaded("javascript");
    const { editor } = await openEditor();
    act(() => {
      editor.commands.setContent(
        '<p>cat</p><h2><a href="https://example.test">middle</a></h2>' +
        '<pre><code class="language-javascript">const answer = 42;</code></pre><p>cat</p>',
      );
      editor.commands.setSearchTerm("cat");
      editor.commands.replaceAllResults("kitten");
      editor.commands.clearSearch();
    });
    const checkMiddle = () => {
      expect(editor.view.dom.querySelector("h2 a")?.textContent).toBe("middle");
      expect(editor.view.dom.querySelector(".hljs-keyword")?.textContent).toBe("const");
    };
    expect(editor.state.selection.empty).toBe(true);
    checkMiddle();
    act(() => { editor.commands.undo(); });
    checkMiddle();
    expect(undoDepth(editor.state)).toBeGreaterThan(0);
    expect(redoDepth(editor.state)).toBeGreaterThan(0);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
    });
    await wait();
    expect(editor.getText()).toBe("Other Note");
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
  });

  it("advances Replace past a replacement containing the search term", async () => {
    const { editor, choose } = await openEditor();
    await choose("selectAll");
    expect(editor.view.dom.querySelector("[data-block-selected]")).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true, cancelable: true }));
    });
    await wait(30);
    await act(async () => container.querySelector<HTMLButtonElement>('[title="Toggle Replace"]')!.click());
    const [query, replace] = Array.from(container.querySelectorAll<HTMLInputElement>(".find-bar-input"));
    const put = (input: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    put(query, "a");
    expect(editor.view.dom.querySelector("[data-block-selected]")).toBeNull();
    put(replace, "aa");
    const button = container.querySelector<HTMLButtonElement>(".find-replace-action-btn")!;
    await act(async () => button.click());
    await wait(250);
    await act(async () => button.click());
    expect(editor.getText()).toBe("aalphaa Bravo\n\nCharlie Delta");
  });
});
