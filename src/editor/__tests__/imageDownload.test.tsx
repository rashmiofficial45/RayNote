// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ImageCropModal } from "../ImageCropModal";

const original = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(src = original) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let image!: HTMLImageElement;
  vi.stubGlobal("Image", class {
    constructor() {
      image = document.createElement("img");
      Object.defineProperties(image, {
        naturalWidth: { value: 4096 }, naturalHeight: { value: 3072 },
      });
      return image;
    }
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(560);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(432);
  const onSave = vi.fn();
  const onClose = vi.fn();
  root = createRoot(document.createElement("div"));
  act(() => root.render(<ImageCropModal isOpen alt="Photo.GIF" src={src} onSave={onSave} onClose={onClose} />));
  act(() => image.onload?.(new Event("load")));
  const download = () => document.querySelector<HTMLButtonElement>('[title="Download image"]')!.click();
  return { download, onSave, onClose };
}

it("sends the original, unmodified data URL once and waits for a confirmed write", async () => {
  let resolve!: () => void;
  const invoke = vi.fn(() => new Promise<void>(done => { resolve = done; }));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const modal = open();
  act(() => { modal.download(); modal.download(); });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["download_image", { title: "Photo", src: original }]);
  expect(document.querySelector('[role="status"]')).toBeNull();
  await act(async () => resolve());
  expect(document.querySelector('[role="status"]')?.textContent).toContain("saved to Downloads");
  expect(modal.onSave).not.toHaveBeenCalled();
});

it("downloads only the selected pixels at full resolution as PNG without editing the note", async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => {
    done(new Blob(["png"], { type }));
  });
  const modal = open();
  act(() => document.querySelector<HTMLButtonElement>(".crop-aspect-trigger")!.click());
  act(() => document.querySelectorAll<HTMLButtonElement>(".crop-aspect-option")[2].click());
  await act(async () => {
    modal.download();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  });
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 512, 0, 3072, 3072, 0, 0, 3072, 3072);
  expect(invoke.mock.calls[0].slice(0, 2)).toEqual(["download_image", { title: "Photo", src: "data:image/png;base64,cG5n" }]);
  expect(modal.onSave).not.toHaveBeenCalled();
  expect(modal.onClose).not.toHaveBeenCalled();
});

it("reports native failures without falling back to a canceled anchor or blocking retries", async () => {
  const invoke = vi.fn().mockRejectedValueOnce("No space").mockResolvedValue(undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const modal = open();
  await act(async () => modal.download());
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Could not save");
  expect(anchor).not.toHaveBeenCalled();
  await act(async () => modal.download());
  expect(document.querySelector('[role="status"]')?.textContent).toContain("saved to Downloads");
});

it("never sends a linked image URL to the native file writer", () => {
  const invoke = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const modal = open("https://example.com/photo.png");
  act(modal.download);
  expect(invoke).not.toHaveBeenCalled();
  expect(document.querySelector('[role="status"]')?.textContent).toContain("embedded images");
});

it("keeps browser downloads available outside Tauri", () => {
  let requested = "";
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    requested = this.href;
  });
  const modal = open();
  act(modal.download);
  expect(requested).toBe(original);
});
