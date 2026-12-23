// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FullscreenBlockControls } from "../FullscreenBlockControls";
import * as haptics from "../../lib/haptics";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it("finds the closest fullscreen list item without measuring every row and pauses stationary drags", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const scroll = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element: scroll,
    extensions: [StarterKit.configure({ trailingNode: false })],
    content: "<ul>" + Array.from({ length: 128 }, (_, i) => "<li><p>Row " + i + "</p></li>").join("") + "</ul>",
  });
  try {
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    const list = scroll.querySelector("ul")!;
    list.getBoundingClientRect = () => new DOMRect(70, 100, 430, 3840);
    const read = vi.fn((i: number) => new DOMRect(100, 100 + i * 30, 400, 20));
    list.querySelectorAll("li").forEach((el, i) => { el.getBoundingClientRect = () => read(i); });
    const menu = vi.fn();
    act(() => root.render(<FullscreenBlockControls editor={editor} scrollContainerRef={{ current: scroll }} onMenu={menu} />));
    const pointer = (element: Element, type: string, y: number) => {
      act(() => { element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: 92, clientY: y })); });
    };
    pointer(list, "pointermove", 155);
    expect(read.mock.calls.length).toBeLessThan(16);
    const grip = document.querySelector<HTMLButtonElement>(".fullscreen-block-grip")!;
    act(() => grip.click());
    expect(menu).toHaveBeenCalledWith({ x: 70, y: 154 });
    pointer(list, "pointermove", 156);
    act(() => grip.click());
    expect(menu).toHaveBeenLastCalledWith({ x: 70, y: 184 });

    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => frames.push(cb));
    grip.setPointerCapture = vi.fn();
    read.mockClear();
    pointer(grip, "pointerdown", 165);
    expect(read).not.toHaveBeenCalled();
    pointer(grip, "pointermove", 195);
    pointer(grip, "pointermove", 205);
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(16));
    expect(read.mock.calls.length).toBeLessThan(16);
    const line = document.querySelector<HTMLElement>(".fullscreen-block-drop-line:not([hidden])")!;
    expect(line.style.width).toBe("430px");
    expect(line.style.transform).toContain("70px");
    expect(document.querySelector(".fullscreen-block-drag-preview ul > li")?.textContent).toBe("Row 2");
    expect(frames).toHaveLength(0);
    act(() => { scroll.dispatchEvent(new Event("scroll")); });
    expect(frames).toHaveLength(1);
    act(() => frames.shift()!(32));
    expect(frames).toHaveLength(0);
    pointer(grip, "pointercancel", 205);
    expect(document.querySelector(".fullscreen-block-drop-line:not([hidden])")).toBeNull();
  } finally {
    act(() => root.unmount());
    editor.destroy();
    scroll.remove();
    host.remove();
    vi.restoreAllMocks();
  }
});

it("keeps a drop on its own row stable and moves an ordered item exactly once on a fast release", () => {
  const feedback = vi.spyOn(haptics, "performHaptic").mockResolvedValue();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const scroll = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element: scroll,
    extensions: [StarterKit.configure({ trailingNode: false })],
    content: '<h1>Heading</h1><ol start="99"><li><p>One</p></li><li><p>Two</p></li><li><p>Three</p></li></ol>',
  });
  try {
    const initial = editor.getJSON();
    scroll.getBoundingClientRect = () => new DOMRect(0, 0, 600, 500);
    const list = scroll.querySelector("ol")!;
    list.getBoundingClientRect = () => new DOMRect(80, 100, 440, 120);
    const rows = list.querySelectorAll("li");
    rows.forEach((el, i) => { el.getBoundingClientRect = () => new DOMRect(120, 100 + i * 40, 400, 36); });
    act(() => root.render(<FullscreenBlockControls editor={editor} scrollContainerRef={{ current: scroll }} onMenu={vi.fn()} />));
    const send = (el: Element, type: string, y: number, pointerId = 1) => {
      act(() => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX: 64, clientY: y })); });
    };
    const start = () => {
      send(rows[1], "pointermove", 158);
      const grip = document.querySelector<HTMLButtonElement>(".fullscreen-block-grip")!;
      grip.setPointerCapture = vi.fn();
      send(grip, "pointerdown", 158);
      send(grip, "pointermove", 164);
      return grip;
    };
    const sourceGrip = start();
    expect(document.querySelector(".fullscreen-block-drag-preview ol")?.getAttribute("start")).toBe("100");
    send(sourceGrip, "pointerup", 164);
    expect(editor.getJSON()).toEqual(initial);
    expect(editor.can().undo()).toBe(false);
    start();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-block-reordering]")).toBeNull();
    expect(editor.getJSON()).toEqual(initial);
    const grip = start();
    send(grip, "pointerup", 212, 2);
    expect(editor.getJSON()).toEqual(initial);
    expect(feedback).not.toHaveBeenCalled();
    send(grip, "pointerup", 212);
    expect(editor.state.doc.child(1).child(2).textContent).toBe("Two");
    expect(editor.commands.undo()).toBe(true);
    expect(editor.getJSON()).toEqual(initial);
    expect(feedback).toHaveBeenCalledExactlyOnceWith("alignment");
  } finally {
    act(() => root.unmount());
    editor.destroy();
    scroll.remove();
    host.remove();
    vi.restoreAllMocks();
  }
});
