// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { safeOpenUrl } from "../../lib/linkUtils";
import { SoftwareUpdates } from "../SoftwareUpdates";
import { UpdateBanner } from "../UpdateBanner";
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
    expect(host.querySelector(".settings-action-btn")).toBeNull();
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

  it("keeps the transfer label, progress bar and size in sync through verification", async () => {
    const transfer = { kind: "downloading" as const, version: "1.0.0", total: 15454025 };
    await renderStatus({ ...transfer, downloaded: 0, percent: 0 });
    expect(host.textContent).toContain("0%");
    expect(host.querySelector("progress")?.value).toBe(0);
    await renderStatus({ ...transfer, downloaded: 9900000, percent: 64 });
    expect(host.querySelector(".settings-transfer-value")?.textContent).toBe("64%");
    expect(host.textContent).toContain("9.9 MB of 15.5 MB");
    expect(host.querySelector<HTMLElement>(".settings-update-track div")?.style.transform).toBe("translateX(-36%)");
    await renderStatus({ kind: "verifying", version: transfer.version });
    expect(host.querySelector(".settings-transfer-value")?.textContent).toBe("100%");
    await renderStatus({ kind: "failed", message: "Try again" });
    expect(host.querySelector(".settings-transfer-value")).toBeNull();
    expect(host.querySelector("progress")).toBeNull();
  });

  it("shows a live byte count when the server omits its length", async () => {
    await renderStatus({ kind: "downloading", version: "1.0.0", downloaded: 0 });
    expect(host.textContent).toContain("Connecting");
    await renderStatus({ kind: "downloading", version: "1.0.0", downloaded: 1520000 });
    expect(host.textContent).toContain("1.5 MB received");
    expect(host.querySelector("progress")?.hasAttribute("value")).toBe(false);
    expect(host.querySelector(".is-waiting")).not.toBeNull();
    expect(host.querySelector(".settings-manual-update")).not.toBeNull();
  });

  it("offers a tap-specific command and the latest universal DMG without the updater", async () => {
    await renderStatus({ kind: "unavailable" });
    expect(host.querySelector(".settings-action-btn")).toBeNull();
    expect(safeOpenUrl).not.toHaveBeenCalled();
    const command = host.querySelector("code")!.textContent;
    expect(command).toBe('HOMEBREW_NO_AUTO_UPDATE=1 brew tap rashmiofficial45/raynote && git -C "$(brew --repo rashmiofficial45/raynote)" pull --ff-only && HOMEBREW_NO_AUTO_UPDATE=1 brew install --cask --force rashmiofficial45/raynote/raynote');
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    try {
      await act(async () => host.querySelector("button")!.click());
      expect(write).toHaveBeenCalledWith(command);
      expect(host.textContent).toContain("Copied");
    } finally {
      write.mockRestore();
    }
    await act(async () => host.querySelector("a")!.click());
    expect(safeOpenUrl).toHaveBeenCalledWith("https://github.com/rashmiofficial45/RayNote/releases/latest/download/rayNote.dmg");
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

  it("downloads updates on startup, every six hours and when reopened after an hour", async () => {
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
    const open = () => act(async () => { window.dispatchEvent(new Event("focus")); });
    await open();
    expect(checkCount()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(checkCount()).toBe(1);
    expect(invoke).toHaveBeenCalledWith("check_for_app_update", { automatic: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000); });
    expect(checkCount()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(59 * 60 * 1000); });
    await open();
    expect(checkCount()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000); });
    await open();
    await open();
    expect(checkCount()).toBe(3);
  });

  it("retries sooner when the last check failed", async () => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockImplementation(async command =>
      command === "get_app_update_state" ? { status: { kind: "failed", message: "Offline" } } as never : undefined as never,
    );
    function Notifications() {
      useUpdateNotifications(true);
      return null;
    }
    await act(async () => { root.render(<Notifications />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    const checkCount = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "check_for_app_update").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60 * 1000); window.dispatchEvent(new Event("focus")); });
    expect(checkCount()).toBe(2);
  });

  it("offers a restart once the update is downloaded", async () => {
    vi.mocked(invoke).mockImplementation(async command =>
      command === "get_app_update_state"
        ? { installedVersion: "0.1.1", status: { kind: "ready", version: "0.1.2" } } as never : undefined as never,
    );
    const restart = vi.fn();
    function Notifications() {
      const update = useUpdateNotifications(true);
      return update.showBanner && update.version
        ? <UpdateBanner version={update.version} ready={update.ready} onView={() => {}} onRestart={restart} onLater={update.dismiss} />
        : <p>Hidden</p>;
    }
    await act(async () => root.render(<Notifications />));
    expect(host.textContent).toContain("Update ready");
    const [later, now] = host.querySelectorAll("button");
    expect(now.textContent?.trim()).toBe("Restart");
    await act(async () => now.click());
    expect(restart).toHaveBeenCalledOnce();
    await act(async () => later.click());
    expect(host.textContent).toBe("Hidden");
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
    expect(host.querySelector("button")?.textContent).toBe("Restart to Update");
    await act(async () => host.querySelector("button")?.click());
    expect(simulateRestart).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
});
