export interface CropRect { x: number; y: number; width: number; height: number }
export type CropHandle = "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e";

const MIN_SIZE = 40;
const clamp = (value: number, min: number, max: number) => Math.max(Math.min(min, max), Math.min(max, value));

/** Resizes from one handle and keeps the opposite edge still. A locked ratio
 * holds at the image edges too, where the crop stops growing. */
export function resizeCrop(
  rect: CropRect, handle: CropHandle, deltaX: number, deltaY: number,
  bounds: { width: number; height: number }, ratio?: number,
): CropRect {
  const west = handle.includes("w"), east = handle.includes("e");
  const north = handle.includes("n"), south = handle.includes("s");
  const right = rect.x + rect.width, bottom = rect.y + rect.height;
  const maxWidth = west ? right : bounds.width - rect.x;
  const maxHeight = north ? bottom : bounds.height - rect.y;
  let width = rect.width + (east ? deltaX : west ? -deltaX : 0);
  let height = rect.height + (south ? deltaY : north ? -deltaY : 0);
  if (ratio) {
    if (!east && !west) width = height * ratio;
    else if (north || south) width = Math.max(width, height * ratio);
    width = clamp(width, MIN_SIZE * Math.max(1, ratio), Math.min(maxWidth, maxHeight * ratio));
    height = width / ratio;
  } else {
    width = clamp(width, MIN_SIZE, maxWidth);
    height = clamp(height, MIN_SIZE, maxHeight);
  }
  return { x: west ? right - width : rect.x, y: north ? bottom - height : rect.y, width, height };
}
