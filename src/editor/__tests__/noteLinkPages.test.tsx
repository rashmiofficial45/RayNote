// @vitest-environment happy-dom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { STORAGE_KEYS } from "../../lib/storage";
import { getAllNotes } from "../../lib/db";
import { InternalNoteLink, InternalNoteList, type InternalNoteListRef } from "../InternalNoteLink";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../lib/db", () => ({ getAllNotes: vi.fn() }));

const first = (query = "") => InternalNoteLink.options.suggestion.items!({
  query, editor: null as any, signal: new AbortController().signal,
});
const makePage = (offset: number, total = 10000, prefix = "Note") => ({
  items: Array.from({ length: Math.min(30, total - offset) }, (_, i) => ({
    id: String(offset + i), title: prefix + " " + (offset + i), is_pinned: false,
  })), total, generation: 2,
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn());
  localStorage.removeItem(STORAGE_KEYS.CACHED_NOTES);
  vi.resetAllMocks();
});

async function setup() {
  vi.mocked(invoke).mockImplementation(async (_, args: any) => makePage(args.offset));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<InternalNoteListRef>();
  const command = vi.fn();
  const show = async (query: string) => {
    const items = await first(query);
    act(() => root.render(<InternalNoteList ref={ref} items={items} command={command} />));
  };
  await show("");
  cleanups.push(() => { act(() => root.unmount()); host.remove(); });
  const list = host.querySelector(".internal-note-picker-list") as HTMLElement;
  Object.defineProperty(list, "clientHeight", { value: 250 });
  const press = (key: string, repeat = false) => ref.current!.onKeyDown({ event: new KeyboardEvent("keydown", { key, repeat }) });
  const active = () => list.querySelector('[data-active="true"]');
  return { command, list, press, active, show };
}

describe("paged note links", () => {
  it("requests and mounts one bounded page and supports both keyboard edges", async () => {
    const { command, list, press, active } = await setup();
    expect(invoke).toHaveBeenCalledWith("get_note_link_page", { query: "", offset: 0, limit: 30 });
    expect(list.querySelectorAll("button")).toHaveLength(30);
    expect(active()?.getAttribute("aria-setsize")).toBe("10000");
    await act(async () => { press("ArrowUp"); });
    expect(active()?.textContent).toBe("Note 9999");
    expect(active()?.getAttribute("aria-posinset")).toBe("10000");
    await act(async () => { press("ArrowDown", true); });
    expect(active()?.textContent).toBe("Note 9999");
    await act(async () => { press("ArrowDown"); press("Enter"); });
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ id: "0" }));
  });

  it("can navigate across page boundaries and select a distant row with the mouse", async () => {
    const { command, list, press, active } = await setup();
    for (let i = 0; i < 64; i++) {
      await act(async () => { press("ArrowDown", true); });
      expect(active()?.textContent).toBe("Note " + (i + 1));
    }
    expect(vi.mocked(invoke).mock.calls.length).toBeLessThan(9);
    await act(async () => {
      list.scrollTop = 36 * 7200;
      list.dispatchEvent(new Event("scroll"));
    });
    const target = list.querySelector<HTMLButtonElement>('[aria-posinset="7201"]');
    expect(target?.textContent).toBe("Note 7200");
    act(() => target!.click());
    expect(command).toHaveBeenLastCalledWith(expect.objectContaining({ id: "7200" }));
    expect(list.querySelectorAll("button").length).toBeLessThanOrEqual(30);
  });

  it("loads the last position when a scroll reverses during a long jump", async () => {
    const { list } = await setup();
    let release!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const jump = (index: number) => {
      list.scrollTop = index * 36;
      list.dispatchEvent(new Event("scroll"));
    };
    act(() => jump(8000));
    await act(async () => { jump(6500); });
    await act(async () => { release(makePage(7995)); });
    expect(list.querySelector('[aria-posinset="6501"]')?.textContent).toBe("Note 6500");
  });

  it("refreshes from the start if concurrent deletions invalidate the final page", async () => {
    const { command, press, active } = await setup();
    vi.mocked(invoke)
      .mockResolvedValueOnce({ items: [], total: 10, generation: 3 })
      .mockResolvedValueOnce({ ...makePage(0, 10, "New"), generation: 3 });
    await act(async () => { press("ArrowUp"); press("Enter"); });
    expect(active()?.textContent).toBe("New 0");
    expect(active()?.getAttribute("aria-setsize")).toBe("10");
    expect(command).not.toHaveBeenCalled();
  });

  it("searches cached previews on disconnected profiles", async () => {
    localStorage.setItem(STORAGE_KEYS.CACHED_NOTES, JSON.stringify([
      { id: "old", title: "Old", preview: "Zanzibar" },
      { id: "other", title: "Other", preview: "Not relevant" },
    ]));
    vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(getAllNotes).mockRejectedValueOnce(new Error("offline"));
    expect(await first("zanzi")).toEqual([expect.objectContaining({ id: "old" })]);
    expect(getAllNotes).toHaveBeenCalledWith(30);
  });

  it("discards delayed pages and queued Enter after the query changes", async () => {
    const { command, press, active, show } = await setup();
    let release!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    act(() => { press("ArrowUp"); press("Enter"); });
    vi.mocked(invoke).mockResolvedValueOnce(makePage(0, 1, "Filtered"));
    await show("Filtered");
    await act(async () => { release(makePage(9970)); });
    expect(command).not.toHaveBeenCalled();
    expect(active()?.textContent).toBe("Filtered 0");
  });
});
