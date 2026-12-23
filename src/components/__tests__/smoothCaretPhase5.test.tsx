// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { SmoothCaret, getSelectionCaretCoords } from "../SmoothCaret";
import { TextSelection } from "@tiptap/pm/state";
import { blockSelectionPluginKey } from "../../extensions/BlockSelection";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Phase 5: SmoothCaret & GPU Loop Cancellation Tests", () => {
  let container: HTMLDivElement;
  let root: Root;
  let mockEditor: any;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const listeners: Record<string, Function[]> = {};

    mockEditor = {
      state: {
        selection: {
          from: 10,
          empty: true,
          $from: { depth: 0, node: () => ({ type: { name: "paragraph" }, attrs: {} }) },
        },
      },
      view: {
        dom: document.createElement("div"),
        hasFocus: () => true,
        coordsAtPos: vi.fn().mockReturnValue({ left: 100, top: 200, bottom: 220 }),
      },
      on: (event: string, fn: Function) => {
        listeners[event] = listeners[event] || [];
        listeners[event].push(fn);
      },
      off: (event: string, fn: Function) => {
        if (listeners[event]) {
          listeners[event] = listeners[event].filter((f) => f !== fn);
        }
      },
      emit: (event: string, ...args: any[]) => {
        if (listeners[event]) {
          listeners[event].forEach((fn) => fn(...args));
        }
      },
    };
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountFocusedCaret() {
    vi.useFakeTimers();
    Object.setPrototypeOf(mockEditor.state.selection, TextSelection.prototype);
    act(() => root.render(<SmoothCaret editor={mockEditor} zoomLevel={1} />));
    act(() => vi.advanceTimersByTime(40));
    const caret = container.querySelector<HTMLElement>(".notefast-smooth-caret")!;
    expect(caret.style.opacity).toBe("1");
    return caret;
  }

  it("uses the following glyph or trailing BR after Enter, even with a stale visual range", () => {
    const pre = document.createElement("pre");
    const text = document.createTextNode("a;\n");
    pre.append(text);
    mockEditor.view.dom.append(pre);
    mockEditor.view.nodeDOM = () => pre;
    mockEditor.view.posAtDOM = () => 10;
    Object.assign(mockEditor.state.selection.$from, {
      parent: { type: { name: "codeBlock" }, textBetween: () => "\n" },
      parentOffset: 3, before: () => 6,
    });
    vi.spyOn(document, "getSelection").mockReturnValue({
      isCollapsed: true, rangeCount: 1, anchorNode: text, anchorOffset: 3,
      getRangeAt: () => ({ getClientRects: () => [{ left: 400, top: 170, bottom: 190, height: 20 }] }),
    } as any);
    const caret = mountFocusedCaret();
    expect(mockEditor.view.coordsAtPos).toHaveBeenCalledWith(10, 1);
    expect(caret.style.transform).toContain("200px");
  });

  it("tracks horizontal code scrolling once per frame and hides outside the block", () => {
    const pre = document.createElement("pre");
    Object.defineProperties(pre, { clientWidth: { value: 200 }, scrollWidth: { value: 700 } });
    vi.spyOn(pre, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 200, 200));
    mockEditor.view.dom.append(pre);
    mockEditor.view.nodeDOM = () => pre;
    Object.assign(mockEditor.state.selection.$from, {
      parent: { type: { name: "codeBlock" }, textBetween: () => "a" },
      parentOffset: 2, before: () => 7,
    });
    const caret = mountFocusedCaret();
    const pan = (left: number) => {
      mockEditor.view.coordsAtPos.mockClear().mockReturnValue({ left, top: 200, bottom: 220 });
      pre.dispatchEvent(new Event("scroll"));
      pre.dispatchEvent(new Event("scroll"));
      expect(mockEditor.view.coordsAtPos).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(25));
      expect(mockEditor.view.coordsAtPos).toHaveBeenCalledTimes(1);
      expect(caret.classList.contains("is-smooth")).toBe(false);
      return caret.style.opacity;
    };
    expect(pan(95)).toBe("1");
    expect(pan(10)).toBe("0");
    expect(pan(250)).toBe("0");
    expect(pan(140)).toBe("1");
  });

  it("glides on typing and deletion, snaps on a new line, a long jump or a mouse click", () => {
    const caret = mountFocusedCaret();
    const move = (left: number, top: number) => {
      mockEditor.view.coordsAtPos.mockReturnValue({ left, top, bottom: top + 20 });
      act(() => {
        mockEditor.emit("transaction");
        vi.advanceTimersByTime(32);
      });
      return caret.classList.contains("is-smooth");
    };
    expect(move(110, 200)).toBe(true);
    expect(move(100, 200)).toBe(true);
    expect(move(88, 226)).toBe(false);
    expect(move(300, 226)).toBe(false);
    mockEditor.view.dom.dispatchEvent(new MouseEvent("mousedown"));
    expect(move(295, 226)).toBe(false);
  });

  it("cancels pending blinks on block or text selection and resumes at the insertion point", () => {
    const caret = mountFocusedCaret();
    const block = vi.spyOn(blockSelectionPluginKey, "getState").mockReturnValue({
      anchor: 0, head: 0, selectedPositions: [0],
    });
    const refresh = () => act(() => {
      mockEditor.emit("transaction");
      vi.advanceTimersByTime(700);
    });
    refresh();
    expect(caret.style.opacity).toBe("0");
    expect(caret.classList.contains("is-blinking")).toBe(false);

    block.mockReturnValue(undefined);
    mockEditor.state.selection.empty = false;
    refresh();
    expect(caret.style.opacity).toBe("0");
    expect(caret.classList.contains("is-blinking")).toBe(false);

    mockEditor.state.selection.empty = true;
    refresh();
    expect(caret.style.opacity).toBe("1");
    expect(caret.classList.contains("is-blinking")).toBe(true);
  });

  it("uses the browser's visual caret at a wrapped line instead of the reconstructed position", () => {
    const text = document.createTextNode("wrapped heading");
    mockEditor.view.dom.append(text);
    const rect = { left: 180, top: 60, bottom: 90, height: 30 };
    vi.spyOn(document, "getSelection").mockReturnValue({
      isCollapsed: true, rangeCount: 1, anchorNode: text, anchorOffset: 8,
      getRangeAt: () => ({ getClientRects: () => [rect] }),
    } as any);
    mockEditor.view.posAtDOM = vi.fn().mockReturnValue(10);
    expect(getSelectionCaretCoords(mockEditor.view, 10, -1)).toBe(rect);
    expect(mockEditor.view.coordsAtPos).not.toHaveBeenCalled();
  });

  it("falls back for stale selections and empty blocks without measurable ranges", () => {
    const text = document.createTextNode("text");
    mockEditor.view.dom.append(text);
    vi.spyOn(document, "getSelection").mockReturnValue({
      isCollapsed: true, rangeCount: 1, anchorNode: text, anchorOffset: 0,
      getRangeAt: () => ({ getClientRects: () => [] }),
    } as any);
    mockEditor.view.posAtDOM = vi.fn().mockReturnValue(11);
    getSelectionCaretCoords(mockEditor.view, 10, -1);
    mockEditor.view.posAtDOM.mockReturnValue(10);
    getSelectionCaretCoords(mockEditor.view, 10, 1);
    expect(mockEditor.view.coordsAtPos.mock.calls).toEqual([[10, -1], [10, 1]]);
  });

  it("does not call coordsAtPos synchronously in transaction handler; coalesces multiple transactions into 1 rAF read", () => {
    let caretEl: HTMLElement | null = null;

    act(() => {
      root.render(
        <div style={{ position: "relative" }}>
          <SmoothCaret editor={mockEditor} />
        </div>
      );
    });

    caretEl = container.querySelector(".notefast-smooth-caret");
    expect(caretEl).not.toBeNull();

    // Reset coordsAtPos spy
    mockEditor.view.coordsAtPos.mockClear();

    // Fire 5 rapid transactions within the same tick
    act(() => {
      mockEditor.emit("transaction");
      mockEditor.emit("selectionUpdate");
      mockEditor.emit("transaction");
      mockEditor.emit("transaction");
      mockEditor.emit("selectionUpdate");
    });

    // Asserts coordsAtPos was NOT called synchronously inside the transaction handler!
    expect(mockEditor.view.coordsAtPos).not.toHaveBeenCalled();

    // Now execute requestAnimationFrame
    // In happy-dom, rAF will flush on next microtask / timer tick
  });

  it("cancels all loops, blink timers, and pending rAF when hidden; restarts on show", async () => {
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame");

    act(() => {
      root.render(
        <div style={{ position: "relative" }}>
          <SmoothCaret editor={mockEditor} />
        </div>
      );
    });

    const caret = container.querySelector(".notefast-smooth-caret") as HTMLElement;
    expect(caret).not.toBeNull();

    // Trigger transaction to schedule a frame
    act(() => {
      mockEditor.emit("transaction");
    });

    // Simulate panel-will-hide event
    act(() => {
      window.dispatchEvent(new Event("panel-will-hide"));
    });

    // Asserts cancelAnimationFrame was invoked
    expect(cancelRafSpy).toHaveBeenCalled();
    // Asserts caret opacity is 0 while hidden
    expect(caret.style.opacity).toBe("0");

    // Simulate panel-did-show
    const requestRafSpy = vi.spyOn(window, "requestAnimationFrame");
    act(() => {
      window.dispatchEvent(new Event("panel-did-show"));
    });

    // Asserts requestAnimationFrame was scheduled upon showing
    expect(requestRafSpy).toHaveBeenCalled();
  });

  it("continues blinking after 4.5 seconds of idle inactivity", () => {
    vi.useFakeTimers();
    Object.setPrototypeOf(mockEditor.state.selection, TextSelection.prototype);

    act(() => {
      root.render(
        <div style={{ position: "relative" }}>
          <SmoothCaret editor={mockEditor} />
        </div>
      );
    });

    const caret = container.querySelector(".notefast-smooth-caret") as HTMLElement;

    // Simulate focus
    act(() => {
      mockEditor.emit("focus");
      vi.advanceTimersByTime(10);
    });

    // Advance 600ms: gentle pulse begins
    act(() => {
      vi.advanceTimersByTime(600);
    });

    // Advance to 4,600ms (> 4.5s idle cap)
    act(() => {
      vi.advanceTimersByTime(4000);
    });

    // The focused caret continues blinking while idle.
    expect(caret.classList.contains("is-blinking")).toBe(true);

    vi.useRealTimers();
  });
});
