// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import packageInfo from "../../../package.json";
import { useWhatsNew, whatsNew } from "../../lib/whatsNew";
import { WhatsNewDialog } from "../WhatsNew";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("What’s New", () => {
  let host: HTMLDivElement;
  let root: Root;

  function Screen({ started = true, version = whatsNew.version, empty = false }) {
    const { open, close } = useWhatsNew(started, version, empty);
    return <button onClick={close}>{open ? "open" : "closed"}</button>;
  }
  // A new key is a new launch.
  const launch = (key: string, props: Parameters<typeof Screen>[0] = {}) =>
    act(async () => root.render(<Screen key={key} {...props} />));

  beforeEach(() => {
    localStorage.removeItem("raynote-whats-new-seen");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("describes the version being built", () => {
    expect(whatsNew.version).toBe(packageInfo.version);
    expect(whatsNew.items.length).toBeGreaterThan(0);
    for (const item of whatsNew.items) expect(item.title && item.description).toBeTruthy();
  });

  it("opens once after updating from a version that had no What’s New", async () => {
    await launch("loading", { started: false });
    expect(host.textContent).toBe("closed");
    await launch("first");
    expect(host.textContent).toBe("open");
    // Quitting without closing it must not lose it.
    await launch("again");
    expect(host.textContent).toBe("open");
    await act(async () => host.querySelector("button")?.click());
    expect(host.textContent).toBe("closed");
    await launch("later");
    expect(host.textContent).toBe("closed");
  });

  it("opens after the next update", async () => {
    localStorage.setItem("raynote-whats-new-seen", "0.0.1");
    await launch("updated", { empty: true });
    expect(host.textContent).toBe("open");
  });

  it("stays out of the way on a first install, including after the first note", async () => {
    await launch("install", { empty: true });
    expect(host.textContent).toBe("closed");
    await launch("with-notes");
    expect(host.textContent).toBe("closed");
  });

  it("never shows another version’s highlights", async () => {
    await launch("mismatch", { version: "99.0.0" });
    expect(host.textContent).toBe("closed");
  });

  it("closes with Escape or Continue", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(<WhatsNewDialog onClose={onClose} />));
    expect(host.textContent).toContain(whatsNew.items[0].title);
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("Continue");
    await act(async () => button.click());
    await act(async () => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
