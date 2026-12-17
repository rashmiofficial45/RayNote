// Only a single verified document can supply unchanged image bytes. Keep the
// original string with the active cache entry, never a second copy per revision.
type Source = { id: string; revision: string; positions: Map<string, number> };
let source: Source | undefined;
const prefix = '"src":"data:image/';
const minimum = 32 * 1024;
const sourceLimit = 8 * 1024 * 1024;

export function releaseImageSource(id?: string): void {
  if (!id || source?.id === id) source = undefined;
}

// Match the exact JSON written by the editor. Other encodings (including
// escaped URLs, Markdown and legacy content) travel unmodified.
function visit(content: string, emit: (uri: string, index: number, start: number, end: number) => void) {
  if (content.length < minimum || content.includes("\0")) return;
  let offset = 0;
  let ordinal = 0;
  while (true) {
    const marker = content.indexOf(prefix, offset);
    if (marker < 0) return;
    const start = marker + 7;
    const end = content.indexOf('"', start);
    if (end < 0) return;
    const uri = content.slice(start, end);
    if (uri.length >= minimum && !uri.includes("\\")) {
      emit(uri, ordinal, start, end);
    }
    ordinal++;
    offset = end + 1;
  }
}

export function rememberImages(id: string, revision: string, content: string, scanned?: Map<string, number>): void {
  releaseImageSource();
  // Do not pin exceptionally large strings outside the LRU.
  if (!revision || content.length > sourceLimit || content.length < minimum) return;
  const positions = scanned ?? new Map<string, number>();
  if (!scanned) visit(content, (uri, index) => positions.set(uri, index));
  if (positions.size) source = { id, revision, positions };
}

export function imageTransfer(id: string, revision: string | undefined, content: string) {
  if (content.length < minimum || content.length > 128 * 1024 * 1024) return;
  const previous = source?.id === id && source.revision === revision ? source.positions : undefined;
  const parts: string[] = [];
  const images: (number | string)[] = [];
  const order: number[] = [];
  const byUri = new Map<string, number>();
  const positions = content.length <= sourceLimit ? new Map<string, number>() : undefined;
  let offset = 0;
  visit(content, (uri, ordinal, start, end) => {
    positions?.set(uri, ordinal);
    let slot = byUri.get(uri);
    if (slot === undefined) {
      slot = images.push(previous?.get(uri) ?? uri) - 1;
      byUri.set(uri, slot);
    }
    order.push(slot);
    parts.push(content.slice(offset, start));
    offset = end;
  });
  if (!order.length || order.length > 4096) return;
  parts.push(content.slice(offset));
  return { payload: { content: parts.join("\0"), media: { images, order } }, positions };
}
