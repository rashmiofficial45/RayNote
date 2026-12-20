import { Extension } from "@tiptap/core";
import { Editor } from "@tiptap/react";
import { Mapping } from "@tiptap/pm/transform";
import { TextSelection } from "@tiptap/pm/state";
import { blockSelectionPluginKey, getAllBlocks } from "../extensions/BlockSelection";

export type FormatKind =
  | "heading1"
  | "heading2"
  | "heading3"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "blockquote"
  | "codeBlock"
  | "paragraph";

export type MarkKind = "bold" | "italic" | "underline" | "strike" | "highlight" | "code";

/**
 * Global attribute extension allowing nodes to store their previous formatting block type.
 * Wrapping a heading in a list preserves the heading directly in the document.
 */
export const FormatMemoryExtension = Extension.create({
  name: "formatMemory",

  addGlobalAttributes() {
    return [
      {
        types: [
          "heading",
          "paragraph",
          "blockquote",
          "codeBlock",
          "listItem",
          "taskItem",
        ],
        attributes: {
          prevBlockFormat: {
            default: null,
            keepOnSplit: false,
            rendered: false,
            parseHTML: (element) => element.getAttribute("data-prev-block-format"),
            renderHTML: (attributes) => {
              if (!attributes.prevBlockFormat) return {};
              return { "data-prev-block-format": attributes.prevBlockFormat };
            },
          },
        },
      },
    ];
  },
});

// In-memory fallback map tracking previous format per block position / key
const formatMemoryByEditor = new WeakMap<Editor, Map<string, FormatKind>>();
export function clearFormatMemory(editor: Editor): void { formatMemoryByEditor.delete(editor); }

export function getBlockMemoryKey(editor: Editor): string {
  const { state } = editor;
  const { $from } = state.selection;
  return `block_${$from.start()}_${$from.depth}`;
}

export function getCurrentFormatKind(editor: Editor): FormatKind {
  if (editor.isActive("heading", { level: 1 })) return "heading1";
  if (editor.isActive("heading", { level: 2 })) return "heading2";
  if (editor.isActive("heading", { level: 3 })) return "heading3";
  if (editor.isActive("orderedList")) return "orderedList";
  if (editor.isActive("bulletList")) return "bulletList";
  if (editor.isActive("taskList")) return "taskList";
  if (editor.isActive("blockquote")) return "blockquote";
  if (editor.isActive("codeBlock")) return "codeBlock";
  return "paragraph";
}

export function isFormatActive(editor: Editor, format: FormatKind): boolean {
  switch (format) {
    case "heading1":
      return editor.isActive("heading", { level: 1 });
    case "heading2":
      return editor.isActive("heading", { level: 2 });
    case "heading3":
      return editor.isActive("heading", { level: 3 });
    case "orderedList":
      return editor.isActive("orderedList");
    case "bulletList":
      return editor.isActive("bulletList");
    case "taskList":
      return editor.isActive("taskList");
    case "blockquote":
      return editor.isActive("blockquote");
    case "codeBlock":
      return editor.isActive("codeBlock");
    case "paragraph":
      return editor.isActive("paragraph");
    default:
      return false;
  }
}

/**
 * Restores a specific block format on the current selection.
 */
function restoreFormat(editor: Editor, format: FormatKind) {
  switch (format) {
    case "orderedList":
      return editor.chain().focus().setParagraph().toggleOrderedList().run();
    case "bulletList":
      return editor.chain().focus().setParagraph().toggleBulletList().run();
    case "taskList":
      return editor.chain().focus().setParagraph().toggleTaskList().run();
    case "blockquote":
      return editor.chain().focus().setParagraph().toggleBlockquote().run();
    case "codeBlock":
      return editor.chain().focus().setParagraph().toggleCodeBlock().run();
    case "heading1":
      return editor.chain().focus().setParagraph().toggleHeading({ level: 1 }).run();
    case "heading2":
      return editor.chain().focus().setParagraph().toggleHeading({ level: 2 }).run();
    case "heading3":
      return editor.chain().focus().setParagraph().toggleHeading({ level: 3 }).run();
    case "paragraph":
    default:
      return editor.chain().focus().setParagraph().run();
  }
}

/**
 * Toggles a block format with memory:
 * If the target format is currently active, toggling it off restores the node's prior format
 * (e.g. ordered list, bullet list, task list, quote) rather than resetting to a bare paragraph.
 */
export function smartToggleBlockFormat(editor: Editor, target: FormatKind): boolean {
  const { state } = editor;
  const selected = blockSelectionPluginKey.getState(state)?.selectedPositions || [];
  if (!selected.length) return toggleBlockFormatAtSelection(editor, target);

  const ranges = [...new Set(selected)].sort((a, b) => a - b)
    .map(pos => ({ pos, end: pos + (state.doc.nodeAt(pos)?.nodeSize || 0) }))
    .filter((range, index, all) => range.end > range.pos &&
      !all.some((parent, i) => i < index && parent.pos < range.pos && parent.end >= range.end));
  const mapping = new Mapping();
  const track = ({ transaction }: { transaction: import("@tiptap/pm/state").Transaction }) => {
    mapping.appendMapping(transaction.mapping);
  };
  const select = (range: typeof ranges[number]) => {
    const doc = editor.state.doc;
    const from = Math.max(1, Math.min(mapping.map(range.pos + 1, 1), doc.content.size));
    const to = Math.max(from, Math.min(mapping.map(range.end - 1, -1), doc.content.size));
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.between(doc.resolve(from), doc.resolve(to))));
  };
  const allActive = ranges.every(range => { select(range); return isFormatActive(editor, target); });
  let success = true;
  editor.on("transaction", track);
  try {
    for (const range of [...ranges].reverse()) {
      select(range);
      if (allActive || !isFormatActive(editor, target)) {
        success = toggleBlockFormatAtSelection(editor, target) && success;
      }
    }
    const blocks = getAllBlocks(editor.state.doc);
    const positions = [...new Set(ranges.map(range => {
      const point = mapping.map(range.pos + 1, 1);
      return blocks.find(block => point >= block.pos && point < block.pos + block.nodeSize)?.pos
        ?? mapping.map(range.pos, -1);
    }))];
    editor.commands.setBlockSelection?.(positions[0], positions[positions.length - 1] ?? positions[0], positions);
    return success;
  } finally {
    editor.off("transaction", track);
  }
}

function toggleBlockFormatAtSelection(editor: Editor, target: FormatKind): boolean {
  const currentlyActive = isFormatActive(editor, target);
  // Heading level and list type are independent. Replaying a remembered list
  // here would unwrap the item when removing just its heading (or vice versa).
  const inList = editor.isActive("listItem") || editor.isActive("taskItem");
  if (inList && target.startsWith("heading")) {
    const level = target === "heading1" ? 1 : target === "heading2" ? 2 : 3;
    return editor.chain().focus().toggleHeading({ level }).run();
  }
  if (editor.isActive("heading") &&
      (target === "bulletList" || target === "orderedList" || target === "taskList")) {
    const chain = editor.chain().focus();
    // Task and regular lists use different item nodes. Lift before switching
    // so TipTap doesn't clear incompatible nodes (including the heading).
    if (target === "taskList" && editor.isActive("listItem")) chain.liftListItem("listItem");
    if (target !== "taskList" && editor.isActive("taskItem")) chain.liftListItem("taskItem");
    if (target === "bulletList") return chain.toggleBulletList().run();
    if (target === "orderedList") return chain.toggleOrderedList().run();
    return chain.toggleTaskList().run();
  }
  const memKey = getBlockMemoryKey(editor);
  let fallbackFormatMemory = formatMemoryByEditor.get(editor);
  if (!fallbackFormatMemory) {
    fallbackFormatMemory = new Map();
    formatMemoryByEditor.set(editor, fallbackFormatMemory);
  }

  if (currentlyActive) {
    // Toggling OFF: Check if we have previous format memory
    let prev: FormatKind | null = null;

    // Check node attributes first
    if (target.startsWith("heading")) {
      prev = (editor.getAttributes("heading").prevBlockFormat as FormatKind) || null;
    } else if (target === "blockquote") {
      prev = (editor.getAttributes("blockquote").prevBlockFormat as FormatKind) || null;
    } else if (target === "codeBlock") {
      prev = (editor.getAttributes("codeBlock").prevBlockFormat as FormatKind) || null;
    } else if (target === "bulletList") {
      prev = (editor.getAttributes("listItem").prevBlockFormat as FormatKind) || null;
    } else if (target === "taskList") {
      prev = (editor.getAttributes("taskItem").prevBlockFormat as FormatKind) || null;
    } else if (target === "orderedList") {
      prev = (editor.getAttributes("listItem").prevBlockFormat as FormatKind) || null;
    }

    if (!prev) {
      prev = fallbackFormatMemory.get(memKey) || null;
    }

    fallbackFormatMemory.delete(memKey);

    // Changing the textblock type alone does not unwrap its list container.
    const unwrap = target === "bulletList" ? () => editor.chain().focus().toggleBulletList().run()
      : target === "orderedList" ? () => editor.chain().focus().toggleOrderedList().run()
      : target === "taskList" ? () => editor.chain().focus().toggleTaskList().run()
      : target === "blockquote" ? () => editor.chain().focus().toggleBlockquote().run()
      : null;
    if (unwrap) {
      const success = unwrap();
      return prev && prev !== target && prev !== "paragraph" ? restoreFormat(editor, prev) : success;
    }

    if (prev && prev !== target && prev !== "paragraph") {
      return restoreFormat(editor, prev);
    }

    // Default off behavior (convert to paragraph)
    return editor.chain().focus().setParagraph().run();
  }

  // Toggling ON: Remember existing block formatting before changing
  const currentFormat = getCurrentFormatKind(editor);
  if (currentFormat !== "paragraph" && currentFormat !== target) {
    fallbackFormatMemory.set(memKey, currentFormat);
  }

  // Apply new format and store attribute
  let success = false;
  switch (target) {
    case "heading1":
      success = editor.chain().focus().toggleHeading({ level: 1 }).run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("heading", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "heading2":
      success = editor.chain().focus().toggleHeading({ level: 2 }).run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("heading", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "heading3":
      success = editor.chain().focus().toggleHeading({ level: 3 }).run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("heading", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "orderedList":
      success = editor.chain().focus().toggleOrderedList().run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("listItem", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "bulletList":
      success = editor.chain().focus().toggleBulletList().run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("listItem", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "taskList":
      success = editor.chain().focus().toggleTaskList().run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("taskItem", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "blockquote":
      if (editor.isActive("listItem") || editor.isActive("taskItem")) {
        success = editor.chain().focus().setParagraph().toggleBlockquote().run();
      } else {
        success = editor.chain().focus().toggleBlockquote().run();
      }
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("blockquote", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "codeBlock":
      success = editor.chain().focus().toggleCodeBlock().run();
      if (currentFormat !== "paragraph") {
        editor.chain().updateAttributes("codeBlock", { prevBlockFormat: currentFormat }).run();
      }
      break;
    case "paragraph":
      success = editor.chain().focus().setParagraph().run();
      break;
  }

  return success;
}

/**
 * Toggles an inline mark (bold, italic, underline, strike, highlight) cleanly.
 * If block selection is active, applies or removes the mark across all text nodes
 * in the selected blocks without altering block or list container hierarchy.
 */
export function smartToggleMark(
  editor: Editor,
  markType: MarkKind,
  highlight?: { color: string | null; style: string } | null,
): boolean {
  const { state, view } = editor;
  const blockState = blockSelectionPluginKey.getState(state);

  if (!blockState || blockState.selectedPositions.length === 0) {
    // Standard inline mark toggle
    switch (markType) {
      case "bold":
        return editor.chain().focus().toggleBold().run();
      case "italic":
        return editor.chain().focus().toggleItalic().run();
      case "underline":
        return (editor.chain().focus() as any).toggleUnderline().run();
      case "strike":
        return editor.chain().focus().toggleStrike().run();
      case "highlight":
        if (highlight === null) return editor.commands.unsetMark("highlight", { extendEmptyMarkRange: true });
        if (highlight) return editor.commands.setMark("highlight", highlight);
        return editor.chain().focus().toggleHighlight().run();
      case "code":
        return editor.chain().focus(undefined, { scrollIntoView: false }).toggleCode().run();
    }
  }

  // ── Block selection mode ──
  const pmMarkType = state.schema.marks[markType];
  if (!pmMarkType) return false;

  let hasMarkAll = true;
  let hasAnyText = false;
  const textRanges: { from: number; to: number }[] = [];

  for (const blockPos of blockState.selectedPositions) {
    const node = state.doc.nodeAt(blockPos);
    if (!node) continue;
    node.nodesBetween(0, node.content.size, (child, posInNode) => {
      if (child.isText && child.text) {
        hasAnyText = true;
        const from = blockPos + 1 + posInNode;
        const to = from + child.nodeSize;
        textRanges.push({ from, to });
        const has = child.marks.some((m) => m.type.name === markType);
        if (!has) {
          hasMarkAll = false;
        }
      }
    });
  }

  if (!hasAnyText) return false;

  const remove = highlight === null || (highlight === undefined && hasMarkAll);
  const mark = remove ? null : pmMarkType.create(highlight ?? undefined);
  const tr = state.tr;
  for (const { from, to } of textRanges) {
    if (mark) tr.addMark(from, to, mark);
    else tr.removeMark(from, to, pmMarkType);
  }

  view.dispatch(tr);
  return true;
}
