// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { performHaptic, sliderHaptic } from "../haptics";

afterEach(() => vi.unstubAllGlobals());

describe("optional native feedback", () => {
  it("works outside Tauri and ignores a rejected native request", async () => {
    await expect(performHaptic("levelChange")).resolves.toBeUndefined();
    const invoke = vi.fn().mockRejectedValue(new Error("Window closed"));
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    await expect(performHaptic("levelChange")).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["perform_haptic", { kind: "levelChange" }]);
  });

  it.each([0, 50])("gives a single detent at endpoints and across the midpoint from %i to 100", min => {
    const invoke = vi.fn();
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    const middle = (min + 100) / 2;
    const drag = [min, min, min + 1, middle - 1, middle, middle, middle + 1, 99, 100, 100, middle + 1, middle - 1, min];
    for (let i = 1; i < drag.length; i++) sliderHaptic(drag[i - 1], drag[i], min, 100);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(invoke.mock.calls.every(([name, args]) => name === "perform_haptic" && args.kind === "alignment")).toBe(true);
  });
});
