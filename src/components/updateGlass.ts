import type { PointerEvent } from "react";

// Move just the highlights, keeping the backdrop and text stationary.
export const updateGlass = {
  onPointerMove({ currentTarget, clientX, pointerType }: PointerEvent<HTMLElement>) {
    if (pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const { left, width } = currentTarget.getBoundingClientRect();
    if (width) currentTarget.style.setProperty("--glint", Math.round(100 * (clientX - left) / width) + "%");
  },
  onPointerLeave({ currentTarget }: PointerEvent<HTMLElement>) {
    currentTarget.style.removeProperty("--glint");
  },
};
