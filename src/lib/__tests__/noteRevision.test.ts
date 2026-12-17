import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getNote, createNoteWithContent, updateNote } from "../db";
import { NoteLRUCache } from "../noteCache";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const row = { id: "doc", title: "Photo", preview: "Photo", created_at: "v1", updated_at: "v1", is_pinned: false };

it("reuses an unchanged attachment only for its exact revision and refreshes metadata", async () => {
  const cached = { content: "original bytes", baseUpdatedAt: "v1", unsaved: false };
  vi.mocked(invoke).mockResolvedValueOnce({ ...row, content: "", is_pinned: true });
  const pending = getNote("doc", cached);
  cached.content = "new bytes";
  cached.baseUpdatedAt = "v2";
  expect(invoke).toHaveBeenLastCalledWith("get_note", { id: "doc", knownUpdatedAt: "v1" });
  expect(await pending).toMatchObject({ content: "original bytes", is_pinned: true });
  vi.mocked(invoke).mockResolvedValueOnce({ ...row, content: "", updated_at: "v3" });
  expect((await getNote("doc", cached))?.content).toBe("");
  vi.mocked(invoke).mockResolvedValueOnce(null);
  expect(await getNote("doc", cached)).toBeNull();
});

it("reads the authoritative document for dirty drafts and guards saves against the installed revision", async () => {
  const cache = new NoteLRUCache(1, 80);
  cache.set("doc", "old", "v1");
  cache.set("large", "x".repeat(4096), "v2");
  expect(cache.peek("doc")).toBeUndefined();
  cache.updateContent("doc", "draft", row.title, "v1");
  const draft = cache.peek("doc")!;
  vi.mocked(invoke).mockResolvedValueOnce({ ...row, content: "saved" });
  expect((await getNote("doc", draft))?.content).toBe("saved");
  expect(invoke).toHaveBeenLastCalledWith("get_note", { id: "doc" });
  vi.mocked(invoke).mockResolvedValueOnce("v3");
  await updateNote("doc", row.title, draft.content, draft.baseUpdatedAt);
  expect(invoke).toHaveBeenLastCalledWith("update_note", {
    id: "doc", title: row.title, content: "draft", expectedUpdatedAt: "v1",
  });
});

it("uses one insert and restores the local body without requiring an IPC echo", async () => {
  vi.mocked(invoke).mockClear().mockResolvedValueOnce(row);
  expect(await createNoteWithContent("Photo", "original")).toEqual({ ...row, content: "original" });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("create_note_with_content", { title: "Photo", content: "original" });
});
