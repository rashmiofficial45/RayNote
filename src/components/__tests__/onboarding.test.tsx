// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NoteEditor } from "../NoteEditor";

vi.mock("../../editor/Editor", () => ({ Editor: () => null }));
vi.mock("../../lib/settingsSync", () => ({ listenToSettingsSync: () => () => {} }));

const container = document.createElement("div");
const create = vi.fn();
let root: ReturnType<typeof createRoot>;

function render(hasNotes?: boolean) {
  act(() => root.render(
    <NoteEditor noteId={null} hasNotes={hasNotes} zoomLevel={100} onNewNote={create} onUpdate={() => {}} />
  ));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  create.mockClear();
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("waits for the library and stays dismissed after the last note is removed", () => {
  render();
  expect(container.querySelector(".tour")).toBeNull();
  render(true);
  render(false);
  expect(container.querySelector(".tour")).toBeNull();
});

it("skips without creating a note and remembers the choice", () => {
  render(false);
  act(() => container.querySelector<HTMLButtonElement>(".tour-nav button")!.click());
  expect(create).not.toHaveBeenCalled();
  expect(localStorage.getItem("raynote_welcome_completed")).toBe("1");
  expect(container.querySelector(".tour")).toBeNull();
});

it("keeps practice local and waits for successful creation before marking completion", async () => {
  render(false);
  const advance = () => act(async () => container.querySelector<HTMLButtonElement>(".tour-primary")!.click());
  await advance();
  await advance();
  const checkbox = container.querySelector<HTMLButtonElement>('[role="checkbox"]')!;
  act(() => checkbox.click());
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(create).not.toHaveBeenCalled();
  await advance();
  expect(create).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("raynote_welcome_completed")).toBeNull();
  render(true);
  expect(localStorage.getItem("raynote_welcome_completed")).toBe("1");
});
