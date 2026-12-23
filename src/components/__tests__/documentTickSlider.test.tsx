// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentTickSlider } from "../DocumentTickSlider";

describe("DocumentTickSlider pointer scrubbing", () => {
  let root: Root;
  let host: HTMLDivElement;
  let container: HTMLDivElement;
  let track: HTMLDivElement;
  let frames: Map<number, FrameRequestCallback>;
  let requestFrame: ReturnType<typeof vi.fn<(callback: FrameRequestCallback) => number>>;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    container = document.createElement("div");
    document.body.append(container, host);
    Object.defineProperties(container, {
      scrollHeight: { value: 1200 },
      clientHeight: { value: 400 },
    });

    frames = new Map();
    let frameId = 0;
    requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

    root = createRoot(host);
    await act(async () => root.render(<DocumentTickSlider scrollContainerRef={{ current: container }} />));
    track = host.querySelector<HTMLDivElement>(".doc-tick-slider-track")!;
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 40, 200));
    track.setPointerCapture = vi.fn();
    track.hasPointerCapture = vi.fn(() => true);
    track.releasePointerCapture = vi.fn();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function scrub(type: string, clientY: number) {
    act(() => {
      track.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, clientY }));
    });
  }

  it("only taps when a deliberate scrub reaches a new end, including on release", () => {
    const invoke = vi.fn();
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    scrub("pointerdown", 100);
    expect(invoke).not.toHaveBeenCalled();
    scrub("pointerup", 315);
    expect(invoke).toHaveBeenCalledTimes(1);
    scrub("pointerdown", 315);
    scrub("pointerup", 320);
    expect(invoke).toHaveBeenCalledTimes(1);
    scrub("pointerdown", 200);
    scrub("pointercancel", 0);
    container.scrollTop = 0;
    container.dispatchEvent(new Event("scroll"));
    expect(invoke).toHaveBeenCalledTimes(1);
    scrub("pointerdown", 200);
    scrub("pointerup", 85);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.every(([name, args]) => name === "perform_haptic" && args.kind === "alignment")).toBe(true);
  });

  it.each([
    { start: 100, move: 275, release: 315, expected: 800 },
    { start: 300, move: 125, release: 85, expected: 0 },
  ])("reaches $expected when release beats the last animation frame", ({ start, move, release, expected }) => {
    scrub("pointerdown", start);
    scrub("pointermove", move);
    expect(frames.size).toBe(1);

    scrub("pointerup", release);
    expect(container.scrollTop).toBe(expected);
    expect(frames.size).toBe(0);
    expect(track.releasePointerCapture).toHaveBeenCalledWith(1);
  });

  it("uses the latest movement without rescheduling the pending frame", () => {
    scrub("pointerdown", 100);
    scrub("pointermove", 150);
    scrub("pointermove", 200);
    scrub("pointermove", 250);
    expect(requestFrame).toHaveBeenCalledTimes(1);

    const [id, callback] = frames.entries().next().value!;
    frames.delete(id);
    act(() => callback(0));
    expect(container.scrollTop).toBe(600);
  });

  it("cancels the pending update without jumping on pointer cancel", () => {
    scrub("pointerdown", 200);
    scrub("pointermove", 250);
    scrub("pointercancel", 0);
    expect(container.scrollTop).toBe(400);
    expect(frames.size).toBe(0);
    expect(host.querySelector(".is-dragging")).toBeNull();
  });

  it("cleans up when the native pointer capture ends before release", () => {
    scrub("pointerdown", 200);
    scrub("pointermove", 250);
    vi.mocked(track.hasPointerCapture).mockReturnValue(false);
    scrub("lostpointercapture", 0);
    expect(container.scrollTop).toBe(400);
    expect(frames.size).toBe(0);
    expect(track.releasePointerCapture).not.toHaveBeenCalled();
    expect(host.querySelector(".is-dragging")).toBeNull();
  });
});
