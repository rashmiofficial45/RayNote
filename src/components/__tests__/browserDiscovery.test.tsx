// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { WebBrowserSetting } from "../WebBrowserSetting";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("refreshes browser choices on open and focus without polling the focused window", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.mocked(invoke).mockResolvedValueOnce([]).mockResolvedValue([{ name: "Safari", bundleId: "safari" }]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<WebBrowserSetting />));
    await act(async () => vi.advanceTimersByTimeAsync(60_000).then(() => {}));
    expect(invoke).toHaveBeenCalledOnce();
    await act(async () => host.querySelector<HTMLButtonElement>("#web-browser")!.click());
    expect(document.querySelectorAll("[role=menuitemradio]")).toHaveLength(2);
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(invoke).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
