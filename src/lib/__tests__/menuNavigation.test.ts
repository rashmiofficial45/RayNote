// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nextMenuIndex, revealMenuItem } from "../menuNavigation";

let list: HTMLElement;
let rows: HTMLElement[];
let now: number;
let frames: Map<number, FrameRequestCallback>;

function step(ms: number) {
  now += ms;
  const batch = [...frames.values()];
  frames.clear();
  batch.forEach(callback => callback(now));
}

beforeEach(() => {
  now = 0;
  frames = new Map();
  let id = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  list = document.body.appendChild(document.createElement("div"));
  Object.defineProperty(list, "clientHeight", { value: 80 });
  rows = Array.from({length: 10}, (_, i) => {
    const row = list.appendChild(document.createElement("button"));
    row.getBoundingClientRect = () => new DOMRect(0, i * 40 - list.scrollTop, 180, 40);
    return row;
  });
  revealMenuItem(list, rows[0]);
});

afterEach(() => {
  list.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retargets a held arrow without queuing frames and settles after reversal", () => {
  revealMenuItem(list, rows[1]);
  step(22);
  const y = parseFloat(rows[1].style.getPropertyValue("--selection-y"));
  expect(y).toBeGreaterThan(-40);
  expect(y).toBeLessThan(0);
  revealMenuItem(list, rows[2]);
  expect(rows[1].hasAttribute("data-menu-moving")).toBe(false);
  expect(parseFloat(rows[2].style.getPropertyValue("--selection-y"))).toBeCloseTo(y - 40);
  expect(frames.size).toBe(1);
  step(33);
  expect(list.scrollTop).toBeGreaterThan(0);
  expect(list.scrollTop).toBeLessThan(40);
  revealMenuItem(list, rows[1]);
  revealMenuItem(list, rows[0], 0, "first");
  step(300);
  expect(list.scrollTop).toBe(0);
  expect(frames.size).toBe(0);
  expect(list.querySelector("[data-menu-moving]")).toBeNull();
});

it("stops when the user takes over scrolling or the list closes", () => {
  revealMenuItem(list, rows[1]);
  list.dispatchEvent(new Event("wheel"));
  expect(frames.size).toBe(0);
  revealMenuItem(list, rows[2]);
  revealMenuItem(list, rows[3]);
  list.remove();
  step(16);
  expect(frames.size).toBe(0);
  expect(list.querySelector("[data-menu-moving]")).toBeNull();
});

it("respects reduced motion and avoids traversing the whole list on wrap", () => {
  expect(nextMenuIndex(0, 10, -1, true)).toBe(0);
  revealMenuItem(list, rows[nextMenuIndex(0, 10, -1, false)]);
  expect(list.scrollTop).toBe(320);
  expect(frames.size).toBe(0);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  revealMenuItem(list, rows[8]);
  revealMenuItem(list, rows[7]);
  expect(list.scrollTop).toBe(280);
  expect(frames.size).toBe(0);
});
