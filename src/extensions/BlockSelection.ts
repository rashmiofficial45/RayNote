import { copyToClipboard } from "../lib/clipboard";
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection, Selection, EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { DOMSerializer, Fragment, Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { sliceToMarkdown } from "../editor/markdownUtils";
import { selectParagraphAfterDivider } from "../editor/horizontalRuleExtension";

export interface BlockSelectionState {
  anchor: number | null;
  head: number | null;
  selectedPositions: number[];
}

export const blockSelectionPluginKey = new PluginKey<BlockSelectionState>("blockSelection");

const blockSelectionClass = "raynote-block-selected bg-sky-500/[0.08] transition-colors duration-100 rounded-md";

export interface BlockInfo {
  pos: number;
  node: ProseMirrorNode;
  nodeSize: number;
}

let lastDragEndTime = 0;
export function setLastDragEndTime(time: number) {
  lastDragEndTime = time;
}
export function getLastDragEndTime(): number {
  return lastDragEndTime;
}

export function isBlockGestureActive(): boolean {
  return document.body.classList.contains("is-block-dragging") ||
    document.querySelector("[data-block-reordering]") !== null;
}

const blockCache = new WeakMap<ProseMirrorNode, BlockInfo[]>();
const blockIndices = new WeakMap<ProseMirrorNode, Map<number, number>>();

/**
 * Cached block structure traversal by document node reference identity.
 * Uses a WeakMap so outdated document nodes are automatically garbage collected.
 */
export function getCachedAllBlocks(doc: ProseMirrorNode): BlockInfo[] {
  let cached = blockCache.get(doc);
  if (!cached) {
    cached = getAllBlocks(doc);
    blockCache.set(doc, cached);
  }
  return cached;
}

/**
 * Returns all selectable blocks in the document in document order:
 * Headings, paragraphs, code blocks, tables, horizontal rules,
 * bullet list items, ordered list items, and task items.
 */
export function getAllBlocks(doc: ProseMirrorNode): BlockInfo[] {
  const blocks: BlockInfo[] = [];

  function traverse(node: ProseMirrorNode, pos: number) {
    const typeName = node.type.name;

    // List containers: traverse into their items (each listItem / taskItem is an individual block)
    if (typeName === "bulletList" || typeName === "orderedList" || typeName === "taskList") {
      let childPos = pos + 1;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        traverse(child, childPos);
        childPos += child.nodeSize;
      }
      return;
    }

    // List items: individual blocks
    if (typeName === "listItem" || typeName === "taskItem") {
      let hasNestedList = false;
      let firstBlockChild: { pos: number; node: ProseMirrorNode; nodeSize: number } | null = null;
      const nestedLists: { node: ProseMirrorNode; pos: number }[] = [];

      let childPos = pos + 1;
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        const childTypeName = child.type.name;
        if (
          childTypeName === "bulletList" ||
          childTypeName === "orderedList" ||
          childTypeName === "taskList"
        ) {
          hasNestedList = true;
          nestedLists.push({ node: child, pos: childPos });
        } else if (!firstBlockChild && child.isBlock) {
          firstBlockChild = { pos: childPos, node: child, nodeSize: child.nodeSize };
        }
        childPos += child.nodeSize;
      }

      if (hasNestedList && firstBlockChild) {
        // Push the item's own text content first, then recurse into nested lists
        blocks.push(firstBlockChild);
        for (const nl of nestedLists) {
          traverse(nl.node, nl.pos);
        }
      } else {
        blocks.push({ pos, node, nodeSize: node.nodeSize });
      }
      return;
    }

    // Top-level blocks
    if (node.isBlock) {
      blocks.push({ pos, node, nodeSize: node.nodeSize });
    }
  }

  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    traverse(child, offset);
    offset += child.nodeSize;
  }

  return blocks;
}

/**
 * Resolves which selectable block contains the given document position.
 */
export function findBlockAtPos(doc: ProseMirrorNode, pos: number): BlockInfo | null {
  if (pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(Math.min(pos, doc.content.size));

  // Check from innermost ancestor upward for list items
  for (let d = $pos.depth; d >= 1; d--) {
    const n = $pos.node(d);
    if (n.type.name === "listItem" || n.type.name === "taskItem") {
      return {
        pos: $pos.before(d),
        node: n,
        nodeSize: n.nodeSize,
      };
    }
  }

  // Otherwise, use top-level block (depth 1)
  if ($pos.depth >= 1) {
    const topNode = $pos.node(1);
    return {
      pos: $pos.before(1),
      node: topNode,
      nodeSize: topNode.nodeSize,
    };
  }

  if ($pos.depth === 0 && doc.childCount > 0) {
    const firstChild = doc.child(0);
    if (
      (firstChild.type.name === "bulletList" ||
        firstChild.type.name === "orderedList" ||
        firstChild.type.name === "taskList") &&
      firstChild.childCount > 0
    ) {
      const firstItem = firstChild.child(0);
      return {
        pos: 1,
        node: firstItem,
        nodeSize: firstItem.nodeSize,
      };
    }
    return {
      pos: 0,
      node: firstChild,
      nodeSize: firstChild.nodeSize,
    };
  }

  return null;
}

/**
 * Scrolls the DOM element for a block into view with ~24px padding buffer.
 */
export function scrollBlockIntoView(
  domNode: HTMLElement | null,
  scrollContainer: HTMLElement | null,
  buffer = 24
) {
  if (!domNode || !scrollContainer) return;
  const nodeRect = domNode.getBoundingClientRect();
  const containerRect = scrollContainer.getBoundingClientRect();

  if (nodeRect.top - buffer < containerRect.top) {
    // Hidden or partially cut off at top
    scrollContainer.scrollTop -= containerRect.top - (nodeRect.top - buffer);
  } else if (nodeRect.bottom + buffer > containerRect.bottom) {
    // Hidden or partially cut off at bottom
    scrollContainer.scrollTop += nodeRect.bottom + buffer - containerRect.bottom;
  }
}

/**
 * Gets the DOM element corresponding to a block at pos in the ProseMirror view.
 */
export function getBlockDom(view: EditorView, pos: number): HTMLElement | null {
  try {
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement) return dom;
    const resolved = view.domAtPos(pos + 1);
    let el = resolved.node instanceof HTMLElement ? resolved.node : resolved.node.parentElement;
    while (el && el !== view.dom) {
      if (
        el.tagName === "LI" ||
        el.tagName === "PRE" ||
        el.classList.contains("notefast-code-block") ||
        el.classList.contains("code-block-wrapper")
      ) {
        return el;
      }
      if (el.parentElement === view.dom) {
        return el;
      }
      el = el.parentElement;
    }
    return el || null;
  } catch {
    return null;
  }
}

export function deleteSelectedBlocks(view: EditorView, explicitPositions?: number[]): boolean {
  const state = view.state;
  const pluginState = blockSelectionPluginKey.getState(state);
  const targetPositions =
    explicitPositions && explicitPositions.length > 0
      ? explicitPositions
      : pluginState?.selectedPositions ?? [];
  if (targetPositions.length === 0) return false;

  const allBlocks = getCachedAllBlocks(state.doc);
  const positionsSet = new Set(targetPositions);
  const isAllSelected =
    allBlocks.length > 0 &&
    allBlocks.every((b) => positionsSet.has(b.pos));

  if (isAllSelected) {
    let tr = state.tr;
    const defaultBlock = state.schema.nodes.heading
      ? state.schema.nodes.heading.create({ level: 1 })
      : state.schema.nodes.paragraph.create();
    tr = tr.replaceWith(0, tr.doc.content.size, defaultBlock);
    tr = tr.setSelection(TextSelection.create(tr.doc, 1));
    tr = tr.setMeta(blockSelectionPluginKey, {
      anchor: null,
      head: null,
      selectedPositions: [],
    });
    view.dispatch(tr);
    view.focus();
    return true;
  }

  const rangesToDelete: { from: number; to: number }[] = [];

  // Traverse top-level nodes in state.doc to detect full list deletions
  let offset = 0;
  for (let i = 0; i < state.doc.childCount; i++) {
    const child = state.doc.child(i);
    const childPos = offset;
    const typeName = child.type.name;

    if (typeName === "bulletList" || typeName === "orderedList" || typeName === "taskList") {
      if (positionsSet.has(childPos)) {
        rangesToDelete.push({ from: childPos, to: childPos + child.nodeSize });
      } else {
        let allItemsSelected = true;
        let hasAnySelected = false;
        let itemOffset = childPos + 1;

        for (let j = 0; j < child.childCount; j++) {
          const item = child.child(j);
          const isItemWhole = positionsSet.has(itemOffset);
          const isFirstChild = positionsSet.has(itemOffset + 1);
          const isSelected = isItemWhole || (isFirstChild && item.childCount === 1);
          if (isSelected) {
            hasAnySelected = true;
          } else {
            allItemsSelected = false;
          }
          itemOffset += item.nodeSize;
        }

        if (allItemsSelected && hasAnySelected) {
          // Delete the entire list container so no ghost empty list items remain
          rangesToDelete.push({ from: childPos, to: childPos + child.nodeSize });
        } else {
          // Delete only the individual selected items or matching child blocks
          itemOffset = childPos + 1;
          for (let j = 0; j < child.childCount; j++) {
            const item = child.child(j);
            const isItemWhole = positionsSet.has(itemOffset);
            const isFirstChild = positionsSet.has(itemOffset + 1);
            if (isItemWhole) {
              rangesToDelete.push({ from: itemOffset, to: itemOffset + item.nodeSize });
            } else if (isFirstChild) {
              if (item.childCount > 1) {
                // Delete ONLY the selected child paragraph so uncopied nested list is preserved
                const firstChild = item.child(0);
                rangesToDelete.push({ from: itemOffset + 1, to: itemOffset + 1 + firstChild.nodeSize });
              } else {
                rangesToDelete.push({ from: itemOffset, to: itemOffset + item.nodeSize });
              }
            }
            itemOffset += item.nodeSize;
          }
        }
      }
    } else {
      if (positionsSet.has(childPos)) {
        rangesToDelete.push({ from: childPos, to: childPos + child.nodeSize });
      }
    }
    offset += child.nodeSize;
  }

  // Fallback: If any position in targetPositions was not matched above (e.g. deeply nested block),
  // delete it directly.
  for (const pos of targetPositions) {
    const alreadyCovered = rangesToDelete.some((r) => pos >= r.from && pos < r.to);
    if (!alreadyCovered && pos < state.doc.content.size) {
      try {
        const node = state.doc.nodeAt(pos);
        if (node) {
          rangesToDelete.push({ from: pos, to: pos + node.nodeSize });
        }
      } catch {
        // ignore
      }
    }
  }

  // Sort descending so deletions don't affect lower indices
  rangesToDelete.sort((a, b) => b.from - a.from);

  let tr = state.tr;
  for (const range of rangesToDelete) {
    tr = tr.delete(range.from, range.to);
  }

  // If document became completely empty, ensure a single heading 1 exists
  if (tr.doc.childCount === 0 || tr.doc.content.size <= 2) {
    const defaultBlock = state.schema.nodes.heading
      ? state.schema.nodes.heading.create({ level: 1 })
      : state.schema.nodes.paragraph.create();
    tr = tr.replaceWith(0, tr.doc.content.size, defaultBlock);
    tr = tr.setSelection(TextSelection.create(tr.doc, 1));
  } else {
    const minPos = Math.min(...targetPositions);
    if (minPos >= tr.doc.content.size) {
      // Deletions occurred at the end of the document.
      // Append an empty block at the end so cursor stays on the same line row instead of jumping back!
      const emptyBlock = state.schema.nodes.paragraph
        ? state.schema.nodes.paragraph.create()
        : state.schema.nodes.heading.create({ level: 1 });
      tr = tr.insert(tr.doc.content.size, emptyBlock);
      tr = tr.setSelection(TextSelection.create(tr.doc, minPos + 1));
    } else {
      // Keep cursor on the same line (the block that shifted into minPos) by resolving
      // forward (+1) into the replacement block rather than falling back to the previous line.
      const maxDocPos = Math.max(1, tr.doc.content.size - 1);
      const targetPos = Math.min(minPos + 1, maxDocPos);
      try {
        const $pos = tr.doc.resolve(targetPos);
        tr = tr.setSelection(Selection.near($pos, 1));
      } catch {
        try {
          const $pos = tr.doc.resolve(Math.min(minPos, maxDocPos));
          tr = tr.setSelection(Selection.near($pos, -1));
        } catch {
          tr = tr.setSelection(TextSelection.create(tr.doc, Math.min(minPos, maxDocPos)));
        }
      }
    }
  }

  tr = tr.setMeta(blockSelectionPluginKey, {
    anchor: null,
    head: null,
    selectedPositions: [],
  });

  view.dispatch(tr);
  view.focus();
  return true;
}

export function duplicateSelectedBlocks(view: EditorView): boolean {
  const state = view.state;
  const pluginState = blockSelectionPluginKey.getState(state);
  if (!pluginState || pluginState.selectedPositions.length === 0) return false;

  const doc = state.doc;
  const sortedPositions = [...pluginState.selectedPositions].sort((a, b) => a - b);
  const nodesToInsert: ProseMirrorNode[] = [];
  let insertPos = 0;

  for (const pos of sortedPositions) {
    const node = doc.nodeAt(pos);
    if (node) {
      nodesToInsert.push(node);
      insertPos = Math.max(insertPos, pos + node.nodeSize);
    }
  }

  if (nodesToInsert.length === 0) return false;

  let tr = state.tr;
  let curPos = insertPos;
  const newPositions: number[] = [];

  for (const node of nodesToInsert) {
    tr = tr.insert(curPos, node);
    newPositions.push(curPos);
    curPos += node.nodeSize;
  }

  tr = tr.setMeta(blockSelectionPluginKey, {
    anchor: newPositions[0],
    head: newPositions[newPositions.length - 1],
    selectedPositions: newPositions,
  });

  view.dispatch(tr);
  return true;
}

export function serializeSelectedBlocks(state: EditorState): { markdownText: string; htmlText: string } | null {
  const pluginState = blockSelectionPluginKey.getState(state);
  if (!pluginState || pluginState.selectedPositions.length === 0) return null;

  const doc = state.doc;
  const sortedPositions = [...pluginState.selectedPositions].sort((a, b) => a - b);
  const nodes: ProseMirrorNode[] = [];

  for (const pos of sortedPositions) {
    const node = doc.nodeAt(pos);
    if (node) {
      nodes.push(node);
    }
  }

  if (nodes.length === 0) return null;

  // Serialize to Markdown
  // A block selection can contain list items without their parent list node.
  // Carry the source parent/start so ordered items retain their actual numbering.
  const markdownText = nodes.map((node, i) => {
    if (node.type.name !== "listItem") return sliceToMarkdown(new Slice(Fragment.from(node), 0, 0));
    const resolved = state.doc.resolve(sortedPositions[i]);
    const parent = resolved.parent;
    const kind = parent.type.name === "orderedList" ? "orderedList" : "bulletList";
    const attrs = kind === "orderedList" ? { ...parent.attrs, start: (parent.attrs.start || 1) + resolved.index() } : parent.attrs;
    const wrapper = state.schema.nodes[kind].create(attrs, node);
    return sliceToMarkdown(new Slice(Fragment.from(wrapper), 0, 0));
  }).join("\n\n");

  // Serialize to HTML
  let htmlText = "";
  try {
    const wrappedNodes: ProseMirrorNode[] = [];
    let currentListGroup: { kind: string; attrs: any; items: ProseMirrorNode[] } | null = null;

    const flushListGroup = () => {
      if (!currentListGroup) return;
      const { kind, attrs, items } = currentListGroup;
      if (state.schema.nodes[kind]) {
        wrappedNodes.push(state.schema.nodes[kind].create(attrs, Fragment.fromArray(items)));
      } else {
        wrappedNodes.push(...items);
      }
      currentListGroup = null;
    };

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.type.name === "listItem" || node.type.name === "taskItem") {
        const resolved = state.doc.resolve(sortedPositions[i]);
        const parent = resolved.parent;
        const kind =
          parent.type.name === "orderedList"
            ? "orderedList"
            : parent.type.name === "taskList"
            ? "taskList"
            : "bulletList";
        const startAttr =
          kind === "orderedList"
            ? (parent.attrs.start || 1) + resolved.index()
            : undefined;

        if (
          currentListGroup &&
          currentListGroup.kind === kind &&
          (kind !== "orderedList" ||
            currentListGroup.attrs.start + currentListGroup.items.length === startAttr)
        ) {
          currentListGroup.items.push(node);
        } else {
          flushListGroup();
          currentListGroup = {
            kind,
            attrs: kind === "orderedList" ? { ...parent.attrs, start: startAttr } : parent.attrs,
            items: [node],
          };
        }
      } else {
        flushListGroup();
        wrappedNodes.push(node);
      }
    }
    flushListGroup();

    const dom = DOMSerializer.fromSchema(state.schema).serializeFragment(Fragment.fromArray(wrappedNodes));
    const div = document.createElement("div");
    div.appendChild(dom);
    htmlText = div.innerHTML;
  } catch {
    htmlText = markdownText;
  }

  return { markdownText, htmlText };
}

export async function copySelectedBlocks(view: EditorView, isCut = false): Promise<boolean> {
  if (view.isDestroyed || (isCut && !view.editable)) return false;
  const serialized = serializeSelectedBlocks(view.state);
  if (!serialized) return false;
  const sourceDoc = view.state.doc;
  const sourcePositions = [...(blockSelectionPluginKey.getState(view.state)?.selectedPositions || [])];
  let copied = false;
  if (navigator.clipboard?.write && window.ClipboardItem && serialized.htmlText) {
    try {
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": new Blob([serialized.markdownText], { type: "text/plain" }),
        "text/html": new Blob([serialized.htmlText], { type: "text/html" }),
      })]);
      copied = true;
    } catch { /* Fall back to plain text through native/legacy paths. */ }
  }
  if (!copied && serialized.markdownText) copied = await copyToClipboard(serialized.markdownText);
  if (isCut && copied && !view.isDestroyed && view.editable && view.state.doc === sourceDoc) {
    const positions = blockSelectionPluginKey.getState(view.state)?.selectedPositions || [];
    if (positions.length === sourcePositions.length && positions.every((p, i) => p === sourcePositions[i])) deleteSelectedBlocks(view);
  }
  return copied;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    blockSelection: {
      selectBlock: (pos: number) => ReturnType;
      setBlockSelection: (anchor: number | null, head: number | null, positions: number[]) => ReturnType;
      clearBlockSelection: () => ReturnType;
      selectAllBlocks: () => ReturnType;
      deleteSelectedBlocks: () => ReturnType;
      duplicateSelectedBlocks: () => ReturnType;
    };
  }
}

export const BlockSelection = Extension.create({
  name: "blockSelection",
  priority: 1100,

  addCommands() {
    return {
      selectBlock:
        (pos: number) =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            tr.setMeta(blockSelectionPluginKey, {
              anchor: pos,
              head: pos,
              selectedPositions: [pos],
            });
          }
          return true;
        },

      setBlockSelection:
        (anchor: number | null, head: number | null, positions: number[]) =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            tr.setMeta(blockSelectionPluginKey, {
              anchor,
              head,
              selectedPositions: [...positions].sort((a, b) => a - b),
            });
          }
          return true;
        },

      clearBlockSelection:
        () =>
        ({ tr, dispatch }) => {
          if (dispatch) {
            tr.setMeta(blockSelectionPluginKey, {
              anchor: null,
              head: null,
              selectedPositions: [],
            });
          }
          return true;
        },

      selectAllBlocks:
        () =>
        ({ tr, state, dispatch }) => {
          const all = getCachedAllBlocks(state.doc);
          if (all.length === 0) return false;
          if (dispatch) {
            tr.setMeta(blockSelectionPluginKey, {
              anchor: all[0].pos,
              head: all[all.length - 1].pos,
              selectedPositions: all.map((b) => b.pos),
            });
          }
          return true;
        },

      deleteSelectedBlocks:
        () =>
        ({ editor }) => {
          return deleteSelectedBlocks(editor.view);
        },

      duplicateSelectedBlocks:
        () =>
        ({ editor }) => {
          return duplicateSelectedBlocks(editor.view);
        },
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    let modifierAtMouseDown: boolean | undefined;

    return [
      new Plugin<BlockSelectionState>({
        key: blockSelectionPluginKey,

        state: {
          init(): BlockSelectionState {
            return {
              anchor: null,
              head: null,
              selectedPositions: [],
            };
          },

          apply(tr, prev, oldState): BlockSelectionState {
            const meta = tr.getMeta(blockSelectionPluginKey);
            if (meta !== undefined) {
              return meta;
            }

            // A new text range owns copy, cut and formatting, even if a drag
            // ended outside the editor and no click arrived to clear blocks.
            if (prev.selectedPositions.length && tr.selectionSet &&
                tr.selection instanceof TextSelection && !tr.selection.empty &&
                !tr.selection.eq(oldState.selection)) {
              return { anchor: null, head: null, selectedPositions: [] };
            }

            // If document changed, map selected positions
            if (tr.docChanged && prev.selectedPositions.length > 0) {
              const mapped: number[] = [];
              for (const pos of prev.selectedPositions) {
                const newPos = tr.mapping.map(pos, 1);
                const node = tr.doc.nodeAt(newPos);
                if (node) {
                  mapped.push(newPos);
                }
              }
              const newAnchor = prev.anchor !== null ? tr.mapping.map(prev.anchor, 1) : null;
              const newHead = prev.head !== null ? tr.mapping.map(prev.head, 1) : null;

              return {
                anchor: newAnchor,
                head: newHead,
                selectedPositions: mapped.sort((a, b) => a - b),
              };
            }

            return prev;
          },
        },

        props: {
          decorations(state) {
            const pluginState = blockSelectionPluginKey.getState(state);
            if (!pluginState || pluginState.selectedPositions.length === 0) {
              return DecorationSet.empty;
            }

            const doc = state.doc;
            const allBlocks = getCachedAllBlocks(doc);
            // Selection-only transactions share the same immutable document.
            let blockIndexMap = blockIndices.get(doc);
            if (!blockIndexMap) {
              blockIndexMap = new Map(allBlocks.map((b, idx) => [b.pos, idx]));
              blockIndices.set(doc, blockIndexMap);
            }

            const selectedSet = new Set(pluginState.selectedPositions);
            const decorations: Decoration[] = [];

            for (let i = 0; i < pluginState.selectedPositions.length; i++) {
              const pos = pluginState.selectedPositions[i];
              const idx = blockIndexMap.get(pos);
              const node = idx === undefined ? doc.nodeAt(pos) : allBlocks[idx].node;
              if (!node) continue;
              let hasPrev = false;
              let hasNext = false;

              if (idx !== undefined) {
                if (idx > 0) {
                  hasPrev = selectedSet.has(allBlocks[idx - 1].pos);
                }
                if (idx < allBlocks.length - 1) {
                  hasNext = selectedSet.has(allBlocks[idx + 1].pos);
                }
              }

              let positionVariant: "single" | "first" | "middle" | "last" = "single";
              if (hasPrev && hasNext) {
                positionVariant = "middle";
              } else if (hasNext) {
                positionVariant = "first";
              } else if (hasPrev) {
                positionVariant = "last";
              }

              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: blockSelectionClass,
                  "data-block-selected": "true",
                  "data-selection-edge": positionVariant,
                })
              );
            }

            return DecorationSet.create(doc, decorations);
          },

          handleDOMEvents: {
            mousedown(view, event) {
              if (event.button !== 0) return false;
              modifierAtMouseDown = event.metaKey || event.ctrlKey;
              const target = event.target as HTMLElement | null;
              if (target?.closest("input, label, a[href]")) return false;

              const hasBlocks = !!blockSelectionPluginKey.getState(view.state)?.selectedPositions.length;
              // Keep native node/text selection from starting a second selection
              // during an intentional block toggle or block range extension.
              if (modifierAtMouseDown || (event.shiftKey && hasBlocks)) {
                event.preventDefault();
                return true;
              }
              if (hasBlocks) editor.commands.clearBlockSelection();
              return false;
            },

            click(view, event) {
              // WebKit reports the modifiers held at mouseup. Pressing Command
              // to copy just before releasing a text drag isn't a Command-click.
              const toggleBlock = (event.metaKey || event.ctrlKey) && modifierAtMouseDown !== false;
              modifierAtMouseDown = undefined;
              const target = event.target as HTMLElement | null;
              if (!target) return false;

              // Ignore clicks on task item checkboxes
              if (
                target.tagName === "INPUT" ||
                target.closest('input[type="checkbox"]') ||
                target.closest("label")
              ) {
                return false;
              }

              const pluginState = blockSelectionPluginKey.getState(view.state);
              const isBlockMode = pluginState && pluginState.selectedPositions.length > 0;
              const getClickedBlock = () => {
                const diagram = target.closest(".mermaid-preview")?.closest(".mermaid-block");
                // The diagram has no caret coordinates because its source is hidden.
                const pos = diagram
                  ? view.posAtDOM(diagram, 0)
                  : view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
                return pos === undefined ? null : findBlockAtPos(view.state.doc, pos);
              };

              // Shift-click extends text unless the user already selected blocks.
              if (event.shiftKey && isBlockMode) {
                const block = getClickedBlock();
                if (block) {
                  event.preventDefault();
                  event.stopPropagation();
                  const allBlocks = getCachedAllBlocks(view.state.doc);
                  const targetIdx = allBlocks.findIndex((b) => b.pos === block.pos);
                  const anchorPos = pluginState?.anchor ?? block.pos;
                  const anchorIdx = Math.max(
                    0,
                    allBlocks.findIndex((b) => b.pos === anchorPos)
                  );

                  const minIdx = Math.min(anchorIdx, targetIdx);
                  const maxIdx = Math.max(anchorIdx, targetIdx);
                  const rangePositions = allBlocks
                    .slice(minIdx, maxIdx + 1)
                    .map((b) => b.pos);

                  const tr = view.state.tr.setMeta(blockSelectionPluginKey, {
                    anchor: anchorPos,
                    head: block.pos,
                    selectedPositions: rangePositions,
                  });
                  view.dispatch(tr);
                  return true;
                }
              }

              // ⌘+Click (or Ctrl+Click): toggle single block selection
              if (toggleBlock) {
                const block = getClickedBlock();
                if (block) {
                  event.preventDefault();
                  event.stopPropagation();
                  const currentPositions = pluginState?.selectedPositions ?? [];
                  const exists = currentPositions.includes(block.pos);
                  const newPositions = exists
                    ? currentPositions.filter((p) => p !== block.pos)
                    : [...currentPositions, block.pos].sort((a, b) => a - b);

                  const tr = view.state.tr.setMeta(blockSelectionPluginKey, {
                    anchor: newPositions[0] ?? null,
                    head: block.pos,
                    selectedPositions: newPositions,
                  });
                  if (tr.selection instanceof TextSelection && !tr.selection.empty) {
                    tr.setSelection(Selection.near(tr.selection.$head));
                  }
                  view.dispatch(tr);
                  view.focus();
                  return true;
                }
              }

              // Regular click while in block mode: exit block mode and let normal cursor place
              if (isBlockMode) {
                // If this click is triggered immediately by releasing mouse after dragging, ignore it!
                if (Date.now() - getLastDragEndTime() < 350) {
                  return false;
                }
                const tr = view.state.tr.setMeta(blockSelectionPluginKey, {
                  anchor: null,
                  head: null,
                  selectedPositions: [],
                });
                view.dispatch(tr);
              }

              return false;
            },

            copy(view, event) {
              const serialized = serializeSelectedBlocks(view.state);
              if (serialized && event.clipboardData) {
                event.preventDefault();
                event.clipboardData.setData("text/plain", serialized.markdownText);
                if (serialized.htmlText) {
                  event.clipboardData.setData("text/html", serialized.htmlText);
                }
                return true;
              }
              return false;
            },

            cut(view, event) {
              if (!view.editable) return false;
              const serialized = serializeSelectedBlocks(view.state);
              if (serialized && event.clipboardData) {
                event.preventDefault();
                event.clipboardData.setData("text/plain", serialized.markdownText);
                if (serialized.htmlText) {
                  event.clipboardData.setData("text/html", serialized.htmlText);
                }
                deleteSelectedBlocks(view);
                return true;
              }
              return false;
            },

            beforeinput(view, event) {
              const pluginState = blockSelectionPluginKey.getState(view.state);
              if (pluginState && pluginState.selectedPositions.length > 0) {
                const inputType = event.inputType;
                if (inputType.startsWith("insert")) {
                  // Dictation, typing or composition: exit block mode and insert text
                  const firstPos = pluginState.selectedPositions[0];
                  let tr = view.state.tr.setMeta(blockSelectionPluginKey, {
                    anchor: null,
                    head: null,
                    selectedPositions: [],
                  });
                  if (pluginState.selectedPositions.length === 1 &&
                      selectParagraphAfterDivider(tr, firstPos)) {
                    if (event.data && !event.isComposing) {
                      view.dispatch(tr.insertText(event.data).scrollIntoView());
                      event.preventDefault();
                      return true;
                    }
                    view.dispatch(tr.scrollIntoView());
                    return false;
                  }
                  try {
                    const $pos = tr.doc.resolve(Math.min(firstPos + 1, tr.doc.content.size));
                    tr = tr.setSelection(Selection.near($pos));
                  } catch {
                    tr = tr.setSelection(TextSelection.create(tr.doc, firstPos + 1));
                  }
                  if (event.data) {
                    tr = tr.insertText(event.data);
                    view.dispatch(tr);
                    event.preventDefault();
                    return true;
                  } else {
                    view.dispatch(tr);
                    return false;
                  }
                }
                event.preventDefault();
                return true;
              }
              return false;
            },
          },

          handleKeyDown(view, event) {
            const { state, dispatch } = view;
            const pluginState = blockSelectionPluginKey.getState(state);
            const isBlockMode = Boolean(
              pluginState && pluginState.selectedPositions.length > 0
            );

            const scrollContainer = (view.dom.closest("[data-scroll-container]") ||
              view.dom.parentElement) as HTMLElement | null;

            // ── Esc ─────────────────────────────────────────────────────────
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();

              // 1. If in block selection mode, unselect all blocks
              if (isBlockMode) {
                const tr = state.tr.setMeta(blockSelectionPluginKey, {
                  anchor: null,
                  head: null,
                  selectedPositions: [],
                });
                dispatch(tr);
                return true;
              }

              // 2. If text range is selected, unselect it (collapse to cursor)
              if (!state.selection.empty) {
                const tr = state.tr.setSelection(TextSelection.near(state.selection.$to));
                dispatch(tr);
                return true;
              }

              // 3. If nothing is selected, defocus the editor cleanly
              view.dom.blur();
              (document.activeElement as HTMLElement)?.blur();
              return true;
            }

            // ── Progressive ⌘A ──────────────────────────────────────────────
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
              const allBlocks = getCachedAllBlocks(state.doc);
              if (allBlocks.length === 0) return false;

              // Step 3: if in block mode and 1 block or subset selected -> select ALL blocks
              if (isBlockMode && pluginState) {
                if (pluginState.selectedPositions.length < allBlocks.length) {
                  event.preventDefault();
                  event.stopPropagation();
                  const tr = state.tr.setMeta(blockSelectionPluginKey, {
                    anchor: allBlocks[0].pos,
                    head: allBlocks[allBlocks.length - 1].pos,
                    selectedPositions: allBlocks.map((b) => b.pos),
                  });
                  dispatch(tr);
                  return true;
                }
                // Already all selected
                event.preventDefault();
                return true;
              }

              // Step 1 or Step 2: cursor in text
              const currentBlock = findBlockAtPos(state.doc, state.selection.from);
              if (currentBlock) {
                const textStart = currentBlock.pos + 1;
                const textEnd = currentBlock.pos + currentBlock.nodeSize - 1;

                const isAllTextInBlockSelected =
                  state.selection.from === textStart && state.selection.to === textEnd;

                if (!isAllTextInBlockSelected && textEnd > textStart) {
                  // Step 1: select text inside the block
                  event.preventDefault();
                  event.stopPropagation();
                  const tr = state.tr.setSelection(
                    TextSelection.create(state.doc, textStart, textEnd)
                  );
                  dispatch(tr);
                  return true;
                }

                // Step 2: select the block itself
                event.preventDefault();
                event.stopPropagation();
                const tr = state.tr.setMeta(blockSelectionPluginKey, {
                  anchor: currentBlock.pos,
                  head: currentBlock.pos,
                  selectedPositions: [currentBlock.pos],
                });
                dispatch(tr);
                return true;
              }
            }

            // If NOT in block mode, let standard shortcuts handle
            if (!isBlockMode || !pluginState) return false;

            // ── In Block Selection Mode ────────────────────────────────────

            // ── Backspace / Delete ─────────────────────────────────────────
            if (event.key === "Backspace" || event.key === "Delete") {
              event.preventDefault();
              event.stopPropagation();
              return deleteSelectedBlocks(view);
            }

            // ── ⌘D: Duplicate ──────────────────────────────────────────────
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d") {
              event.preventDefault();
              event.stopPropagation();
              return duplicateSelectedBlocks(view);
            }

            // ── ⌘C: Copy ───────────────────────────────────────────────────
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c") {
              event.preventDefault();
              event.stopPropagation();
              copySelectedBlocks(view, false);
              return true;
            }

            // ── ⌘X: Cut ────────────────────────────────────────────────────
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "x") {
              event.preventDefault();
              event.stopPropagation();
              copySelectedBlocks(view, true);
              return true;
            }

            // ── Tab / Shift+Tab (Indent / Outdent list items) ──────────────
            if (event.key === "Tab") {
              event.preventDefault();
              event.stopPropagation();
              const selected = getCachedAllBlocks(state.doc).filter(block => pluginState.selectedPositions.includes(block.pos));
              const groups: BlockInfo[][] = [];
              for (const block of selected) {
                const last = groups[groups.length - 1];
                const previous = last?.[last.length - 1];
                if (previous && previous.pos + previous.nodeSize === block.pos) last.push(block);
                else groups.push([block]);
              }
              // Work backwards so changes cannot invalidate earlier positions.
              for (const group of groups.reverse()) {
                const first = group[0];
                const last = group[group.length - 1];
                const chain = editor.chain().setTextSelection({ from: first.pos + 2, to: last.pos + last.nodeSize - 2 });
                if (event.shiftKey) chain.liftListItem(first.node.type.name === 'taskItem' ? 'taskItem' : 'listItem').run();
                else chain.sinkListItem(first.node.type.name === 'taskItem' ? 'taskItem' : 'listItem').run();
              }
              editor.commands.clearBlockSelection();
              return true;
            }

            // ── Arrow Keys (Shift+↑/↓, ↑/↓) ────────────────────────────────
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();

              const allBlocks = getCachedAllBlocks(state.doc);
              if (allBlocks.length === 0) return true;

              const headPos = pluginState.head ?? allBlocks[0].pos;
              const anchorPos = pluginState.anchor ?? allBlocks[0].pos;

              let headIdx = allBlocks.findIndex((b) => b.pos === headPos);
              if (headIdx === -1) headIdx = 0;
              let anchorIdx = allBlocks.findIndex((b) => b.pos === anchorPos);
              if (anchorIdx === -1) anchorIdx = 0;

              const isDown = event.key === "ArrowDown";

              if (event.shiftKey) {
                // Extend / shrink selection range
                const nextHeadIdx = isDown
                  ? Math.min(allBlocks.length - 1, headIdx + 1)
                  : Math.max(0, headIdx - 1);

                const minIdx = Math.min(anchorIdx, nextHeadIdx);
                const maxIdx = Math.max(anchorIdx, nextHeadIdx);
                const range = allBlocks.slice(minIdx, maxIdx + 1).map((b) => b.pos);
                const nextHeadPos = allBlocks[nextHeadIdx].pos;

                const tr = state.tr.setMeta(blockSelectionPluginKey, {
                  anchor: anchorPos,
                  head: nextHeadPos,
                  selectedPositions: range,
                });
                dispatch(tr);

                const headDom = getBlockDom(view, nextHeadPos);
                scrollBlockIntoView(headDom, scrollContainer, 24);
                return true;
              } else {
                // Move selection to previous / next block
                const nextIdx = isDown
                  ? Math.min(allBlocks.length - 1, headIdx + 1)
                  : Math.max(0, headIdx - 1);

                const nextPos = allBlocks[nextIdx].pos;
                const tr = state.tr.setMeta(blockSelectionPluginKey, {
                  anchor: nextPos,
                  head: nextPos,
                  selectedPositions: [nextPos],
                });
                dispatch(tr);

                const dom = getBlockDom(view, nextPos);
                scrollBlockIntoView(dom, scrollContainer, 24);
                return true;
              }
            }

            // ── Printable character typed in block mode ─────────────────────
            if (
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.isComposing &&
              event.key.length === 1
            ) {
              event.preventDefault();
              event.stopPropagation();

              const firstPos = pluginState.selectedPositions[0];
              let tr = state.tr.setMeta(blockSelectionPluginKey, {
                anchor: null,
                head: null,
                selectedPositions: [],
              });

              if (pluginState.selectedPositions.length === 1 &&
                  selectParagraphAfterDivider(tr, firstPos)) {
                dispatch(tr.insertText(event.key).scrollIntoView());
                view.focus();
                return true;
              }

              try {
                const $pos = tr.doc.resolve(Math.min(firstPos + 1, tr.doc.content.size));
                tr = tr.setSelection(Selection.near($pos));
              } catch {
                tr = tr.setSelection(TextSelection.create(tr.doc, firstPos + 1));
              }

              tr = tr.insertText(event.key);
              dispatch(tr);
              view.focus();
              return true;
            }

            return false;
          },
        },
      }),
    ];
  },
});
