// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import SettingsApp from "../../SettingsApp";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === "get_app_update_state") return { installedVersion: "1.2.3", status: { kind: "current" } };
    return {
      notes_count: 42,
      size_bytes: 1048576,
      db_path: "/Users/test/Library/Application Support/rayNote/notes.db",
    };
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}));

const controls = vi.hoisted(() => ({
  minimize: vi.fn().mockResolvedValue(undefined),
  isMinimized: vi.fn().mockResolvedValue(true),
  hide: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    ...controls,
    onFocusChanged: vi.fn().mockResolvedValue(() => {}),
    close: vi.fn().mockResolvedValue(undefined),
  }),
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("Settings sidebar navigation", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("renders all four sections in the settings sidebar", async () => {
    await act(async () => {
      root.render(<SettingsApp />);
    });

    const sidebar = host.querySelector(".settings-sidebar");
    expect(sidebar).not.toBeNull();

    const items = host.querySelectorAll(".settings-sidebar-item");
    expect(items.length).toBe(4);

    const sectionNames = Array.from(items).map((p) => p.textContent?.trim());
    expect(sectionNames).toEqual(["General", "Commands", "Storage", "About"]);
  });

  it("shows all three window controls and previews the selected font", async () => {
    await act(async () => root.render(<SettingsApp />));
    expect(Array.from(host.querySelectorAll(".settings-window-control"), button => button.getAttribute("aria-label")))
      .toEqual(["Close Settings", "Minimize Settings", "Toggle Full Screen"]);
    expect(host.querySelector(".settings-window-root > h1")?.textContent).toBe("Settings");
    const picker = host.querySelector<HTMLSelectElement>(".settings-select-input")!;
    expect(picker.style.fontFamily).toContain("Inter");
    await act(async () => {
      picker.value = "nunito";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(picker.style.fontFamily).toContain("Nunito");
  });

  it("only hides the existing Settings window if native minimize fails to take effect", async () => {
    await act(async () => root.render(<SettingsApp />));
    const minimize = host.querySelector<HTMLButtonElement>('[aria-label="Minimize Settings"]')!;
    await act(async () => minimize.click());
    expect(controls.minimize).toHaveBeenCalledOnce();
    expect(controls.hide).not.toHaveBeenCalled();
    controls.isMinimized.mockResolvedValueOnce(false);
    await act(async () => minimize.click());
    expect(controls.hide).toHaveBeenCalledOnce();
  });

  it("drags from the fixed title and traffic-light area while excluding buttons", async () => {
    await act(async () => root.render(<SettingsApp />));
    const press = (selector: string, button = 0) => {
      host.querySelector(selector)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button }));
    };
    vi.mocked(invoke).mockClear();
    press(".settings-window-control span");
    press(".settings-sidebar-item");
    press(".settings-window-title", 2);
    expect(invoke).not.toHaveBeenCalled();
    press(".settings-window-title");
    press(".settings-header-left");
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith("start_native_drag");
  });

  it("cycles sidebar focus and keeps arrow keys local to command search", async () => {
    await act(async () => root.render(<SettingsApp />));
    const items = host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item");
    const press = async (key: string, metaKey = false) => {
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true }));
      });
    };
    items[0].focus();
    await press("ArrowUp");
    expect(document.activeElement).toBe(items[3]);
    expect(items[3].getAttribute("aria-current")).toBe("page");
    await press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    await press("2", true);
    expect(document.activeElement).toBe(items[1]);
    await act(async () => items[2].click());
    expect(document.activeElement).toBe(items[2]);
    await act(async () => items[1].click());
    await press("f", true);
    expect(document.activeElement).toBe(host.querySelector(".settings-aliases-search-input"));
    await press("ArrowLeft");
    expect(items[1].getAttribute("aria-current")).toBe("page");
  });

  it("rejects bare and Shift-only letters in the Settings shortcut recorder", async () => {
    localStorage.setItem("notefast_settings_active_pane", "commands");
    await act(async () => root.render(<SettingsApp />));
    const record = host.querySelector<HTMLButtonElement>(".settings-cmd-kbd")!;
    const enterShortcut = async (key: string, modifiers: KeyboardEventInit) => {
      await act(async () => record.click());
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", {
          key, code: "KeyA", bubbles: true, cancelable: true, ...modifiers,
        }));
      });
    };
    expect(record.textContent).toBe("⌘N");
    await enterShortcut("a", {});
    expect(host.textContent).toContain("Include ⌘, ⌥, ⌃ or Hyper with a key.");
    await enterShortcut("A", { shiftKey: true });
    expect(record.textContent).toBe("⌘N");
    expect(localStorage.getItem("notefast_commands_config")).toBeNull();
    await enterShortcut("å", { altKey: true });
    expect(record.textContent).toBe("⌥A");
    expect(JSON.parse(localStorage.getItem("notefast_commands_config")!)[0].hotkey).toBe("⌥A");
  });

  it("starts filtering from Commands without consuming shortcuts or alias edits", async () => {
    await act(async () => root.render(<SettingsApp />));
    const commands = host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item")[1];
    await act(async () => commands.click());
    const search = host.querySelector<HTMLInputElement>(".settings-aliases-search-input")!;
    const press = async (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
      await act(async () => { document.activeElement!.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await press("a", { metaKey: true })).toBe(false);
    expect(await press(" ")).toBe(false);
    expect(await press("a", { isComposing: true })).toBe(false);
    expect(search.value).toBe("");
    host.querySelector("main")!.scrollTop = 450;
    expect(await press("N", { shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("N");
    expect(host.querySelector("main")!.scrollTop).toBe(0);
    expect(await press("e")).toBe(false);
    commands.focus();
    await press("e");
    expect(search.value).toBe("Ne");
    await act(async () => host.querySelector<HTMLButtonElement>(".settings-alias-cell-btn")!.click());
    expect(await press("w")).toBe(false);
    expect(search.value).toBe("Ne");
  });

  it("indicates the selected section and updates the pane heading and content", async () => {
    await act(async () => {
      root.render(<SettingsApp />);
    });

    const items = host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item");

    // 1. Initial tab is General
    expect(items[0].hasAttribute("aria-current")).toBe(true);
    expect(host.querySelector("#settings-pane-title")?.textContent).toBe("General");
    expect(host.textContent).toContain("Appearance");
    const clarity = host.querySelector<HTMLInputElement>(".glass-clarity-slider")!;
    expect(clarity.labels?.[0]?.textContent).toContain("Note Window Liquid Glass");
    expect(host.textContent).toContain("Adjusts the transparency of the note window.");

    // 2. Click Commands tab (unified Commands, Aliases, and Hotkeys)
    await act(async () => {
      items[1].click();
    });
    expect(items[1].hasAttribute("aria-current")).toBe(true);
    expect(items[0].hasAttribute("aria-current")).toBe(false);
    expect(host.querySelector("#settings-pane-title")?.textContent).toBe("Commands");
    expect(host.textContent).toContain("Application & Window Commands");
    expect(host.querySelector(".settings-aliases-search-input")).not.toBeNull();
    expect(host.textContent).toContain("Reset Defaults");
    expect(host.querySelector(".settings-cmd-checkbox")).not.toBeNull();

    // 3. Click Storage tab
    await act(async () => {
      items[2].click();
    });
    expect(items[2].hasAttribute("aria-current")).toBe(true);
    expect(host.textContent).toContain("Space Used");
    expect(host.textContent).not.toMatch(/SQLite|Database|Open in Finder/);
    expect(host.textContent).toContain("Total Notes");
    expect(host.textContent).toContain("Export All Notes");
    expect(host.textContent).toContain("Export Markdown");
    expect(host.textContent).toContain("Move All Notes to Trash");
    expect(host.textContent).toContain("Move All to Trash");

    // 4. Click About tab
    await act(async () => {
      items[3].click();
    });
    expect(items[3].hasAttribute("aria-current")).toBe(true);
    expect(host.textContent).toContain("RayNote");
    expect(host.textContent).toContain("Version 1.2.3");
    expect(host.textContent).toContain("Software Updates");
    expect(host.textContent).not.toMatch(/Architecture|Tech Stack|Live resource usage|Apple Silicon/);
  });

  it("restores pane scroll positions and starts filtered commands at the top", async () => {
    await act(async () => root.render(<SettingsApp />));
    const items = host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item");
    const main = host.querySelector("main")!;
    main.scrollTop = 90;
    await act(async () => items[1].click());
    expect(main.scrollTop).toBe(0);
    main.scrollTop = 600;
    await act(async () => items[0].click());
    expect(main.scrollTop).toBe(90);
    await act(async () => items[1].click());
    expect(main.scrollTop).toBe(600);
    const search = host.querySelector<HTMLInputElement>(".settings-aliases-search-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "code");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(main.scrollTop).toBe(0);
  });

  it("shows a recoverable empty state when the command filter finds no matches", async () => {
    await act(async () => root.render(<SettingsApp />));
    await act(async () => host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item")[1].click());

    const search = host.querySelector<HTMLInputElement>(".settings-aliases-search-input")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(search, "no-such-command-925");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.textContent).toContain("No matching commands");
    expect(host.querySelector(".settings-command-row")).toBeNull();

    const clearFilter = host.querySelector<HTMLButtonElement>(".settings-empty button")!;
    await act(async () => clearFilter.click());
    expect(search.value).toBe("");
    expect(host.querySelector(".settings-command-row")).not.toBeNull();
  });

  it("preserves Storage actions and confirmation flow", async () => {
    await act(async () => {
      root.render(<SettingsApp />);
    });

    // Switch to Storage tab (index 2)
    const items = host.querySelectorAll<HTMLButtonElement>(".settings-sidebar-item");
    await act(async () => {
      items[2].click();
    });

    // Find Move All to Trash button
    const clearBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Move All to Trash")
    );
    expect(clearBtn).toBeDefined();

    // Click Move All to Trash to enter confirmation state
    await act(async () => {
      clearBtn?.click();
    });

    // Confirmation group should appear with checkbox and Move to Trash button
    expect(host.textContent).toContain("Confirm move");
    const deleteBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Move to Trash")
    );
    expect(deleteBtn).toBeDefined();
    expect(deleteBtn?.disabled).toBe(true);

    // Checking the checkbox enables the button
    const checkbox = host.querySelector<HTMLInputElement>(".settings-danger-checkbox input");
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox?.click();
    });
    expect(deleteBtn?.disabled).toBe(false);

    // Cancel restores initial state
    const cancelBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Cancel")
    );
    await act(async () => {
      cancelBtn?.click();
    });
    expect(host.textContent).toContain("Move All to Trash");
  });

  it("has responsive layout container structure for cards and rows", async () => {
    await act(async () => {
      root.render(<SettingsApp />);
    });

    const rootWindow = host.querySelector(".settings-window-root");
    expect(rootWindow).not.toBeNull();

    const bodyContent = host.querySelector(".settings-body-content");
    expect(bodyContent).not.toBeNull();

    const cards = host.querySelectorAll(".settings-card");
    expect(cards.length).toBeGreaterThan(0);

    const rows = host.querySelectorAll(".settings-row");
    expect(rows.length).toBeGreaterThan(0);
    rows.forEach((row) => {
      expect(row.querySelector(".settings-row-text")).not.toBeNull();
      expect(row.querySelector(".settings-row-action")).not.toBeNull();
    });
  });
});
