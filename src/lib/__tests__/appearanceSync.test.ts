// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { applyGlassClarity, applyThemeMode, setStoredThemeMode } from "../theme";
import { listenToSettingsSync } from "../settingsSync";

const unlisten = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => unlisten),
  emit: vi.fn(async () => {}),
}));

const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  document.body.innerHTML = '<div class="app-shell"></div>';
  vi.mocked(invoke).mockResolvedValue(true);
});
afterEach(() => {
  cleanup.splice(0).forEach(stop => stop());
  document.body.replaceChildren();
  delete document.documentElement.dataset.noteGlass;
  delete document.documentElement.dataset.glassClarity;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("applies one native update with multiple subscribers and transport echoes", async () => {
  const first = vi.fn(), second = vi.fn();
  cleanup.push(listenToSettingsSync({ onThemeModeChange: first }));
  cleanup.push(listenToSettingsSync({ onThemeModeChange: second }));
  expect(listen).toHaveBeenCalledOnce();
  setStoredThemeMode("light");
  const [channel, payload] = vi.mocked(emit).mock.calls[0];
  const deliver = vi.mocked(listen).mock.calls[0][1];
  await deliver({ event: channel, id: 1, payload });
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.noteGlass).toBe("native");

  cleanup.pop()!();
  expect(unlisten).not.toHaveBeenCalled();
  const remote = { type: "theme_mode", value: "dark", syncId: "other-1" };
  await deliver({ event: channel, id: 2, payload: remote });
  await deliver({ event: channel, id: 3, payload: remote });
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(2);
  cleanup.pop()!();
  expect(unlisten).toHaveBeenCalledOnce();
});

it("keeps the latest native response, retries failures and remembers the fallback", async () => {
  let rejectFirst!: (error: Error) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
  applyThemeMode("dark");
  applyGlassClarity(57);
  await Promise.resolve();
  rejectFirst(new Error("older"));
  await Promise.resolve();
  await Promise.resolve();
  expect(document.documentElement.dataset.noteGlass).toBe("native");
  vi.mocked(invoke).mockRejectedValueOnce(new Error("transient")).mockResolvedValueOnce(false);
  applyThemeMode("light");
  await Promise.resolve();
  await Promise.resolve();
  expect(document.documentElement.dataset.noteGlass).toBeUndefined();
  applyThemeMode("light");
  await Promise.resolve();
  applyThemeMode("light");
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(invoke).toHaveBeenLastCalledWith("set_note_glass_appearance", { dark: false, clarity: 57 });
});
