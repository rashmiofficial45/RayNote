import { getSchema, type JSONContent } from "@tiptap/core";
import { DOMParser as SchemaParser, type Schema } from "@tiptap/pm/model";
import { getExtensions } from "./extensions";
import { markdownToTipTapContent } from "./markdownUtils";

export interface PreparedImport {
  title: string;
  doc: JSONContent;
  images: Map<string, JSONContent[]>;
}

export function textDocument(text: string, fallback: string): JSONContent {
  const lines = text.split(/\r\n?|\n/);
  if (!lines[0].trim() && fallback) lines.unshift(fallback);
  return {
    type: "doc",
    content: lines.map((line, index) => ({
      ...(index ? { type: "paragraph" } : { type: "heading", attrs: { level: 1 } }),
      content: line ? [{ type: "text", text: line }] : [],
    })),
  };
}

/** Unsupported markup should remain readable as text, including in older raw
 * Markdown imports. Never silently discard markup or relax JSON validation. */
export function parseMarkdownDocument(text: string, schema: Schema, fallback = ""): JSONContent {
  const dom = markdownToTipTapContent(text, { ensureFirstLineH1: true, fallbackTitle: fallback, forNote: true });
  if (typeof dom === "string") return textDocument(text, fallback);

  // ProseMirror handles table wrappers transparently, but TipTap's strict
  // HTML catch-all treats even the generated <tbody> as unknown. Keep those
  // wrappers and detect unsupported markup in the same pass as parsing.
  let unsupported = false;
  const parser = new SchemaParser(schema, [
    ...SchemaParser.fromSchema(schema).rules,
    { tag: "thead,tbody,tfoot,div,span", skip: true },
    { tag: "*", getAttrs: () => { unsupported = true; return false; } },
  ]);
  const node = parser.parse(dom);
  if (unsupported) return textDocument(text, fallback);
  node.check();
  return node.toJSON();
}

function relativeImagePath(src: string) {
  if (/^(?:https?:|data:image\/)/i.test(src)) return null;
  let path = src.split(/[?#]/, 1)[0];
  // A filename can contain a plain percent sign, as in "50% off.png".
  try { path = decodeURIComponent(path); } catch { path = path.replace(/%20/g, " "); }
  path = path.replace(/^\.\//, "").normalize();
  if (/[\\:\u0000-\u001f]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Choose a Markdown file with safe relative image paths.");
  }
  return path;
}

export function prepareImport(file: { name: string; content: string }, schema?: Schema): PreparedImport {
  const fallback = file.name.replace(/\.(md|markdown|txt)$/i, "").trim() || "Untitled Note";
  const doc = /\.txt$/i.test(file.name)
    ? textDocument(file.content, fallback)
    : parseMarkdownDocument(file.content, schema ?? getSchema(getExtensions()), fallback);
  const title = doc.content?.[0]?.content?.map(node => node.text ?? "").join("").trim() || fallback;
  const images = new Map<string, JSONContent[]>();
  const collect = (node: JSONContent) => {
    if (node.type === "image" && node.attrs) {
      const path = relativeImagePath(node.attrs.src.trim());
      if (!path) return;
      if (!images.has(path)) images.set(path, []);
      images.get(path)!.push(node);
    }
    node.content?.forEach(collect);
  };
  collect(doc);
  return { title, doc, images };
}

// Only use explicitly selected files. A selected directory may be either the
// export root or its attachments subfolder. Never resolve paths on disk.
export async function embedAttachments({ images }: PreparedImport, files: File[]) {
  const byPath = new Map<string, File | null>();
  const add = (path: string, file: File) => {
    const key = path.normalize();
    byPath.set(key, byPath.has(key) ? null : file);
  };
  for (const file of files) {
    if (file.webkitRelativePath) {
      add(file.webkitRelativePath, file);
      add(file.webkitRelativePath.replace(/^[^/]+\//, ""), file);
    } else add(file.name, file);
  }
  const used = new Set<File>();
  const matches = Array.from(images.keys(), path => {
    const basename = path.split("/").pop()!;
    const candidate = byPath.get(basename);
    const file = byPath.has(path) ? byPath.get(path) : candidate?.webkitRelativePath ? null : candidate;
    if (!file || used.has(file) || !file.size || !file.type.startsWith("image/")) {
      throw new Error("Missing or ambiguous image “" + path + "”. Select all referenced images together.");
    }
    used.add(file);
    return { path, file };
  });

  // FileReader preserves original bytes. Read sequentially to avoid several
  // in-flight base64 conversions at once, and only modify the doc on success.
  const urls = new Map<string, string>();
  for (const { path, file } of matches) {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reader.onabort = () => reject(new Error("Could not read “" + path + "”."));
      reader.readAsDataURL(file);
    });
    urls.set(path, url);
  }
  for (const [path, url] of urls) {
    for (const node of images.get(path)!) node.attrs!.src = url;
  }
}
