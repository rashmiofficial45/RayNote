import { type Editor, Extension } from "@tiptap/react";
import { NodeSelection, Selection, TextSelection, Plugin, PluginKey } from "@tiptap/pm/state";
import { joinBackward } from "@tiptap/pm/commands";
import { CellSelection } from "@tiptap/pm/tables";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import "@tiptap/extension-underline";
import {
  blockSelectionPluginKey,
  deleteSelectedBlocks,
  getAllBlocks,
  findBlockAtPos,
} from "../extensions/BlockSelection";
import { smartToggleBlockFormat, smartToggleMark } from "./formatMemory";
import { codeBlockNavigation } from "./codeBlockNavigation";
import { toggleTaskAt } from "./taskCompletion";
import { isDisplayBlock } from "./horizontalRuleExtension";
import { isHyperActive, matchesEvent } from "../lib/settingsSync";
import { getStoredCommandsConfig, DEFAULT_COMMANDS } from "../lib/commandsConfig";

function editLink(editor: Editor) {
  if (editor.isEditable) {
    window.dispatchEvent(new CustomEvent("raynote:open-link-popover", { detail: { mode: "edit" } }));
  }
  return true;
}

function toggleTaskOrExitCode(editor: Editor) {
  if (editor.isActive("codeBlock")) {
    return editor.commands.exitCode();
  }
  if (editor.isActive("taskItem")) {
    const { state } = editor.view;
    const { $from } = state.selection;
    for (let d = $from.depth; d > 0; d--) {
      const node = $from.node(d);
      if (node.type.name === "taskItem") {
        return toggleTaskAt(editor.view, $from.before(d));
      }
    }
  }
  return false;
}

/** Indents or outdents every code line the selection touches, from the start of
 * the line, and keeps the same text selected. */
function shiftCodeLines(editor: Editor, outdent: boolean) {
  return editor.commands.command(({ tr }) => {
    const { $from, $to, from, to, anchor, head } = tr.selection;
    if (!$from.sameParent($to)) return true;
    const text = $from.parent.textContent;
    const base = $from.start();
    const starts = [from > base ? text.lastIndexOf("\n", from - base - 1) + 1 : 0];
    for (let next = text.indexOf("\n", starts[0]); next >= 0 && next + 1 < to - base; next = text.indexOf("\n", next + 1)) {
      starts.push(next + 1);
    }
    for (const start of starts.reverse()) {
      const line = /^(?:\t| {0,2})/.exec(text.slice(start, start + 2))![0];
      if (outdent) { if (line) tr.delete(base + start, base + start + line.length); }
      else if (text[start] !== undefined && text[start] !== "\n") tr.insertText("  ", base + start);
    }
    const move = (pos: number) => tr.mapping.map(pos, from !== to && pos === from ? -1 : 1);
    tr.setSelection(TextSelection.create(tr.doc, move(anchor), move(head)));
    return true;
  });
}

const DYNAMIC_EDITOR_ACTIONS: Record<string, (editor: Editor) => boolean> = {
  link: editLink,
  paragraph: (editor) => editor.commands.setParagraph(),
  toggle_task: toggleTaskOrExitCode,
  bold: (editor) => smartToggleMark(editor, "bold"),
  italic: (editor) => smartToggleMark(editor, "italic"),
  underline: (editor) => smartToggleMark(editor, "underline"),
  strike: (editor) => smartToggleMark(editor, "strike"),
  code: (editor) => smartToggleMark(editor, "code"),
  highlight: (editor) => smartToggleMark(editor, "highlight"),
  blockquote: (editor) => smartToggleBlockFormat(editor, "blockquote"),
  heading1: (editor) => smartToggleBlockFormat(editor, "heading1"),
  heading2: (editor) => smartToggleBlockFormat(editor, "heading2"),
  heading3: (editor) => smartToggleBlockFormat(editor, "heading3"),
  bullet_list: (editor) => smartToggleBlockFormat(editor, "bulletList"),
  ordered_list: (editor) => smartToggleBlockFormat(editor, "orderedList"),
  checklist: (editor) => smartToggleBlockFormat(editor, "taskList"),
  code_block: (editor) => smartToggleBlockFormat(editor, "codeBlock"),
  divider: (editor) => editor.commands.setHorizontalRule(),
  undo: (editor) => editor.commands.undo(),
  redo: (editor) => editor.commands.redo(),
  select_all: (editor) => editor.commands.selectAll(),
};

export function runEditorCommand(editor: Editor, id: string) {
  if (!editor.isEditable || editor.isDestroyed || !Object.prototype.hasOwnProperty.call(DYNAMIC_EDITOR_ACTIONS, id)) return false;
  editor.commands.focus(undefined, { scrollIntoView: false });
  return DYNAMIC_EDITOR_ACTIONS[id](editor);
}

// Alternatives are available only while the command retains its original binding.
// These include TipTap's own defaults, which otherwise run after this plugin.
const ALTERNATE_KEYS: Record<string, string[]> = {
  link: ["⇧⌘K"],
  paragraph: ["⇧⌘0"],
  heading1: ["⇧⌘1"],
  heading2: ["⇧⌘2"],
  heading3: ["⇧⌘3"],
  bullet_list: ["⌥⌘8"],
  ordered_list: ["⌥⌘7"],
  checklist: ["⌥⌘9", "⇧⌘T"],
  strike: ["⇧⌘S"],
  blockquote: ["⇧⌘.", "⌥⌘."],
  code_block: ["⇧⌘C"],
  divider: ["⌥⌘-", "⇧⌘-", "⌘_"],
  redo: ["⌘Y"],
  toggle_task: ["⌥↵"],
};

const editorDefaults = DEFAULT_COMMANDS.filter(command => DYNAMIC_EDITOR_ACTIONS[command.id]);

// TipTap registers addKeyboardShortcuts before the same extension's plugins.
// Resolve user bindings before both the structural keymap and BlockSelection.
const ConfiguredShortcuts = Extension.create({
  name: "configuredShortcuts",
  priority: 1101,
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [new Plugin({
      key: new PluginKey("dynamicShortcutsPlugin"),
      props: {
        handleKeyDown(_view, event) {
          if (event.isComposing || event.keyCode === 229 || (!event.metaKey && !event.ctrlKey && !event.altKey && !isHyperActive(event))) {
            return false;
          }
          const config = getStoredCommandsConfig();

          // A reassigned chord wins over the original command, even if the latter is disabled.
          for (const { id, hotkey, enabled } of config) {
            const action = DYNAMIC_EDITOR_ACTIONS[id];
            if (!action || !enabled || hotkey === "---" || !matchesEvent(event, hotkey)) continue;
            // Preserve progressive selection (current block, then document) on the stock binding.
            if (id === "select_all" && hotkey === "⌘A") return false;
            const handled = action(editor);
            // Leave the stock ⌘Return hard break intact in paragraphs. A custom
            // binding must never trigger an unrelated built-in command instead.
            return handled || id !== "toggle_task" || hotkey !== "⌘↵";
          }

          for (const { id, hotkey } of editorDefaults) {
            // An unmatched original binding must not fall through to StarterKit.
            if (hotkey !== "---" && matchesEvent(event, hotkey)) return true;
            if (!ALTERNATE_KEYS[id]?.some(key => matchesEvent(event, key))) continue;
            const command = config.find(row => row.id === id);
            if (!command?.enabled || command.hotkey !== hotkey) return true;
            if (id === "toggle_task" && !editor.isActive("taskItem")) return false;
            return DYNAMIC_EDITOR_ACTIONS[id](editor);
          }
          return false;
        },
      },
    })];
  },
});

export const ShortcutsExtension = Extension.create({
  name: "shortcutsExtension",
  priority: 1000,

  addExtensions() {
    return [ConfiguredShortcuts];
  },

  addProseMirrorPlugins() {
    return [codeBlockNavigation()];
  },

  addKeyboardShortcuts() {
    return {
      ArrowRight: () => {
        const { selection } = this.editor.state;
        if (!(selection instanceof TextSelection) || !selection.empty ||
            selection.head !== selection.$head.end() || selection.$head.after(1) !== this.editor.state.doc.content.size ||
            !this.editor.isActive("code")) return false;
        return this.editor.commands.unsetCode();
      },

      "Shift-Enter": () => {
        if (this.editor.isActive("codeBlock")) {
          return this.editor.commands.exitCode();
        }
        return false;
      },
      // An item that can't move any further keeps the caret. Otherwise Tab
      // would move focus out of the note.
      Tab: () => {
        for (const item of ["taskItem", "listItem"]) {
          if (this.editor.isActive(item)) return this.editor.commands.sinkListItem(item) || true;
        }
        if (!this.editor.isActive("codeBlock")) return false;
        return this.editor.state.selection.empty
          ? this.editor.commands.insertContent("  ") : shiftCodeLines(this.editor, false);
      },
      "Shift-Tab": () => {
        for (const item of ["taskItem", "listItem"]) {
          if (this.editor.isActive(item)) return this.editor.commands.liftListItem(item) || true;
        }
        return this.editor.isActive("codeBlock") && shiftCodeLines(this.editor, true);
      },

      // Backspace: clear formatting at start of block or delete selected block(s) on ONE backspace
      Backspace: () => {
        const { state, dispatch } = this.editor.view;

        // ── 0. If in block selection mode, delete the selected block(s) completely on ONE backspace! ──
        const blockState = blockSelectionPluginKey.getState(state);
        if (blockState && blockState.selectedPositions.length > 0) {
          return deleteSelectedBlocks(this.editor.view);
        }

        const { selection } = state;
        if (!selection.empty) return false;

        const { $from } = selection;

        // Only handle when cursor is at the very beginning of the block content
        if ($from.parentOffset !== 0) return false;

        if ($from.parent.textContent.length === 0) {
          for (let d = $from.depth; d > 0; d--) {
            const node = $from.node(d);
            if ((node.type.name === "taskItem" || node.type.name === "listItem") && node.childCount > 1) {
              return true;
            }
          }
        }

        // 1. TaskItem: lift out or convert single item to paragraph
        if (this.editor.isActive("taskItem")) {
          if ($from.parent.textContent.length === 0) {
            for (let d = $from.depth; d > 0; d--) {
              const node = $from.node(d);
              if (node.type.name === "taskList" && node.childCount === 1) {
                const listPos = $from.before(d);
                const tr = state.tr.replaceWith(
                  listPos,
                  listPos + node.nodeSize,
                  state.schema.nodes.paragraph.create()
                );
                tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
                dispatch(tr);
                return true;
              }
            }
          }
          if (this.editor.commands.liftListItem("taskItem")) return true;
          return this.editor.commands.toggleTaskList() || this.editor.commands.setParagraph();
        }

        // 2. ListItem: lift out or convert single item to paragraph
        if (this.editor.isActive("listItem")) {
          if ($from.parent.textContent.length === 0) {
            for (let d = $from.depth; d > 0; d--) {
              const node = $from.node(d);
              if (
                (node.type.name === "bulletList" || node.type.name === "orderedList") &&
                node.childCount === 1
              ) {
                const listPos = $from.before(d);
                const tr = state.tr.replaceWith(
                  listPos,
                  listPos + node.nodeSize,
                  state.schema.nodes.paragraph.create()
                );
                tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
                dispatch(tr);
                return true;
              }
            }
          }
          if (this.editor.commands.liftListItem("listItem")) return true;
          return (
            this.editor.commands.toggleBulletList() ||
            this.editor.commands.toggleOrderedList() ||
            this.editor.commands.setParagraph()
          );
        }

        // 3. Heading: convert to normal paragraph
        if (this.editor.isActive("heading")) {
          return this.editor.commands.setParagraph();
        }

        // 4. Blockquote: toggle off to normal paragraph
        if (this.editor.isActive("blockquote")) {
          return this.editor.commands.toggleBlockquote();
        }

        // 5. CodeBlock: if empty, convert to normal paragraph
        if (this.editor.isActive("codeBlock")) {
          if ($from.parent.textContent.length === 0) {
            return this.editor.commands.setParagraph();
          }
        }

        // 6. Paragraph at offset 0: merge into previous line or delete empty line
        if ($from.parent.type.name === "paragraph") {
          if (handleBackspaceAtStart(this.editor)) {
            return true;
          }
        }

        return false;
      },

      "Mod-Backspace": () => {
        return handleDeleteLineOrBlock(this.editor);
      },

      "Ctrl-Backspace": () => {
        return handleDeleteLineOrBlock(this.editor);
      },

      "Shift-Backspace": () => {
        const { state } = this.editor.view;
        const blockState = blockSelectionPluginKey.getState(state);
        if (blockState && blockState.selectedPositions.length > 0) {
          return deleteSelectedBlocks(this.editor.view);
        }
        return false;
      },

      Delete: () => {
        const { state } = this.editor.view;
        const blockState = blockSelectionPluginKey.getState(state);
        if (blockState && blockState.selectedPositions.length > 0) {
          return deleteSelectedBlocks(this.editor.view);
        }
        return false;
      },

      "Mod-Delete": () => {
        return handleDeleteLineOrBlock(this.editor);
      },

      "Ctrl-Delete": () => {
        return handleDeleteLineOrBlock(this.editor);
      },

      "Shift-Delete": () => {
        const { state } = this.editor.view;
        const blockState = blockSelectionPluginKey.getState(state);
        if (blockState && blockState.selectedPositions.length > 0) {
          return deleteSelectedBlocks(this.editor.view);
        }
        return false;
      },

      // Enter on an empty formatted block exits the list/quote formatting
      Enter: () => {
        const { state, dispatch } = this.editor.view;
        const { selection } = state;
        const { $from } = selection;
        if (!selection.empty) {
          // TipTap splits at a position from before it deletes the selection, which
          // fails across blocks. Remove the text first, then split.
          if (!(selection instanceof TextSelection) || $from.sameParent(selection.$to) ||
              blockSelectionPluginKey.getState(state)?.selectedPositions.length) return false;
          this.editor.commands.deleteSelection();
          for (const name of ["taskItem", "listItem"]) {
            if (this.editor.isActive(name) && this.editor.commands.splitListItem(name)) return true;
          }
          return this.editor.commands.newlineInCode() || this.editor.commands.splitBlock();
        }

        const parent = $from.parent;

        // Continue the heading on the next item. Empty items still exit below.
        const item = $from.node(-1);
        if (parent.type.name === "heading" && parent.content.size > 0 &&
            (item.type.name === "taskItem" || item.type.name === "listItem")) {
          // Only a split at the end starts a plain paragraph. Chaining setHeading
          // after any other split resolves positions in the old document.
          if ($from.parentOffset < parent.content.size) return this.editor.commands.splitListItem(item.type.name);
          return this.editor.chain().splitListItem(item.type.name)
            .setHeading({ level: parent.attrs.level }).run();
        }

        if (parent.textContent.length === 0) {
          // A list item can contain additional paragraphs or nested lists.
          // Never convert the whole list when the current empty paragraph is
          // only one part of that item.
          for (let d = $from.depth; d > 0; d--) {
            const node = $from.node(d);
            if ((node.type.name === "taskItem" || node.type.name === "listItem") && node.childCount > 1) {
              this.editor.commands.splitListItem(node.type.name);
              return true;
            }
          }
          if (this.editor.isActive("taskItem")) {
            for (let d = $from.depth; d > 0; d--) {
              const node = $from.node(d);
              if (node.type.name === "taskList" && node.childCount === 1) {
                const listPos = $from.before(d);
                const tr = state.tr.replaceWith(
                  listPos,
                  listPos + node.nodeSize,
                  state.schema.nodes.paragraph.create()
                );
                tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
                dispatch(tr);
                return true;
              }
            }
            if (this.editor.commands.liftListItem("taskItem")) return true;
            return this.editor.commands.toggleTaskList() || this.editor.commands.setParagraph();
          }
          if (this.editor.isActive("listItem")) {
            for (let d = $from.depth; d > 0; d--) {
              const node = $from.node(d);
              if (
                (node.type.name === "bulletList" || node.type.name === "orderedList") &&
                node.childCount === 1
              ) {
                const listPos = $from.before(d);
                const tr = state.tr.replaceWith(
                  listPos,
                  listPos + node.nodeSize,
                  state.schema.nodes.paragraph.create()
                );
                tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
                dispatch(tr);
                return true;
              }
            }
            if (this.editor.commands.liftListItem("listItem")) return true;
            return (
              this.editor.commands.toggleBulletList() ||
              this.editor.commands.toggleOrderedList() ||
              this.editor.commands.setParagraph()
            );
          }
          if (this.editor.isActive("blockquote")) {
            return this.editor.commands.toggleBlockquote();
          }
        }

        return false;
      },
    };
  },
});

// At a block boundary, select an image or diagram before allowing deletion.
// Merging into a Mermaid block would put visible prose into its hidden source.
function selectDisplayBlockBefore(view: EditorView, boundary: number): boolean {
  const { state, dispatch } = view;
  const previous = state.doc.resolve(boundary).nodeBefore;
  if (!previous || !isDisplayBlock(previous)) return false;
  const selection = NodeSelection.create(state.doc, boundary - previous.nodeSize);
  dispatch(state.tr.setSelection(selection).scrollIntoView());
  return true;
}

/** Handles Backspace at the very beginning of a paragraph. */
export function handleBackspaceAtStart(editor: { view: EditorView }): boolean {
  const { state, dispatch } = editor.view;
  const { selection } = state;
  if (!selection.empty) return false;

  const { $from } = selection;
  if ($from.parentOffset !== 0) return false;
  if ($from.parent.type.name !== "paragraph") return false;

  const beforePos = $from.before();
  if (beforePos <= 0) return false;

  if (!state.doc.resolve(beforePos).nodeBefore) return false;
  if (selectDisplayBlockBefore(editor.view, beforePos)) return true;

  // Preceding node is a container or textblock.
  try {
    const prevSel = Selection.near(state.doc.resolve(beforePos - 1), -1);
    if (!prevSel) return false;

    const prevEndPos = prevSel.from;

    // Subcase 2A: Current paragraph is completely empty
    if ($from.parent.content.size === 0) {
      let tr = state.tr.delete($from.before(), $from.after());
      try {
        const mappedTarget = Math.min(prevEndPos, tr.doc.content.size);
        tr = tr.setSelection(Selection.near(tr.doc.resolve(mappedTarget), -1));
      } catch {
        tr = tr.setSelection(
          TextSelection.create(
            tr.doc,
            Math.max(1, Math.min(prevEndPos, tr.doc.content.size))
          )
        );
      }
      dispatch(tr);
      return true;
    }

    // Subcase 2B: Current paragraph has content (merge content into preceding block)
    const slice = $from.parent.content;
    const currentStart = $from.before();
    const currentEnd = $from.after();

    if (prevSel.$from.parent.type.name === "codeBlock") {
      const textContent = $from.parent.textContent;
      let tr = state.tr.insertText(textContent, prevEndPos);
      const shiftedStart = currentStart + textContent.length;
      const shiftedEnd = currentEnd + textContent.length;
      tr = tr.delete(shiftedStart, shiftedEnd);
      tr = tr.setSelection(TextSelection.create(tr.doc, prevEndPos));
      dispatch(tr);
      return true;
    }

    let tr = state.tr;
    try {
      tr = tr.insert(prevEndPos, slice);
      const shiftedStart = currentStart + slice.size;
      const shiftedEnd = currentEnd + slice.size;
      tr = tr.delete(shiftedStart, shiftedEnd);
      tr = tr.setSelection(TextSelection.create(tr.doc, prevEndPos));
    } catch {
      const textContent = $from.parent.textContent;
      tr = state.tr.insertText(textContent, prevEndPos);
      const shiftedStart = currentStart + textContent.length;
      const shiftedEnd = currentEnd + textContent.length;
      tr = tr.delete(shiftedStart, shiftedEnd);
      tr = tr.setSelection(TextSelection.create(tr.doc, prevEndPos));
    }
    dispatch(tr);
    return true;
  } catch (err) {
    console.error("Backspace merge backward error:", err);
    return false;
  }
}

/**
 * Deletes the current line/block including all formatting and content.
 * Used for Command + Backspace (and Command + Delete) on Mac.
 */
export function handleDeleteLineOrBlock(editor: { view: EditorView }): boolean {
  const view = editor.view;
  const { state, dispatch } = view;
  const { selection } = state;
  const pmView = typeof view?.endOfTextblock === "function" ? view : undefined;

  // 1. If in block selection mode, delete all selected blocks
  const blockState = blockSelectionPluginKey.getState(state);
  if (blockState && blockState.selectedPositions.length > 0) {
    return deleteSelectedBlocks(view);
  }

  const { $from } = selection;

  // Resolving a nested selection as a top-level line could delete the entire
  // table, quote or list item, including siblings outside the selection.
  const spansNestedBlocks = ($from.depth > 1 || selection.$to.depth > 1) &&
    !$from.sameParent(selection.$to);
  if (selection instanceof CellSelection || selection instanceof NodeSelection || spansNestedBlocks) {
    dispatch(state.tr.deleteSelection().scrollIntoView());
    view.focus();
    return true;
  }

  if (selection.empty && $from.parentOffset === 0 && $from.parent.isTextblock &&
      selectDisplayBlockBefore(view, $from.before())) return true;

  // A line-clear shortcut must not erase sibling paragraphs, nested lists or
  // attachments along with their enclosing cell, quote or list item.
  if ($from.depth > 1 && $from.parent.isTextblock && $from.parent.type.name !== "codeBlock" &&
      $from.node(-1).childCount > 1) {
    const pos = $from.before();
    const tr = state.tr.replaceWith(pos, $from.after(), state.schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, pos + 1));
    dispatch(tr);
    view.focus();
    return true;
  }

  // 2. Table cell: clear table cell contents to an empty paragraph
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (d === $from.depth - 1 && $from.parent.type.name !== "codeBlock" &&
        (node.type.name === "tableCell" || node.type.name === "tableHeader")) {
      const cellPos = $from.before(d);
      let tr = state.tr.replaceWith(
        cellPos + 1,
        cellPos + node.nodeSize - 1,
        state.schema.nodes.paragraph.create()
      );
      tr = tr.setSelection(TextSelection.create(tr.doc, cellPos + 2));
      dispatch(tr);
      view.focus();
      return true;
    }
  }

  // 3. CodeBlock:
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === "codeBlock") {
      const codeText = node.textContent;
      const codeBlockPos = $from.before(d);

      // Single-line or empty codeBlock
      if (!codeText.includes("\n")) {
        if (selection.empty && $from.parentOffset === 0 && codeBlockPos > 0) {
          let tr = state.tr.delete(codeBlockPos, codeBlockPos + node.nodeSize);
          const prevPos = Math.max(1, codeBlockPos - 1);
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        }

        const emptyBlock =
          codeBlockPos === 0 && state.schema.nodes.heading
            ? state.schema.nodes.heading.create({ level: 1 })
            : state.schema.nodes.paragraph.create();
        let tr = state.tr.replaceWith(codeBlockPos, codeBlockPos + node.nodeSize, emptyBlock);
        tr = tr.setSelection(TextSelection.create(tr.doc, codeBlockPos + 1));
        dispatch(tr);
        view.focus();
        return true;
      }

      // Multi-line codeBlock
      const offset = $from.parentOffset;
      const lineStart = codeText.lastIndexOf("\n", offset - 1) + 1;
      const nextNewline = codeText.indexOf("\n", offset);
      const isLastLine = nextNewline === -1;
      const lineEnd = isLastLine ? codeText.length : nextNewline;

      const nodeStart = codeBlockPos + 1;

      // If cursor is at the first position of this line in the code block:
      if (selection.empty && offset === lineStart) {
        if (lineStart > 0) {
          // Delete preceding newline to take to the previous line in the code block
          let tr = state.tr.delete(nodeStart + lineStart - 1, nodeStart + lineStart);
          tr = tr.setSelection(TextSelection.create(tr.doc, nodeStart + lineStart - 1));
          dispatch(tr);
          view.focus();
          return true;
        } else if (codeBlockPos > 0) {
          // Very first character of code block: take to previous line before code block
          const prevPos = Math.max(1, codeBlockPos - 1);
          let tr = state.tr;
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        }
      }

      // Cursor not at the first position: clear the current line of code, keeping cursor on this row
      const deleteFrom = nodeStart + lineStart;
      const deleteTo = nodeStart + lineEnd;

      let tr = state.tr;
      if (deleteTo > deleteFrom) {
        tr = tr.delete(deleteFrom, deleteTo);
      }
      tr = tr.setSelection(TextSelection.create(tr.doc, deleteFrom));
      dispatch(tr);
      view.focus();
      return true;
    }
  }

  // 4. Title bar line (first block in document at pos 0):
  // Clear the title text and ensure it stays as Heading 1 by default
  const firstNode = state.doc.child(0);
  if ($from.depth === 1 && $from.pos < firstNode.nodeSize) {
    const headingNode = state.schema.nodes.heading
      ? state.schema.nodes.heading.create({ level: 1 })
      : state.schema.nodes.paragraph.create();
    let tr = state.tr.replaceWith(0, firstNode.nodeSize, headingNode);
    tr = tr.setSelection(TextSelection.create(tr.doc, 1));
    dispatch(tr);
    view.focus();
    return true;
  }

  // 5. Lists (taskList, bulletList, orderedList):
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === "taskItem" || node.type.name === "listItem") {
      const listDepth = d - 1;
      const listNode = $from.node(listDepth);
      const listPos = $from.before(listDepth);
      const itemPos = $from.before(d);

      // If list item is empty: take to previous line just like normal backspace!
      if (node.textContent.length === 0) {
        if (listNode.childCount === 1) {
          // Only item in list: delete entire list container, take to previous line
          let tr = state.tr.delete(listPos, listPos + listNode.nodeSize);
          const prevPos = Math.max(1, listPos - 1);
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        } else {
          // Delete this item, take to previous list item
          let tr = state.tr.delete(itemPos, itemPos + node.nodeSize);
          const prevPos = Math.max(1, itemPos - 1);
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        }
      }

      // If item has text:
      // Delete the item formatting and content, converting to an empty paragraph on that same line row!
      const emptyPara = state.schema.nodes.paragraph.create();

      if (listNode.childCount === 1) {
        let tr = state.tr.replaceWith(listPos, listPos + listNode.nodeSize, emptyPara);
        tr = tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
        dispatch(tr);
        view.focus();
        return true;
      }

      const itemIndex = $from.index(listDepth);
      let tr = state.tr;

      if (itemIndex === 0) {
        const remainingItems: ProseMirrorNode[] = [];
        for (let i = 1; i < listNode.childCount; i++) {
          remainingItems.push(listNode.child(i));
        }
        const remainingList = listNode.type.create(listNode.attrs, remainingItems);
        tr = tr.replaceWith(listPos, listPos + listNode.nodeSize, [emptyPara, remainingList]);
        tr = tr.setSelection(TextSelection.create(tr.doc, listPos + 1));
      } else if (itemIndex === listNode.childCount - 1) {
        const remainingItems: ProseMirrorNode[] = [];
        for (let i = 0; i < listNode.childCount - 1; i++) {
          remainingItems.push(listNode.child(i));
        }
        const remainingList = listNode.type.create(listNode.attrs, remainingItems);
        tr = tr.replaceWith(listPos, listPos + listNode.nodeSize, [remainingList, emptyPara]);
        const targetPos = listPos + remainingList.nodeSize + 1;
        tr = tr.setSelection(TextSelection.create(tr.doc, targetPos));
      } else {
        const beforeItems: ProseMirrorNode[] = [];
        for (let i = 0; i < itemIndex; i++) {
          beforeItems.push(listNode.child(i));
        }
        const afterItems: ProseMirrorNode[] = [];
        for (let i = itemIndex + 1; i < listNode.childCount; i++) {
          afterItems.push(listNode.child(i));
        }
        const beforeList = listNode.type.create(listNode.attrs, beforeItems);
        const afterList = listNode.type.create(listNode.attrs, afterItems);
        tr = tr.replaceWith(listPos, listPos + listNode.nodeSize, [beforeList, emptyPara, afterList]);
        const targetPos = listPos + beforeList.nodeSize + 1;
        tr = tr.setSelection(TextSelection.create(tr.doc, targetPos));
      }

      dispatch(tr);
      view.focus();
      return true;
    }
  }

  // 6. Blockquote:
  for (let d = $from.depth; d > 0; d--) {
    const node = $from.node(d);
    if (node.type.name === "blockquote") {
      const quotePos = $from.before(d);
      if (selection.empty && $from.parentOffset === 0 && quotePos > 0) {
        if (node.textContent.length === 0) {
          let tr = state.tr.delete(quotePos, quotePos + node.nodeSize);
          const prevPos = Math.max(1, quotePos - 1);
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        } else {
          if (joinBackward(state, dispatch, pmView)) {
            view.focus();
            return true;
          }
          const prevPos = Math.max(1, quotePos - 1);
          let tr = state.tr;
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        }
      }

      const emptyPara = state.schema.nodes.paragraph.create();
      let tr = state.tr.replaceWith(quotePos, quotePos + node.nodeSize, emptyPara);
      tr = tr.setSelection(TextSelection.create(tr.doc, quotePos + 1));
      dispatch(tr);
      view.focus();
      return true;
    }
  }

  // 7. Formatted / unformatted blocks (heading, paragraph, etc.):
  let targetPositions: number[] = [];

  if (!selection.empty) {
    const allBlocks = getAllBlocks(state.doc);
    const intersecting = allBlocks.filter(
      (b) => b.pos + b.nodeSize > selection.from && b.pos < selection.to
    );
    if (intersecting.length > 0) {
      targetPositions = intersecting.map((b) => b.pos);
    }
  }

  if (targetPositions.length === 0) {
    const currentBlock = findBlockAtPos(state.doc, selection.from);
    if (currentBlock) {
      targetPositions = [currentBlock.pos];
    }
  }

  if (targetPositions.length === 0) {
    return false;
  }

  // Single block:
  if (targetPositions.length === 1) {
    const pos = targetPositions[0];
    const node = state.doc.nodeAt(pos);
    if (node) {
      // If cursor is at the first position ($from.parentOffset === 0) and pos > 0:
      // take to the previous line just like normal backspace!
      if (selection.empty && $from.parentOffset === 0 && pos > 0) {
        // A) If block is empty: delete it and move cursor to previous line
        if (node.textContent.length === 0) {
          let tr = state.tr.delete(pos, pos + node.nodeSize);
          const prevPos = Math.max(1, pos - 1);
          try {
            tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
          } catch {
            tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
          }
          dispatch(tr);
          view.focus();
          return true;
        }

        // B) If block has content, try joinBackward
        if (joinBackward(state, dispatch, pmView)) {
          view.focus();
          return true;
        }

        // Fallback: move cursor to end of previous block
        const prevPos = Math.max(1, pos - 1);
        let tr = state.tr;
        try {
          tr = tr.setSelection(Selection.near(tr.doc.resolve(prevPos), -1));
        } catch {
          tr = tr.setSelection(TextSelection.create(tr.doc, prevPos));
        }
        dispatch(tr);
        view.focus();
        return true;
      }

      // Otherwise (cursor has content before it, or cursor is not at first position):
      // clear formatting and text, replacing with empty paragraph on the same line row
      const emptyBlock =
        pos === 0 && state.schema.nodes.heading
          ? state.schema.nodes.heading.create({ level: 1 })
          : state.schema.nodes.paragraph.create();
      let tr = state.tr.replaceWith(pos, pos + node.nodeSize, emptyBlock);
      tr = tr.setSelection(TextSelection.create(tr.doc, pos + 1));
      dispatch(tr);
      view.focus();
      return true;
    }
  }

  return deleteSelectedBlocks(view, targetPositions);
}

