// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { SoftwareUpdates } from "../SoftwareUpdates";
import { useUpdateNotifications, type UpdateStatus } from "../../lib/appUpdates";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Software Updates", () => {
  let host: HTMLDivElement;
  let root: Root;

  const renderStatus = (status: UpdateStatus) => act(async () => {
    root.render(<SoftwareUpdates status={status} />);
  });

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("offers a manual check for configured builds", async () => {
    await renderStatus({ kind: "current" });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("You’re up to date.");
    expect(host.querySelector("button")?.textContent).toBe("Check for Updates");

    await act(async () => { host.querySelector("button")?.click(); });

    expect(invoke).toHaveBeenCalledExactlyOnceWith("check_for_app_update");
  });

  it("only requests installation after explicit approval", async () => {
    await renderStatus({ kind: "available", version: "0.2.0" });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("0.2.0");
    expect(host.querySelector("button")?.textContent).toBe("Update & Restart");
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => { host.querySelector("button")?.click(); });

    expect(invoke).toHaveBeenCalledExactlyOnceWith("install_app_update");
  });

  it("shows release notes as text and reports download and verification separately", async () => {
    const notes = "Faster search\n<img src=x onerror=alert(1)>";
    await renderStatus({ kind: "available", version: "0.2.0", notes });
    expect(host.querySelector("details p")?.textContent).toBe(notes);
    expect(host.querySelector("img")).toBeNull();

    await renderStatus({ kind: "downloading", version: "0.2.0" });
    expect(host.querySelector("progress")?.hasAttribute("value")).toBe(false);
    await renderStatus({ kind: "downloading", version: "0.2.0", percent: 42 });
    expect(host.querySelector("progress")?.value).toBe(42);
    expect(host.textContent).toContain("42%");
    expect(host.querySelector("button")).toBeNull();
    await renderStatus({ kind: "verifying", version: "0.2.0" });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Verifying");
    expect(host.querySelector("progress")).toBeNull();
  });

  it("keeps an unconfigured build functional", async () => {
    await renderStatus({ kind: "unavailable" });

    expect(host.querySelector('[role="status"]')?.textContent).toBe("Updates are unavailable in this build.");
    expect(host.querySelector("button")).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows a failed IPC request and allows retry", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("IPC unavailable"));
    await renderStatus({ kind: "idle" });
    const check = host.querySelector("button")!;

    await act(async () => { check.click(); });

    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/try again/i);
    expect(check.disabled).toBe(false);
  });

  it("checks shortly after startup and repeats every six hours", async () => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockImplementation(async command =>
      command === "get_app_update_state" ? { status: { kind: "idle" } } as never : undefined as never,
    );
    const showNotice = vi.fn();
    function Notifications() {
      useUpdateNotifications(true, showNotice);
      return null;
    }

    await act(async () => { root.render(<Notifications />); });
    const checkCount = () => vi.mocked(invoke).mock.calls.filter(
      ([command]) => command === "check_for_app_update",
    ).length;
    expect(checkCount()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(checkCount()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000); });
    expect(checkCount()).toBe(2);
  });
});
