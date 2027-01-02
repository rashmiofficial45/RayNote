import type { JSONContent } from "@tiptap/core";
import { invoke } from "@tauri-apps/api/core";

/** Reuse the editor's JSON during saves so image data is never parsed a second time. */
export function previewFromDocument(doc: JSONContent): string {
  let text = "";
  const visit = (node: JSONContent) => {
    if (node.text) text = (text ? text + " " + node.text : node.text.trimStart());
    for (const child of node.content ?? []) {
      if (text.trimEnd().length > 80) return;
      visit(child);
    }
  };
  visit(doc);
  const preview = text.trim();
  return preview.length > 80 ? preview.slice(0, 80) + "…" : preview || "New note";
}

export function getPreviewText(contentOrPreview: string): string {
  if (!contentOrPreview) return "New note";
  const trimmed = contentOrPreview.trim();
  if (!trimmed.startsWith("{")) {
    return trimmed.length > 80 ? trimmed.slice(0, 80) + "…" : trimmed || "New note";
  }
  try {
    return previewFromDocument(JSON.parse(trimmed));
  } catch {
    return trimmed.length > 80 ? trimmed.slice(0, 80) + "…" : trimmed || "New note";
  }
}

export function getNoteTitle(title: string, previewOrContent?: string): string {
  const raw = (title && title.trim())
    ? title.trim()
    : (previewOrContent ? getPreviewText(previewOrContent) : "Untitled Note");
  // Clean markdown prefixes like '> # ', '# ', '## ', '- ', '* ' so titlebar displays crisp text
  const cleaned = raw.replace(/^[>\s#*-]+/, "").trim();
  const display = cleaned || raw || "Untitled Note";
  return display.length > 40 ? display.slice(0, 40) + "…" : display;
}

/** Only strip a leading metadata mapping. Two Markdown thematic breaks can
 * also surround ordinary paragraphs, which must never be discarded. */
export function splitFrontmatter(text: string) {
  const block = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const unchanged = { body: text, title: "" };
  if (!block) return unchanged;

  let hasField = false;
  let recognized = false;
  let title = "";
  for (const line of block[1].split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (hasField && /^\s+/.test(line)) continue;
    const field = /^([\w.-]+)[ \t]*:(?:[ \t]+(.*)|$)/.exec(line);
    if (!field) return unchanged;
    hasField = true;
    recognized ||= /^(title|description|date|created|updated|author|tags|categories|aliases|layout|draft|published|slug)$/i.test(field[1]);
    if (field[1].toLowerCase() !== "title") continue;
    const value = (field[2] || "").trim();
    const single = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
    const double = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(value);
    if (single) title = single[1].replace(/''/g, "'");
    else if (double) {
      try { title = JSON.parse(double[1]); } catch { return unchanged; }
    } else if (/^["'|>]/.test(value)) return unchanged;
    else title = value.replace(/\s+#.*$/, "");
  }
  return recognized ? { body: text.slice(block[0].length), title: title.trim() } : unchanged;
}

export function extractTitleFromMarkdown(text: string, fallbackFileName = "Untitled"): string {
  if (!text || !text.trim()) {
    const base = fallbackFileName.replace(/\.(md|markdown|txt)$/i, "").trim();
    return base || "Untitled Note";
  }

  const { body: cleanText, title } = splitFrontmatter(text);
  if (title && !/^#\s+\S/.test(cleanText.trimStart())) return title;
  const lines = cleanText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;

    // Check Setext style header (line followed by === or ---)
    if (i + 1 < lines.length) {
      const nextLine = lines[i + 1].trim();
      if (/^={2,}$/.test(nextLine) || /^-{2,}$/.test(nextLine)) {
        const cleaned = rawLine.replace(/^[#\s*`_~]+|[#\s*`_~]+$/g, "").trim();
        if (cleaned) return cleaned.slice(0, 100);
      }
    }

    // Check ATX style header (# Title, ## Title, etc.)
    if (/^#{1,6}\s+/.test(rawLine)) {
      const cleaned = rawLine.replace(/^#{1,6}\s+/, "").replace(/[#\s*`_~]+$/, "").trim();
      if (cleaned) return cleaned.slice(0, 100);
    }

    // First non-empty line (clean markdown marks, bullets, quotes)
    let candidate = rawLine
      .replace(/^[-*+]\s+/, "") // bullets
      .replace(/^\d+\.\s+/, "") // numbered items
      .replace(/^>\s+/, "") // blockquotes
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // links [text](url) -> text
      .replace(/[*_`~#]/g, "") // styling marks
      .trim();

    if (candidate) {
      // Skip markdown code fence opening or raw HTML comments
      if (candidate.startsWith("```") || candidate.startsWith("<!--")) {
        continue;
      }
      return candidate.length > 80 ? candidate.slice(0, 80) + "…" : candidate;
    }
  }

  const base = fallbackFileName.replace(/\.(md|markdown|txt)$/i, "").trim();
  return base || "Untitled Note";
}

/** Uses a fence longer than any backtick run in the source, preserving nested Markdown examples. */
export function markdownCodeBlock(code: string, language = ""): string {
  let fenceLength = 3;
  for (const match of code.matchAll(/`+/g)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = "`".repeat(fenceLength);
  const info = String(language).replace(/[\r\n`]/g, "");
  return `${fence}${info}\n${code}\n${fence}\n\n`;
}

export function escapeMarkdownText(value: string, inLink = false): string {
  // Only escape what would change the meaning. Keep these rules in step with
  // escape_markdown_text in src-tauri/src/commands.rs.
  const text = value
    .replace(/&(?=#?[a-z\d]+;)/gi, "&amp;")
    .replace(/<(?=[a-z/!?])/gi, "&lt;")
    .replace(/^([ \t]*)>/gm, "$1&gt;")
    .replace(/\\(?=[!-/:-@[-`{-~]|$)/gm, "\\\\")
    .replace(/[`*~[\]]/g, "\\$&")
    // Underscores inside a word never start emphasis.
    .replace(/_+/g, (run, index: number, text: string) =>
      /[\p{L}\p{N}]$/u.test(text.slice(Math.max(0, index - 2), index)) &&
      /^[\p{L}\p{N}]/u.test(text.slice(index + run.length, index + run.length + 2))
        ? run : run.replace(/_/g, "\\_"))
    .replace(/^([ \t]*\d+)([.)])(?=\s|$)/gm, "$1\\$2")
    .replace(/^([ \t]*)([+-])(?=\s|$)/gm, "$1\\$2")
    .replace(/^([ \t]*)([-=])(?=[-=]*[ \t]*$)/gm, "$1\\$2")
    .replace(/(^|\s)(#+)(?=\s|$)/g, "$1\\$2");
  // An address the user left as plain text would become a link.
  return inLink ? text : text.replace(/:(?=\/\/)/g, "\\:");
}

export function markdownInlineCode(value: string): string {
  let longest = 0;
  for (const m of value.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  const fence = "`".repeat(longest + 1);
  const padding = value.startsWith("`") || value.endsWith("`") || (/^ .* $/.test(value) && /\S/.test(value)) ? " " : "";
  return `${fence}${padding}${value}${padding}${fence}`;
}

// Markdown engines disagree about emoji, so treat them like letters.
const TOUCHES_TEXT = /[\p{L}\p{N}]|[^\x00-\x7f\s]/u;

/** Markdown ignores ** next to punctuation inside a word, as in foo**(bar)**baz,
 * and runs of the same delimiter merge. Use the HTML tag in those places. */
function wrapMarkdownMark(text: string, delimiter: string, tag: string, around?: { before: string; after: string }): string {
  const match = text.match(/^(\s*)([\s\S]*?\S)(\s*)$/);
  if (!match) return text;
  const [, leading, core, trailing] = match;
  if (around) {
    const inner = core.replace(/^[*~]+|[*~]+$/g, "");
    const opens = leading || !TOUCHES_TEXT.test(around.before) || /^[\p{L}\p{N}]/u.test(inner);
    const closes = trailing || !TOUCHES_TEXT.test(around.after) || /[\p{L}\p{N}]$/u.test(inner);
    if (!opens || !closes || (!leading && around.before === delimiter[0])) {
      return `${leading}<${tag}>${core}</${tag}>${trailing}`;
    }
  }
  return `${leading}${delimiter}${core}${delimiter}${trailing}`;
}

function markdownImage(attrs: JSONContent["attrs"]): string {
  const alt = escapeMarkdownText(String(attrs?.alt ?? "").replace(/[\r\n]/g, " "));
  const title = String(attrs?.title ?? "").replace(/[\r\n]/g, " ").replace(/["\\]/g, "\\$&");
  const src = String(attrs?.src ?? "").trim().replace(/[\s()<>"|\\]/g,
    ch => ch === "(" ? "%28" : ch === ")" ? "%29" : encodeURIComponent(ch));
  return `![${alt}](${src}${title ? ` "${title}"` : ""})`;
}

export function serializeMarkdownInline(node: any, options?: { inTable?: boolean; readable?: boolean },
  around?: { before: string; after: string }): string {
  const readable = options?.readable;
  if (node?.type === "image") return markdownImage(node.attrs);
  if (node?.type === "hardBreak") return options?.inTable ? "<br>" : "  \n";
  if (!node?.text) return "";
  const marks = node.marks || [];
  let text = marks.some((m: any) => m.type === "code") ? markdownInlineCode(node.text)
    : readable ? node.text : escapeMarkdownText(node.text, marks.some((m: any) => m.type === "link"));
  for (const mark of marks) {
    switch (mark.type) {
      case "bold": text = wrapMarkdownMark(text, "**", "strong", around); break;
      case "italic": text = wrapMarkdownMark(text, "*", "em", around); break;
      case "strike": text = wrapMarkdownMark(text, "~~", "s", around); break;
      case "underline": if (!readable) text = `<u>${text}</u>`; break;
      case "highlight": if (!readable) text = `<mark>${text}</mark>`; break;
      case "link": {
        // A bare address is already a link in the apps that support them.
        if (readable && node.text === mark.attrs?.href) break;
        const href = String(mark.attrs?.href || "").replace(/[\s()<>\\]/g, c => c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c));
        text = `[${text}](${href})`;
        break;
      }
    }
  }
  return text;
}

/** Neighboring text decides whether a mark can use its Markdown delimiter. */
function serializeMarkdownNodes(nodes: any[] = [], options?: { inTable?: boolean; readable?: boolean }): string {
  return nodes.reduce((out: string, node, index) => {
    const next = nodes[index + 1];
    // An exclamation mark before a link would turn it into an image.
    if (!options?.readable && out.endsWith("!") && node.marks?.some((mark: any) => mark.type === "link")) {
      out = out.slice(0, -1) + "\\!";
    }
    return out + serializeMarkdownInline(node, options, options?.readable ? undefined : {
      before: Array.from(out.slice(-2)).pop() ?? "",
      // Engines disagree about two delimiters side by side, so count a marked
      // neighbor as a letter.
      after: next?.type !== "text" ? "" : next.marks?.length ? "x" : Array.from(String(next.text).slice(0, 2))[0] ?? "",
    });
  }, "");
}

// A pipe table needs one physical line per row. Raw fences or pipes here
// would split the row and can discard the cell immediately to the right.
function tableCodeBlock(node: JSONContent): string {
  const language = String(node.attrs?.language ?? "").replace(/[^a-z0-9_+#.-]/gi, "");
  const code = (node.content ?? []).map(n => n.text ?? "").join("")
    .replace(/[&<>|:.@\\`*_~\[\]\r\n]/g, ch => `&#${ch.charCodeAt(0)};`);
  return `<pre><code${language ? ` class="language-${language}"` : ""}>${code}</code></pre>`;
}

/** `readable` is for the clipboard: no escaping and no tags only RayNote reads. */
export function noteContentToMarkdown(content: string, fallbackTitle = "", { readable = false } = {}): string {
  if (!content) return `# ${fallbackTitle}\n\n`;
  try {
    const doc = typeof content === "string" ? JSON.parse(content) : content;
    if (doc?.type !== "doc" || !Array.isArray(doc.content)) return content;

    const lines: string[] = [];

    function serializeNode(node: any, indent = ""): string {
      if (!node) return "";
      switch (node.type) {
        case "heading": {
          const level = Math.min(Math.max(node.attrs?.level || 1, 1), 6);
          const prefix = "#".repeat(level) + " ";
          const text = serializeMarkdownNodes(node.content, { inTable: true, readable });
          return `${prefix}${text}\n\n`;
        }
        case "paragraph": {
          if (!node.content?.length) return readable ? "\n" : "<p></p>\n\n";
          const text = serializeInline(node.content);
          return `${text}\n\n`;
        }
        case "bulletList": {
          const items = (node.content || []).map((item: any) => {
            const lines: string[] = [];
            (item.content || []).forEach((child: any, idx: number) => {
              if (idx === 0 && child.type === "heading") {
                lines.push(`${indent}- ${serializeNode(child).trimEnd()}`);
              } else if (child.type === "paragraph") {
                const text = serializeListText(child, idx, item);
                if (idx === 0) {
                  lines.push(`${indent}- ${text}`);
                } else {
                  lines.push("");
                  lines.push(`${indent}  ${text}`);
                }
                if (needsBlankLine(text, idx, item)) lines.push("");
              } else if (child.type === "bulletList" || child.type === "orderedList" || child.type === "taskList") {
                lines.push(serializeNode(child, indent + "  ").trimEnd());
              } else {
                lines.push(serializeNode(child).trimEnd().split("\n").map(line => `${indent}  ${line}`).join("\n"));
              }
            });
            return lines.join("\n");
          });
          return items.join("\n") + "\n\n";
        }
        case "orderedList": {
          const start = node.attrs?.start ?? 1;
          const items = (node.content || []).map((item: any, idx: number) => {
            const prefix = `${start + idx}. `;
            const indentPrefix = " ".repeat(prefix.length);
            const lines: string[] = [];
            (item.content || []).forEach((child: any, cIdx: number) => {
              if (cIdx === 0 && child.type === "heading") {
                lines.push(`${indent}${prefix}${serializeNode(child).trimEnd()}`);
              } else if (child.type === "paragraph") {
                const text = serializeListText(child, cIdx, item);
                if (cIdx === 0) {
                  lines.push(`${indent}${prefix}${text}`);
                } else {
                  lines.push("");
                  lines.push(`${indent}${indentPrefix}${text}`);
                }
                if (needsBlankLine(text, cIdx, item)) lines.push("");
              } else if (child.type === "bulletList" || child.type === "orderedList" || child.type === "taskList") {
                lines.push(serializeNode(child, indent + indentPrefix).trimEnd());
              } else {
                lines.push(serializeNode(child).trimEnd().split("\n").map(line => `${indent}${indentPrefix}${line}`).join("\n"));
              }
            });
            return lines.join("\n");
          });
          return items.join("\n") + "\n\n";
        }
        case "taskList": {
          const items = (node.content || []).map((item: any) => {
            const checked = item.attrs?.checked ? "[x]" : "[ ]";
            const prefix = `- ${checked} `;
            const lines: string[] = [];
            (item.content || []).forEach((child: any, idx: number) => {
              if (idx === 0 && child.type === "heading") {
                lines.push(`${indent}${prefix}${serializeNode(child).trimEnd()}`);
              } else if (child.type === "paragraph") {
                const text = serializeListText(child, idx, item);
                if (idx === 0) {
                  lines.push(`${indent}${prefix}${text}`);
                } else {
                  lines.push("");
                  lines.push(`${indent}  ${text}`);
                }
                if (needsBlankLine(text, idx, item)) lines.push("");
              } else if (child.type === "bulletList" || child.type === "orderedList" || child.type === "taskList") {
                lines.push(serializeNode(child, indent + "  ").trimEnd());
              } else {
                lines.push(serializeNode(child).trimEnd().split("\n").map(line => `${indent}  ${line}`).join("\n"));
              }
            });
            return lines.join("\n");
          });
          return items.join("\n") + "\n\n";
        }
        case "listItem": {
          // Bare selected list items keep a list marker when their parent is outside the Slice.
          return serializeNode({ type: "bulletList", content: [node] }, indent);
        }
        case "taskItem": {
          return serializeNode({ type: "taskList", content: [node] }, indent);
        }
        case "blockquote": {
          const text = (node.content || [])
            .map((p: any) => serializeNode(p).trim())
            .join("\n\n");
          return (
            text
              .split("\n")
              .map((l: string) => `> ${l}`)
              .join("\n") + "\n\n"
          );
        }
        case "codeBlock": {
          const lang = node.attrs?.language || "";
          const text = (node.content || []).map((n: any) => n.text || "").join("");
          return markdownCodeBlock(text, lang);
        }
        case "table": {
          const rows = node.content || [];
          if (rows.length === 0) return "";
          const tableLines: string[] = [];
          // Pipe tables require headers. Preserve the original row type for reimport.
          if (!readable && rows[0].content?.every((cell: JSONContent) => cell.type === "tableCell")) {
            tableLines.push("<!-- raynote:headerless -->", "");
          }
          rows.forEach((row: any, rIdx: number) => {
            const cells = (row.content || []).map((cell: any) => {
              const cellText = (cell.content || [])
                .map((p: any) => {
                  if (p.type === "paragraph") {
                    return serializeMarkdownNodes(p.content, { inTable: true, readable });
                  }
                  if (p.type === "codeBlock") return tableCodeBlock(p);
                  return serializeNode(p).trim();
                })
                .join("<br><br>");
              return cellText.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|");
            });
            tableLines.push(`| ${cells.join(" | ")} |`);
            if (rIdx === 0) {
              tableLines.push(`| ${cells.map(() => "---").join(" | ")} |`);
            }
          });
          return tableLines.join("\n") + "\n\n";
        }
        case "image": {
          return markdownImage(node.attrs) + "\n\n";
        }
        case "youtube": {
          const src = node.attrs?.src || "";
          return `${src}\n\n`;
        }
        case "iframe": {
          const src = node.attrs?.src || "";
          const w = node.attrs?.width || "100%";
          const h = node.attrs?.height || 315;
          return `<iframe src="${src}" width="${w}" height="${h}" allowfullscreen></iframe>\n\n`;
        }
        case "horizontalRule": {
          return "---\n\n";
        }
        default: {
          if (node.content) {
            return node.content
              .map((child: any) => serializeNode(child, indent))
              .join("");
          }
          return node.text || "";
        }
      }
    }

    const serializeInline = (nodes: any[]) => serializeMarkdownNodes(nodes, { readable });
    // Content after an empty line would leave the list item. Mark the line, and
    // separate it from the next block. A checkbox already marks its own line.
    const serializeListText = (child: any, index: number, item: any) => serializeInline(child.content) ||
      (!readable && (index > 0 || (item.type !== "taskItem" && item.content.length > 1)) ? "<p></p>" : "");
    const needsBlankLine = (text: string, index: number, item: any) => !readable &&
      (!text || text === "<p></p>") && item.content[index + 1] && item.content[index + 1].type !== "paragraph";

    const first = doc.content[0];
    const title = fallbackTitle.trim();
    const textOf = (nodes: any[]) => nodes.map(n => n.text || "").join("").trim();
    const firstNodes: any[] = first?.content || [];
    const lineEnd = firstNodes.findIndex(n => n.type === "hardBreak");
    const firstLine = textOf(lineEnd < 0 ? firstNodes : firstNodes.slice(0, lineEnd));
    // A note can take its title from an opening paragraph, cut to 120 characters.
    const hasTitle = first?.type === "heading" ? textOf(firstNodes) === title
      : first?.type === "paragraph" && (firstLine === title || (title.length > 100 && firstLine.startsWith(title)));
    if (title && !hasTitle) {
      lines.push(`# ${escapeMarkdownText(title)}\n\n`);
    }

    for (const child of doc.content) {
      lines.push(serializeNode(child));
    }

    return lines.join("").trim() + "\n";
  } catch {
    return content;
  }
}

export function noteContentToPlainText(content: string, fallbackTitle = "Untitled"): string {
  if (!content) return fallbackTitle;
  try {
    const doc = typeof content === "string" ? JSON.parse(content) : content;
    if (doc?.type !== "doc" || !Array.isArray(doc.content)) return content;
    const inline = (node: any): string => node.type === "hardBreak" ? "\n"
      : node.text ?? (node.content || []).map(inline).join("");
    const children = (node: any): string[] => (node.content || []).flatMap(block);
    function block(node: any): string[] {
      switch (node.type) {
        case "horizontalRule": return ["---"];
        case "image": return [];
        case "heading":
        case "paragraph":
        case "codeBlock": return inline(node).split("\n");
        case "bulletList":
        case "orderedList":
        case "taskList":
          return (node.content || []).flatMap((item: any, index: number) => {
            const marker = node.type === "taskList" ? (item.attrs?.checked ? "[x] " : "[ ] ")
              : node.type === "orderedList" ? `${(node.attrs?.start ?? 1) + index}. ` : "- ";
            const indent = " ".repeat(marker.length);
            return children(item).map((line, i) => i ? (line && indent + line) : marker + line);
          });
        case "tableRow": return [(node.content || []).map((cell: any) => children(cell).join(" ")).join("\t")];
        default: return node.text ? [node.text] : children(node);
      }
    }
    return children(doc).join("\n").trim();
  } catch {
    return content;
  }
}

export async function downloadFile(filename: string, content: string): Promise<string> {
  // WKWebView can cancel an anchor download without reporting an error to JS.
  if ("__TAURI_INTERNALS__" in window) {
    return invoke<string>("download_markdown", { filename, content });
  }
  const mimeType = "text/markdown";
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
