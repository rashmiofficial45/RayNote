import { Editor } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import { blockSelectionPluginKey, copySelectedBlocks, deleteSelectedBlocks } from "../extensions/BlockSelection";
import { smartToggleBlockFormat, smartToggleMark } from "./formatMemory";
import { copyToClipboard, readFromClipboard } from "../lib/clipboard";
import { sliceToMarkdown } from "./markdownUtils";
import { safeOpenUrl } from "../lib/linkUtils";

export type ContextMenuType =
  | "text-selected"
  | "no-selection"
  | "link"
  | "code-block"
  | "checklist"
  | "block-selection";

export interface ContextMenuState {
  type: ContextMenuType;
  x: number;
  y: number;
  sourceDoc?: Editor["state"]["doc"];
  savedSelection: { from: number; to: number };
  linkHref?: string;
  hasLinkInSelection?: boolean;
  codeBlockText?: string;
  codeBlockRange?: { from: number; to: number };
  taskItemPos?: number;
  taskItemChecked?: boolean;
  selectedBlockPositions?: number[];
  canUndo: boolean;
  canRedo: boolean;
  isBold: boolean;
  isItalic: boolean;
  isBulletList: boolean;
  isOrderedList: boolean;
  isTaskList: boolean;
}

/**
 * Resolves the context menu state based on clicked screen coordinates and ProseMirror document state.
 * Respects authoritative ProseMirror selections, resolves coordinates to document positions,
 * and classifies context with strict precedence:
 * 1. Block selection
 * 2. Text selected (if clicked within the active selection)
 * 3. Link context (if clicked on a link mark)
 * 4. Code block context (if clicked inside a code block)
 * 5. Checklist context (if clicked inside a task item)
 * 6. Minimal default no-selection context
 */
export function resolveContextMenuState(
  editor: Editor,
  coords?: { x: number; y: number }
): ContextMenuState | null {
  if (!editor || editor.isDestroyed) return null;

  const view = editor.view;
  const state = view.state;
  const doc = state.doc;
  const currentSelection = state.selection;
  const location = { x: coords?.x ?? 0, y: coords?.y ?? 0, sourceDoc: doc };

  // 1. Block Selection check
  const blockState = blockSelectionPluginKey.getState(state);
  if (blockState && blockState.selectedPositions.length > 0) {
    return {
      type: "block-selection",
      ...location,
      savedSelection: { from: currentSelection.from, to: currentSelection.to },
      selectedBlockPositions: blockState.selectedPositions,
      canUndo: editor.can().undo(),
      canRedo: editor.can().redo(),
      isBold: false,
      isItalic: false,
      isBulletList: false,
      isOrderedList: false,
      isTaskList: false,
    };
  }

  // 2. Resolve clicked position from coordinates
  let targetPos: number | null = null;
  // Palette commands operate on the current selection, without a pointer hit test.
  const posAt = coords ? view.posAtCoords({ left: coords.x, top: coords.y }) : { pos: currentSelection.from };
  if (posAt) {
    targetPos = posAt.pos;
  } else {
    // Fallback: If clicked outside text boundaries (e.g. bottom or top margin)
    const tiptapDom = view.dom as HTMLElement | null;
    const rect = tiptapDom?.getBoundingClientRect();
    if (rect && coords) {
      if (coords.y < rect.top + 50) {
        targetPos = 0;
      } else if (coords.y > rect.bottom - 20) {
        targetPos = doc.content.size;
      }
    }
    if (targetPos === null) {
      targetPos = currentSelection.from;
    }
  }

  targetPos = Math.max(0, Math.min(targetPos, doc.content.size));

  // 3. Text Selection Handling
  const hasTextSelection = !currentSelection.empty;
  if (hasTextSelection) {
    if (targetPos >= currentSelection.from && targetPos <= currentSelection.to) {
      // Right click inside existing selection: preserve selection!
      const hasLinkInSelection = Boolean(
        state.schema.marks.link &&
        doc.rangeHasMark(currentSelection.from, currentSelection.to, state.schema.marks.link)
      );
      let linkHref: string | undefined = undefined;
      if (hasLinkInSelection) {
        doc.nodesBetween(currentSelection.from, currentSelection.to, (node) => {
          const mark = node.marks?.find((m) => m.type.name === "link");
          if (mark) {
            linkHref = mark.attrs.href;
            return false;
          }
        });
      }

      return {
        type: "text-selected",
        ...location,
        savedSelection: { from: currentSelection.from, to: currentSelection.to },
        hasLinkInSelection,
        linkHref,
        canUndo: editor.can().undo(),
        canRedo: editor.can().redo(),
        isBold: editor.isActive("bold"),
        isItalic: editor.isActive("italic"),
        isBulletList: editor.isActive("bulletList"),
        isOrderedList: editor.isActive("orderedList"),
        isTaskList: editor.isActive("taskList"),
      };
    } else {
      // Clicked outside existing selection: move cursor to clicked position
      const newSel = Selection.near(doc.resolve(targetPos));
      view.dispatch(state.tr.setSelection(newSel));
    }
  } else {
    // Nothing selected: move cursor to clicked position
    if (currentSelection.from !== targetPos) {
      const newSel = Selection.near(doc.resolve(targetPos));
      view.dispatch(state.tr.setSelection(newSel));
    }
  }

  // 4. Context check at active cursor position
  const activePos = view.state.selection.from;
  const $pos = doc.resolve(activePos);

  // Link context
  const linkMark = $pos.marks().find((m) => m.type.name === "link");
  if (linkMark) {
    return {
      type: "link",
      ...location,
      savedSelection: { from: activePos, to: activePos },
      linkHref: linkMark.attrs.href as string,
      canUndo: editor.can().undo(),
      canRedo: editor.can().redo(),
      isBold: editor.isActive("bold"),
      isItalic: editor.isActive("italic"),
      isBulletList: editor.isActive("bulletList"),
      isOrderedList: editor.isActive("orderedList"),
      isTaskList: editor.isActive("taskList"),
    };
  }

  // Code Block context
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name === "codeBlock") {
      const blockStart = $pos.start(d);
      const blockEnd = $pos.end(d);
      return {
        type: "code-block",
        ...location,
        savedSelection: { from: activePos, to: activePos },
        codeBlockText: node.textContent,
        codeBlockRange: { from: blockStart, to: blockEnd },
        canUndo: editor.can().undo(),
        canRedo: editor.can().redo(),
        isBold: false,
        isItalic: false,
        isBulletList: false,
        isOrderedList: false,
        isTaskList: false,
      };
    }
  }

  // Checklist (taskItem) context
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type.name === "taskItem") {
      const itemPos = $pos.before(d);
      return {
        type: "checklist",
        ...location,
        savedSelection: { from: activePos, to: activePos },
        taskItemPos: itemPos,
        taskItemChecked: Boolean(node.attrs.checked),
        canUndo: editor.can().undo(),
        canRedo: editor.can().redo(),
        isBold: editor.isActive("bold"),
        isItalic: editor.isActive("italic"),
        isBulletList: false,
        isOrderedList: false,
        isTaskList: true,
      };
    }
  }

  // Default No Selection
  return {
    type: "no-selection",
    ...location,
    savedSelection: { from: activePos, to: activePos },
    canUndo: editor.can().undo(),
    canRedo: editor.can().redo(),
    isBold: editor.isActive("bold"),
    isItalic: editor.isActive("italic"),
    isBulletList: editor.isActive("bulletList"),
    isOrderedList: editor.isActive("orderedList"),
    isTaskList: editor.isActive("taskList"),
  };
}

/**
 * Executes a context menu action safely using ProseMirror transactions.
 * Never manipulates the DOM directly and ensures selection restoration if focus changed.
 */
export async function executeContextMenuAction(
  editor: Editor,
  action: string,
  state: ContextMenuState
): Promise<void> {
  if (!editor || editor.isDestroyed) return;

  // The same editor is reused across notes. A saved range belongs to one document only.
  const { doc, selection } = editor.state;
  if (state.sourceDoc && state.sourceDoc !== doc) return;
  const blocks = blockSelectionPluginKey.getState(editor.state)?.selectedPositions ?? [];
  const savedBlocks = state.selectedBlockPositions ?? [];
  if (blocks.length !== savedBlocks.length || blocks.some((pos, i) => pos !== savedBlocks[i])) return;

  const { from, to } = state.savedSelection;
  if (!blocks.length && from !== to && (selection.from !== from || selection.to !== to)) {
    editor.commands.setTextSelection({ from, to });
  }

  // Clipboard permissions may outlive this selection, the note, or the editor.
  const source = editor.state.selection;
  const canEditSource = () =>
    !editor.isDestroyed && editor.isEditable && editor.state.doc === doc &&
    source.eq(editor.state.selection) &&
    !blockSelectionPluginKey.getState(editor.state)?.selectedPositions.length;

  switch (action) {
    // ── Clipboard operations ─────────────────────────────────
    case "copy":
    case "cut": {
      if (action === "cut" && !editor.isEditable) return;
      if (state.type === "block-selection") {
        await copySelectedBlocks(editor.view, action === "cut");
        break;
      }
      if (source.empty) return;
      const text = sliceToMarkdown(source.content(), editor);
      if (!text) return;
      const copied = await copyToClipboard(text);
      if (action === "cut" && copied && canEditSource()) {
        editor.chain().focus().deleteSelection().run();
      }
      break;
    }

    case "paste": {
      if (!canEditSource()) return;
      const text = await readFromClipboard();
      if (!canEditSource()) return;
      editor.view.focus();
      if (text) {
        // Use the editor's plain-text paste rules, including literal multiline code.
        editor.view.pasteText(text);
      } else if (typeof document !== "undefined") {
        try {
          document.execCommand("paste");
        } catch {
          // The WebView may also deny the legacy clipboard command.
        }
      }
      break;
    }

    // ── Selection & History ──────────────────────────────────
    case "selectAll": {
      if (editor.commands.selectAllBlocks()) editor.view.focus();
      break;
    }

    case "undo": {
      editor.chain().focus(undefined, { scrollIntoView: false }).undo().run();
      break;
    }

    case "redo": {
      editor.chain().focus(undefined, { scrollIntoView: false }).redo().run();
      break;
    }

    // ── Formatting ───────────────────────────────────────────
    case "bold": {
      smartToggleMark(editor, "bold");
      break;
    }

    case "italic": {
      smartToggleMark(editor, "italic");
      break;
    }

    case "bulletList": {
      smartToggleBlockFormat(editor, "bulletList");
      break;
    }

    case "orderedList": {
      smartToggleBlockFormat(editor, "orderedList");
      break;
    }

    case "taskList": {
      smartToggleBlockFormat(editor, "taskList");
      break;
    }

    case "link": {
      window.dispatchEvent(
        new CustomEvent("raynote:open-link-popover", {
          detail: { mode: "edit" },
        })
      );
      break;
    }

    case "openLink": {
      const href = state.linkHref || (editor.getAttributes("link").href as string);
      if (href) {
        safeOpenUrl(href);
      }
      break;
    }

    case "copyLink": {
      const href = state.linkHref || (editor.getAttributes("link").href as string);
      if (href) {
        await copyToClipboard(href);
      }
      break;
    }

    case "removeLink": {
      editor.chain().focus().unsetLink().run();
      break;
    }

    // ── Block Insertions ─────────────────────────────────────
    case "insertHeading1": {
      editor.chain().focus().setNode("heading", { level: 1 }).run();
      break;
    }

    case "insertHeading2": {
      editor.chain().focus().setNode("heading", { level: 2 }).run();
      break;
    }

    case "insertBulletList": {
      editor.chain().focus().toggleBulletList().run();
      break;
    }

    case "insertOrderedList": {
      editor.chain().focus().toggleOrderedList().run();
      break;
    }

    case "insertChecklist": {
      editor.chain().focus().toggleTaskList().run();
      break;
    }

    case "insertCodeBlock": {
      editor.chain().focus().toggleCodeBlock().run();
      break;
    }

    case "insertDivider": {
      editor.chain().focus().setHorizontalRule().run();
      break;
    }

    // ── Code Block Special ───────────────────────────────────
    case "copyCode": {
      if (state.codeBlockText) {
        await copyToClipboard(state.codeBlockText);
      }
      break;
    }

    case "selectCode": {
      if (state.codeBlockRange) {
        editor
          .chain()
          .focus()
          .setTextSelection({
            from: state.codeBlockRange.from,
            to: state.codeBlockRange.to,
          })
          .run();
      }
      break;
    }

    // ── Checklist Special ────────────────────────────────────
    case "toggleTaskItem": {
      if (state.taskItemPos !== undefined) {
        const { state: pState, dispatch } = editor.view;
        const node = pState.doc.nodeAt(state.taskItemPos);
        if (node) {
          dispatch(
            pState.tr.setNodeMarkup(state.taskItemPos, undefined, {
              ...node.attrs,
              checked: !node.attrs.checked,
            })
          );
        }
      }
      break;
    }

    case "insertTaskItem": {
      editor.chain().focus().splitListItem("taskItem").run();
      break;
    }

    // ── Block Selection Special ──────────────────────────────
    case "deleteBlocks": {
      deleteSelectedBlocks(editor.view);
      break;
    }

    case "clearBlockSelection": {
      editor.commands.clearBlockSelection?.();
      break;
    }

    default:
      console.warn("[context-menu] Unknown action:", action);
  }
}

