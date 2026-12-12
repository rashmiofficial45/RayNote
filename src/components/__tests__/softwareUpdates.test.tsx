// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { safeOpenUrl } from "../../lib/linkUtils";
import { SoftwareUpdates } from "../SoftwareUpdates";
import { useUpdateNotifications, type UpdateStatus } from "../../lib/appUpdates";

vi.mock("../../lib/linkUtils", () => ({ safeOpenUrl: vi.fn() }));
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
    localStorage.removeItem("raynote-dismissed-update-version");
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

  it("keeps manual checks inside RayNote and shows the result before installation", async () => {
    await renderStatus({ kind: "idle" });
    await act(async () => host.querySelector("button")!.click());
    expect(invoke).toHaveBeenCalledExactlyOnceWith("check_for_app_update");
    expect(safeOpenUrl).not.toHaveBeenCalled();
    await renderStatus({ kind: "checking" });
    expect(host.querySelector("button")?.disabled).toBe(true);
    await renderStatus({ kind: "available", version: "0.2.0", notes: "New features" });
    expect(host.querySelector("button")?.textContent).toBe("Update & Restart");
    expect(host.querySelector("details p")?.textContent).toBe("New features");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("does not offer an external fallback if the updater is unavailable", async () => {
    await renderStatus({ kind: "unavailable" });
    expect(host.textContent).toContain("unavailable");
    expect(host.querySelector("button, a")).toBeNull();
    expect(safeOpenUrl).not.toHaveBeenCalled();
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
    function Notifications() {
      useUpdateNotifications(true);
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

  it("keeps the indicator after Later and shows the banner for a new version", async () => {
    let version = "0.1.2";
    vi.mocked(invoke).mockImplementation(async command =>
      command === "get_app_update_state" ? { status: { kind: "available", version } } as never : undefined as never,
    );
    function Notifications() {
      const update = useUpdateNotifications(true);
      return <button onClick={update.dismiss}>{update.showBanner ? `Banner ${update.version}` : `Indicator ${update.version}`}</button>;
    }

    await act(async () => root.render(<Notifications key="first" />));
    expect(host.textContent).toBe("Banner 0.1.2");
    await act(async () => host.querySelector("button")?.click());
    expect(host.textContent).toBe("Indicator 0.1.2");
    await act(async () => root.render(<Notifications key="reopened" />));
    expect(host.textContent).toBe("Indicator 0.1.2");
    version = "0.1.3";
    await act(async () => root.render(<Notifications key="next" />));
    expect(host.textContent).toBe("Banner 0.1.3");
  });

  it("supports a ready-to-restart preview without invoking the updater", async () => {
    const simulateRestart = vi.fn();
    await act(async () => root.render(
      <SoftwareUpdates status={{ kind: "ready", version: "0.1.2" }} onUpdate={simulateRestart} />,
    ));
    expect(host.querySelector('[role="status"]')?.textContent).toContain("has been verified");
    await act(async () => host.querySelector("button")?.click());
    expect(simulateRestart).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
});
