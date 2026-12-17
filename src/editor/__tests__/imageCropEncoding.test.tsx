// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";
import { ImageCropModal } from "../ImageCropModal";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function openCrop() {
  let image!: HTMLImageElement;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  const drawImage = vi.fn();
  const context = { drawImage } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  let complete!: BlobCallback;
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => { complete = cb; });
  const onSave = vi.fn(), onClose = vi.fn();
  const root = createRoot(document.createElement("div"));
  const editor = { state: { doc: {} }, isDestroyed: false };
  act(() => root.render(<ImageCropModal editor={editor as Editor} src="data:image/png;base64,AA=="
    isOpen onSave={onSave} onClose={onClose} />));
  act(() => image.onload?.(new Event("load")));
  const save = () => act(() => { document.querySelector<HTMLButtonElement>(".crop-save")!.click(); });
  return { save, editor, encode, drawImage, onSave, onClose, image,
    finish: () => complete(new Blob(["png"], { type: "image/png" })),
    close: () => act(() => root.unmount()) };
}

it("encodes the natural pixel dimensions once, even with two clicks on a scaled preview", async () => {
  const crop = openCrop();
  try {
    crop.save();
    crop.save();
    expect(crop.encode).toHaveBeenCalledTimes(1);
    expect(crop.encode).toHaveBeenCalledWith(expect.any(Function), "image/png");
    expect(crop.drawImage).toHaveBeenCalledWith(crop.image, 0, 0, 4096, 3072, 0, 0, 4096, 3072);
    crop.finish();
    await vi.waitFor(() => expect(crop.onSave).toHaveBeenCalledWith("data:image/png;base64,cG5n"));
    expect(crop.onClose).toHaveBeenCalledTimes(1);
  } finally { crop.close(); }
});

it("drops late image results after navigation or closure", () => {
  const crop = openCrop();
  const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
  crop.save();
  crop.editor.state.doc = {};
  crop.finish();
  crop.save();
  crop.close();
  crop.finish();
  expect(read).not.toHaveBeenCalled();
  expect(crop.onSave).not.toHaveBeenCalled();
  expect(crop.onClose).not.toHaveBeenCalled();
});
