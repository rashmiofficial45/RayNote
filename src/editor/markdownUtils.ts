import { marked, type Tokens } from "marked";
import { noteContentToMarkdown, splitFrontmatter } from "../lib/utils";
import type { Slice } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/core";

/**
 * Checks if a string contains Markdown formatting syntax.
 */
export function isMarkdownContent(text: string): boolean {
  if (!text || !text.trim()) return false;
  
  // Quick check for common markdown patterns:
  // - Headings (# H1, ## H2, etc.)
  // - Task lists (- [ ] or - [x])
  // - Bullet lists (- item, * item, + item)
  // - Ordered lists (1. item)
  // - Blockquotes (> quote)
  // - Code blocks (```lang ... ```)
  // - Inline code (`code`)
  // - Markdown links ([text](url))
  // - Bold / italic / strikethrough (**bold**, *italic*, ~~strike~~, __bold__)
  // - Horizontal rules (--- or *** or ___)
  const patterns = [
    /(?:^|\n)#{1,6}\s+\S+/m,
    /(?:^|\n)\s*[-*+]\s+\[[ xX]\]\s+/m,
    /(?:^|\n)\s*[-*+]\s+\S+/m,
    /(?:^|\n)\s*\d+\.\s+\S+/m,
    /(?:^|\n)\s*>\s+\S+/m,
    /```[\s\S]*?```|(?:^|\n) {0,3}~{3,}[^\n]*\n[\s\S]*?\n {0,3}~{3,}/,
    /`[^`\n]+`/,
    /\[[^\]\n]+\]\([^)\n]+\)/,
    /\*\*[^*]+?\*\*|__[^_]+?__|~~[^~]+?~~|\*[^*]+?\*/,
    /(?:^|\n)\s*(?:---|___|\*\*\*)\s*(?:\n|$)/m,
    /\|.+?\|.+?\|/,
    /<iframe[\s\S]*?<\/iframe>/i,
  ];

  return patterns.some((p) => p.test(text));
}

// Filenames and YAML scalars are data, not embedded Markdown/HTML.
function literalHeading(text: string) {
  return text.replace(/[\r\n]+/g, " ").replace(/[\\*_`~#\[\]<>&]/g, "\\$&");
}

/**
 * Ensures the first content line of a Markdown document is formatted as a Heading 1 (# Title).
 * - Extracts and converts frontmatter `title: ...` into an H1 if present.
 * - Leaves existing `# Title` and setext `Title\n===` untouched.
 * - Promotes leading sub-headings (`## Title`, `### Title`, etc.) to H1.
 * - Promotes the first non-empty text line / paragraph to H1.
 * - Uses fallbackTitle if the markdown has no text lines.
 */
export function ensureFirstLineHeading(md: string, fallbackTitle?: string): string {
  if (!md || !md.trim()) {
    return fallbackTitle ? `# ${literalHeading(fallbackTitle)}\n` : "";
  }

  const { body, title: frontmatterTitle } = splitFrontmatter(md);
  const text = body.trim();
  if (frontmatterTitle) {
    if (/^#\s+/.test(text)) {
      return text;
    }
    return `# ${literalHeading(frontmatterTitle)}\n\n${text}`;
  }

  // 2. If it already starts with H1: e.g. '# Title'
  if (/^#\s+\S+/.test(text)) {
    return text;
  }

  // Only inspect the opening lines. Splitting a long document into a second
  // array of paragraphs and then another of lines is unnecessary for a title.
  if (/^[^\r\n]+\r?\n={2,}[ \t]*(?:\r?\n|$)/.test(text)) return text;
  if (/^#{2,6}[ \t]+\S/.test(text)) return text.replace(/^#{2,6}[ \t]+/, "# ");

  const [first = "", second = ""] = text.split(/\r?\n/, 2);
  const firstLine = first.trim();
  const isSpecialBlock =
    firstLine.startsWith("```") ||
    firstLine.startsWith("~~~") ||
    firstLine.startsWith("![") ||
    firstLine.startsWith("<") ||
    /^(?:-{3,}|_{3,}|\*{3,})$/.test(firstLine) ||
    firstLine.startsWith("|") ||
    (firstLine.includes("|") && /^\s*:?-+\s*:?\s*\|/.test(second)) ||
    /^(?:[-*+]\s+|\d+[.)]\s+|>\s?)/.test(firstLine);

  if (firstLine && !isSpecialBlock) {
    return "# " + firstLine + text.slice(first.length);
  }

  if (fallbackTitle) {
    return `# ${literalHeading(fallbackTitle)}\n\n${text}`;
  }

  return text;
}

function getDocument(): Document | null {
  // Native webviews provide document. Node callers use the non-DOM fallback
  // below, keeping server-only DOM packages out of the client bundle.
  return typeof document !== "undefined" ? document.implementation.createHTMLDocument() : null;
}

/**
 * Converts Markdown text into TipTap-compatible HTML with full task list,
 * link, and heading support.
 */
export function markdownToTipTapHtml(
  md: string,
  options?: { ensureFirstLineH1?: boolean; fallbackTitle?: string }
): string {
  const content = markdownToTipTapContent(md, options);
  return typeof content === "string" ? content : content.innerHTML;
}

// Handle task headings during rendering. A document-wide walkTokens pass
// builds an array of callback results for every block and inline token.
class NoteRenderer extends marked.Renderer {
  override listitem(item: Tokens.ListItem): string {
    if (item.task) normalizeTaskHeading(item);
    return super.listitem(item);
  }
}

function normalizeTaskHeading(token: Tokens.ListItem) {
  // Marked treats the heading after a GFM checkbox as plain text.
  // Inspect the raw token so an escaped literal "\##" stays text.
  if (!token.tokens?.length) return;
  const match = /^(#{1,3})[ \t]+/.exec(token.text);
  if (!match) return;
  const first = token.tokens[0];
  const checkbox = first.type === "paragraph" ? first.tokens?.[0] : first;
  if (checkbox?.type !== "checkbox") return;
  const body = first.type === "paragraph" ? first : token.tokens[1];
  if (!body || (body.type !== "paragraph" && body.type !== "text")) return;
  const text = body.text.replace(/^\[[xX ]\]\s+/, "").slice(match[0].length);
  token.tokens.splice(0, first === body ? 1 : 2, checkbox, {
    type: "heading", depth: match[1].length, raw: body.raw, text,
    tokens: marked.Lexer.lexInline(text),
  });
}

/** Keep the normalized DOM for schema-based imports. This avoids serializing
 * and reparsing the full HTML, particularly expensive with embedded images. */
export function markdownToTipTapContent(
  md: string,
  options?: { ensureFirstLineH1?: boolean; fallbackTitle?: string }
): HTMLElement | string {
  if (!md && !options?.fallbackTitle) return "";

  let processedMd = md;
  if (options?.ensureFirstLineH1) {
    processedMd = ensureFirstLineHeading(md, options.fallbackTitle);
  }
  if (!processedMd) return "";

  // Parse using marked with GFM (GitHub Flavored Markdown)
  let html = marked.parse(processedMd, {
    gfm: true,
    breaks: true,
    async: false,
    renderer: new NoteRenderer(),
  }) as string;

  // Convert marked task lists into TipTap schema format:
  // marked outputs <li><input disabled="" type="checkbox"> or <input checked="" ...>
  // TipTap requires <ul data-type="taskList"><li data-type="taskItem" data-checked="true|false"><p>...</p></li></ul>
  
  const doc = getDocument();
  if (doc) {
    const container = doc.createElement("div");
    container.innerHTML = html;

    for (const table of container.querySelectorAll("table")) {
      let marker = table.previousSibling;
      while (marker?.nodeType === 3 && !marker.textContent?.trim()) marker = marker.previousSibling;
      if (marker?.nodeType !== 8 || marker.textContent?.trim() !== "raynote:headerless") continue;
      for (const header of table.querySelectorAll(":scope > thead > tr > th")) {
        const cell = doc.createElement("td");
        cell.append(...Array.from(header.childNodes));
        header.replaceWith(cell);
      }
      marker.remove();
    }

    // Both exporters use two breaks between paragraphs in a pipe-table cell.
    // Recreate blocks before the schema parser folds inline runs together.
    for (const cell of container.querySelectorAll("td, th")) {
      if (!cell.querySelector("br + br")) continue;
      const blocks = doc.createDocumentFragment();
      let paragraph = doc.createElement("p");
      const flush = () => {
        if (paragraph.hasChildNodes()) blocks.append(paragraph);
        paragraph = doc.createElement("p");
      };
      while (cell.firstChild) {
        const child = cell.firstChild;
        if (child.nodeName === "BR" && child.nextSibling?.nodeName === "BR") {
          child.nextSibling.remove();
          child.remove();
          flush();
        } else if (/^(PRE|P|UL|OL|BLOCKQUOTE|TABLE|H[1-6])$/.test(child.nodeName)) {
          flush();
          blocks.append(child);
        } else paragraph.append(child);
      }
      flush();
      cell.append(blocks);
    }

    const checkboxes = container.querySelectorAll(
      'li > input[type="checkbox"], li > p:first-child > input[type="checkbox"]'
    );
    for (const cb of Array.from(checkboxes)) {
      const isChecked = (cb as HTMLInputElement).checked || cb.hasAttribute("checked");
      const li = cb.closest("li");
      if (!li) continue;
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", String(isChecked));
      cb.remove();

      const label = doc.createElement("label");
      label.setAttribute("contenteditable", "false");
      const newCb = doc.createElement("input");
      newCb.type = "checkbox";
      newCb.disabled = true;
      if (isChecked) newCb.setAttribute("checked", "checked");
      label.appendChild(newCb);

      const div = doc.createElement("div");
      let paragraph: HTMLParagraphElement | null = null;
      // TaskItem parses only this div. Keep nested blocks and following paragraphs
      // inside it, in source order, wrapping only direct inline runs.
      while (li.firstChild) {
        const child = li.firstChild;
        if (child.nodeType === 1 && /^(P|UL|OL|PRE|BLOCKQUOTE|H[1-6]|TABLE|DIV|HR)$/.test(child.nodeName)) {
          paragraph = null;
          div.appendChild(child);
        } else if (!paragraph && child.nodeType === 3 && !child.textContent?.trim()) {
          child.remove();
        } else {
          if (!paragraph) {
            paragraph = doc.createElement("p");
            div.appendChild(paragraph);
          }
          paragraph.appendChild(child);
        }
      }
      if (!div.firstChild) div.appendChild(doc.createElement("p"));
      li.appendChild(label);
      li.appendChild(div);
    }

    // A TipTap list cannot mix listItem and taskItem children. Split into
    // consecutive runs rather than relabeling ordinary items as tasks.
    for (const list of Array.from(container.querySelectorAll('ul, ol')).reverse()) {
      const items = Array.from(list.children).filter(child => child.tagName === 'LI');
      if (!items.some(item => item.getAttribute('data-type') === 'taskItem')) continue;
      const fragment = doc.createDocumentFragment();
      let run: HTMLElement | null = null;
      let previousTask: boolean | undefined;
      items.forEach((item, index) => {
        const task = item.getAttribute('data-type') === 'taskItem';
        if (!run || task !== previousTask) {
          run = doc.createElement(task ? 'ul' : list.tagName.toLowerCase());
          if (task) run.setAttribute('data-type', 'taskList');
          else if (list.tagName === 'OL') run.setAttribute('start', String(Number(list.getAttribute('start') || 1) + index));
          fragment.appendChild(run);
          previousTask = task;
        }
        run.appendChild(item);
      });
      list.replaceWith(fragment);
    }

    return container;
  }

  // Fallback for non-DOM environments
  html = html.replace(
    /<li>(\s*(?:<p>)?\s*<input([^>]*type="checkbox"[^>]*)>\s*)([\s\S]*?)<\/li>/gis,
    (_match, _prefix, inputAttrs, innerContent) => {
      const isChecked = /\bchecked\b/i.test(inputAttrs);
      const clean = innerContent.trim();
      const formattedBody = clean.startsWith("<p>") ? clean : `<p>${clean}</p>`;
      return `<li data-type="taskItem" data-checked="${isChecked}"><label contenteditable="false"><input type="checkbox" ${isChecked ? 'checked="checked"' : ""} disabled="disabled"></label><div>${formattedBody}</div></li>`;
    }
  );

  html = html.replace(
    /<ul[^>]*>(\s*<li data-type="taskItem"[^>]*>[\s\S]*?<\/li>\s*)<\/ul>/gi,
    '<ul data-type="taskList">$1</ul>'
  );

  return html;
}

/**
 * Converts a ProseMirror Slice (selection) into Markdown text for clipboard copying.
 * Preserves headings, bold, italic, strikethrough, underline, links, code blocks,
 * bullet lists, ordered lists, and task lists without breaking format.
 */
export function sliceToMarkdown(slice: Slice, _editorInstance?: Editor | null): string {
  if (!slice?.content?.size) return "";
  // Open slices represent a text selection. Closed block selections and rich
  // content still use the Markdown exporter, including fenced code blocks.
  if (slice.openStart === 1 && slice.openEnd === 1 && slice.content.childCount === 1) {
    const block = slice.content.firstChild;
    if (block?.type.name === "codeBlock") return block.textContent;
    const inline = block?.firstChild;
    if (block?.type.name === "paragraph" && block.childCount === 1 &&
        inline?.isText && !inline.marks.length) return inline.textContent;
  }
  const toJSON = (node: any): any => {
    if (typeof node.toJSON === "function") return node.toJSON();
    const content = node.content?.childCount ? Array.from({ length: node.content.childCount }, (_, i) => toJSON(node.content.child(i))) : undefined;
    return { type: node.isText ? "text" : node.type?.name, attrs: node.attrs, text: node.text, marks: node.marks?.map((m: any) => ({ type: m.type?.name, attrs: m.attrs })), ...(content ? { content } : node.type?.name === "codeBlock" && node.textContent ? { content: [{ type: "text", text: node.textContent }] } : {}) };
  };
  const content = typeof slice.content.toJSON === "function" ? slice.content.toJSON() : Array.from({ length: slice.content.childCount }, (_, i) => toJSON(slice.content.child(i)));
  return noteContentToMarkdown(JSON.stringify({ type: "doc", content }), "").trim();
}
