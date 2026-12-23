// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { Editor } from "@tiptap/core";
import { getExtensions } from "../../editor/extensions";
import { FindBar } from "../FindBar";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("FindBar In-Note Search & Replace UI Component", () => {
  let container: HTMLDivElement;
  let root: Root;
  let editor: Editor;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    editor = new Editor({
      extensions: getExtensions(),
      content: "<p>The quick brown fox jumps over the lazy dog. The fox is quick.</p>",
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    editor?.destroy();
    vi.restoreAllMocks();
  });

  function openFind() {
    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });
    return container.querySelector<HTMLInputElement>(".find-bar-input")!;
  }

  it.each(["<p>Data</p><p>Base</p>", "<p>Data<br>Base</p>"])(
    "does not search across line boundaries in %s", prefix => {
      editor.commands.setContent(prefix + "<p>Database</p>");
      const doc = editor.state.doc;
      editor.commands.setTextSelection({ from: 1, to: doc.content.size - doc.lastChild!.nodeSize - 1 });
      expect(openFind().value).toBe("");
      expect(editor.commands.replaceCurrentResult("Table")).toBe(false);
      expect(editor.state.doc.eq(doc)).toBe(true);
    }
  );

  function escape(input: HTMLInputElement) {
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
  }

  it("restores a backward selection after navigating to another hit", () => {
    editor.commands.setTextSelection({ from: 10, to: 5 });
    const input = openFind();
    act(() => { editor.commands.nextSearchResult(); });
    expect(editor.state.selection.from).toBeGreaterThan(10);
    escape(input);
    expect(editor.state.selection).toMatchObject({ anchor: 10, head: 5 });
  });

  it("maps the original caret through Replace All and preserves separate typing and undo", () => {
    const before = editor.getText();
    editor.commands.setTextSelection(before.length + 1);
    const input = openFind();
    act(() => {
      editor.commands.setSearchTerm("fox");
      editor.commands.replaceAllResults("squirrel");
    });
    escape(input);
    const after = before.replace(/fox/g, "squirrel");
    act(() => { editor.commands.insertContent("!"); });
    expect(editor.getText()).toBe(after + "!");
    act(() => { editor.commands.undo(); });
    expect(editor.getText()).toBe(after);
    act(() => { editor.commands.undo(); });
    expect(editor.getText()).toBe(before);
  });

  it("respects a user moving the caret while Find is open", () => {
    editor.commands.setTextSelection(4);
    const input = openFind();
    act(() => {
      editor.commands.setSearchTerm("fox");
      editor.commands.setTextSelection(12);
      editor.commands.nextSearchResult();
    });
    escape(input);
    expect(editor.state.selection).toMatchObject({ from: 12, to: 12 });
  });

  it("does not restore an old range after swapping documents in place", () => {
    editor.commands.setTextSelection({ from: 10, to: 5 });
    const input = openFind();
    act(() => {
      editor.commands.setContent("<p>new</p>", { emitUpdate: false });
      editor.commands.setTextSelection(2);
      editor.commands.setSearchTerm("new");
    });
    escape(input);
    act(() => { editor.commands.insertContent("!"); });
    expect(editor.getText()).toBe("n!ew");
  });

  it("renders nothing when isOpen is false", () => {
    act(() => {
      root.render(<FindBar isOpen={false} onClose={vi.fn()} editor={editor} />);
    });

    expect(container.querySelector(".find-bar-container")).toBeNull();
  });

  it("renders search input and controls when isOpen is true", () => {
    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });

    const searchInput = container.querySelector(".find-bar-input") as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    expect(searchInput.placeholder).toContain("Find in note");
    expect(document.activeElement).toBe(searchInput);
  });

  it("selects the prefilled query immediately when Find opens", () => {
    // Select "quick" in the note before opening Find.
    editor.commands.setTextSelection({ from: 5, to: 10 });
    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });

    const input = container.querySelector<HTMLInputElement>(".find-bar-input")!;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("quick");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("quick".length);
  });

  it("typing search query triggers setSearchTerm and updates search storage", () => {
    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });

    const searchInput = container.querySelector(".find-bar-input") as HTMLInputElement;
    act(() => {
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      )?.set;
      nativeInputValueSetter?.call(searchInput, "fox");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const searchStorage = (editor.storage as any).search;
    expect(searchStorage.searchTerm).toBe("fox");
    expect(searchStorage.results.length).toBe(2);
  });

  it("pressing Escape closes FindBar and clears search", () => {
    const onClose = vi.fn();
    // First set a search term
    editor.commands.setSearchTerm("fox");
    expect((editor.storage as any).search.searchTerm).toBe("fox");

    act(() => {
      root.render(<FindBar isOpen={true} onClose={onClose} editor={editor} />);
    });

    const searchInput = container.querySelector(".find-bar-input") as HTMLInputElement;
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });

    expect(onClose).toHaveBeenCalled();
    expect((editor.storage as any).search.searchTerm).toBe("");
  });

  it("reveals the first offscreen match while typing and navigates without blurring search", async () => {
    const viewport = document.createElement("div");
    viewport.dataset.scrollContainer = "";
    viewport.appendChild(editor.view.dom);
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 500));

    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });
    // Put the actual editor viewport alongside FindBar, as in the app.
    container.appendChild(viewport);
    vi.spyOn(container.querySelector(".find-bar-container")!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(200, 56, 300, 40));
    const input = container.querySelector<HTMLInputElement>(".find-bar-input")!;
    input.focus();
    const firstFoxPosition = editor.state.doc.firstChild!.textContent.indexOf("fox") + 1;
    vi.spyOn(editor.view, "coordsAtPos").mockImplementation((pos) => {
      const top = (pos === firstFoxPosition ? 800 : 1300) - viewport.scrollTop;
      return { top, bottom: top + 20, left: 20, right: 20 };
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "fox");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("1 of 2");
    expect(viewport.scrollTop).toBeGreaterThan(400);
    const enter = (shiftKey = false) => act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }));
    });

    await enter();
    expect(container.textContent).toContain("2 of 2");
    expect(viewport.scrollTop).toBeGreaterThan(850);
    expect(document.activeElement).toBe(input);

    await enter(true);
    expect(container.textContent).toContain("1 of 2");
    expect(viewport.scrollTop).toBeLessThan(700);
    expect(document.activeElement).toBe(input);
  });


  it.each([true, false])("uses smooth nearby navigation only when motion is allowed (reduce %s)", reduce => {
    const viewport = document.createElement("div");
    viewport.dataset.scrollContainer = "";
    viewport.appendChild(editor.view.dom);
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 500));
    vi.spyOn(viewport, "clientHeight", "get").mockReturnValue(500);
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(media, "matches", "get").mockReturnValue(reduce);
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    editor.commands.setTextSelection({ from: 5, to: 10 });
    const input = openFind();
    container.appendChild(viewport);
    vi.spyOn(editor.view, "coordsAtPos").mockReturnValue({ top: 540, bottom: 560, left: 12, right: 12 });
    const scroll = vi.spyOn(viewport, "scrollTo").mockImplementation(() => {});
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    if (reduce) {
      expect(viewport.scrollTop).toBe(300);
      expect(scroll).not.toHaveBeenCalled();
    } else {
      expect(scroll).toHaveBeenCalledWith({ top: 300, behavior: "smooth" });
      escape(input);
      expect(scroll).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
    }
  });

  it("clicking close button invokes onClose", () => {
    const onClose = vi.fn();

    act(() => {
      root.render(<FindBar isOpen={true} onClose={onClose} editor={editor} />);
    });

    const closeBtn = container.querySelector(".find-bar-btn.close") as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();

    act(() => {
      closeBtn.click();
    });

    expect(onClose).toHaveBeenCalled();
  });

  it("toggles replace row when replace toggle button is clicked", () => {
    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });

    expect(container.querySelector(".replace-row")).toBeNull();

    const replaceToggleBtn = container.querySelector("button[title='Toggle Replace']") as HTMLButtonElement;
    expect(replaceToggleBtn).not.toBeNull();

    replaceToggleBtn.focus();
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => { replaceToggleBtn.dispatchEvent(enter); });
    // WebKit's default Enter action must be allowed to activate a focused button.
    expect(enter.defaultPrevented).toBe(false);

    // Open replace row
    act(() => {
      replaceToggleBtn.click();
    });

    expect(container.querySelector(".replace-row")).not.toBeNull();
    const replaceInput = container.querySelector(".replace-row .find-bar-input") as HTMLInputElement;
    expect(replaceInput.placeholder).toContain("Replace with");

    // Close replace row
    act(() => {
      replaceToggleBtn.click();
    });

    expect(container.querySelector(".replace-row")).toBeNull();
  });

  it("does not navigate or replace when Return confirms an IME candidate", () => {
    editor.commands.setTextSelection({ from: 5, to: 10 });
    const doc = editor.state.doc;
    openFind();
    act(() => { container.querySelector<HTMLButtonElement>('[title="Toggle Replace"]')!.click(); });
    for (const input of container.querySelectorAll("input")) {
      act(() => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
      });
      expect(editor.state.selection.from).toBe(5);
      expect(editor.state.doc).toBe(doc);
    }
  });

  it("pressing Enter in replace input does not bubble and skip the next match (R16)", () => {
    editor.commands.setContent("<p>fox fox fox</p>");
    editor.commands.setSearchTerm("fox");
    expect((editor.storage as any).search?.results).toHaveLength(3);

    act(() => {
      root.render(<FindBar isOpen={true} onClose={vi.fn()} editor={editor} />);
    });

    const replaceToggleBtn = container.querySelector("button[title='Toggle Replace']") as HTMLButtonElement;
    act(() => {
      replaceToggleBtn.click();
    });

    const replaceInput = container.querySelector(".replace-row .find-bar-input") as HTMLInputElement;
    const keydownEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      replaceInput.dispatchEvent(keydownEvent);
    });

    // After single replace-on-Enter:
    // It should replace 1 instance of 'fox', leaving 2 matches
    expect((editor.storage as any).search?.results).toHaveLength(2);
    // And current index should be 0 (the first remaining match), NOT skipped to 1
    expect((editor.storage as any).search?.currentIndex).toBe(0);
  });
});
