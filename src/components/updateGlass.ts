import type { PointerEvent } from "react";

// Multiple nested glass surfaces can see the same high-rate pointer stream.
// Read each surface once, before changing any of their highlights.
const pending = new Map<HTMLElement, number>();
let frame: number | null = null;

function paintGlints() {
  frame = null;
  const changes: [HTMLElement, string][] = [];
  for (const [element, clientX] of pending) {
    if (!element.isConnected) continue;
    const { left, width } = element.getBoundingClientRect();
    if (!width) continue;
    const value = Math.round(100 * (clientX - left) / width) + "%";
    if (element.style.getPropertyValue("--glint") !== value) changes.push([element, value]);
  }
  pending.clear();
  for (const [element, value] of changes) element.style.setProperty("--glint", value);
}

export const updateGlass = {
  onPointerMove({ currentTarget, clientX, pointerType }: PointerEvent<HTMLElement>) {
    if (pointerType !== "mouse") return;
    if (frame === null) {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      frame = requestAnimationFrame(paintGlints);
    }
    pending.set(currentTarget, clientX);
  },
  onPointerLeave({ currentTarget }: PointerEvent<HTMLElement>) {
    pending.delete(currentTarget);
    if (!pending.size && frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    currentTarget.style.removeProperty("--glint");
  },
};
