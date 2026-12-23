// @vitest-environment happy-dom
import type { PointerEvent } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { updateGlass } from "../updateGlass";

const pointer = (currentTarget: HTMLElement, clientX: number) =>
  ({ currentTarget, clientX, pointerType: "mouse" }) as PointerEvent<HTMLElement>;

afterEach(() => {
  for (const element of Array.from(document.body.children)) {
    updateGlass.onPointerLeave(pointer(element as HTMLElement, 0));
    element.remove();
  }
  vi.restoreAllMocks();
});

it("measures each glass surface once per frame and paints only the latest pointer position", () => {
  const strip = document.body.appendChild(document.createElement("div"));
  const button = document.body.appendChild(document.createElement("button"));
  const read = vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 0, 200, 30));
  const readButton = vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 0, 100, 30));
  const request = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  updateGlass.onPointerMove(pointer(strip, 25));
  updateGlass.onPointerMove(pointer(button, 60));
  updateGlass.onPointerMove(pointer(strip, 60));
  expect(request).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  request.mock.calls[0][0](16);
  expect(read).toHaveBeenCalledOnce();
  expect(readButton).toHaveBeenCalledOnce();
  expect(strip.style.getPropertyValue("--glint")).toBe("25%");
  expect(button.style.getPropertyValue("--glint")).toBe("50%");
});

it("cancels a pending glint when the pointer leaves before the frame", () => {
  const button = document.body.appendChild(document.createElement("button"));
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(7);
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  updateGlass.onPointerMove(pointer(button, 10));
  updateGlass.onPointerLeave(pointer(button, 10));
  expect(cancel).toHaveBeenCalledWith(7);
  expect(button.style.getPropertyValue("--glint")).toBe("");
});
