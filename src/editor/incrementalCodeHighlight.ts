import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { createLowlight } from "lowlight";
import { isMermaidLanguage } from "./mermaidPreview";

export function incrementalCodeHighlight(
  name: string,
  lowlight: ReturnType<typeof createLowlight>,
  defaultLanguage: string | null | undefined,
  loadLanguage?: (language: string) => Promise<boolean>,
) {
  const key = new PluginKey<DecorationSet>("raynoteCodeHighlight");
  let view: EditorView | undefined;
  const pending = new Set<string>();

  // The incremental highlight pass already visits every changed code block.
  // Load missing grammars here, without scanning the whole note on each edit.
  function requestLanguage(language: string) {
    if (!loadLanguage || pending.has(language)) return;
    pending.add(language);
    void loadLanguage(language).then(loaded => {
      if (loaded && view && !view.isDestroyed) {
        view.dispatch(view.state.tr.setMeta(key, language));
      }
    }).finally(() => pending.delete(language));
  }

  function codeBlocksBetween(doc: Node, from: number, to: number, visit: (block: Node, pos: number) => void) {
    if (from >= to) return;
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === name) {
        visit(node, pos);
        return false;
      }
      return !node.isTextblock;
    });
  }

  function highlightBetween(
    doc: Node, from: number, to: number,
    refresh?: { language: string; previous: DecorationSet; stale: Decoration[] },
  ): Decoration[] {
    const result: Decoration[] = [];
    codeBlocksBetween(doc, from, to, (block, pos) => {
      const language = block.attrs.language || defaultLanguage;
      if (refresh) {
        if (language !== refresh.language || !block.content.size) return;
        refresh.stale.push(...refresh.previous.find(pos + 1, pos + block.nodeSize - 1));
      }
      if (isMermaidLanguage(language) || /^(?:text|plaintext|txt)$/i.test(language ?? "")) return;
      const registered = language && lowlight.registered(language);
      if (language && !registered) requestLanguage(language);
      if (!block.content.size) return;
      const tree = registered
        ? lowlight.highlight(language, block.textContent)
        : lowlight.highlightAuto(block.textContent);
      let offset = pos + 1;
      function visit(node: (typeof tree.children)[number], classes: string[]) {
        if (node.type === "text") {
          const end = offset + node.value.length;
          if (classes.length && offset < end) result.push(Decoration.inline(offset, end, { class: classes.join(" ") }));
          offset = end;
        } else if (node.type === "element") {
          const ownClasses = node.properties?.className;
          const merged = Array.isArray(ownClasses) ? [...classes, ...ownClasses.map(String)] : classes;
          node.children.forEach(child => visit(child, merged));
        }
      }
      tree.children.forEach(child => visit(child, []));
    });
    return result;
  }

  return new Plugin<DecorationSet>({
    key,
    view(editorView) {
      view = editorView;
      return { destroy() { view = undefined; } };
    },
    state: {
      init: (_, { doc }) => DecorationSet.create(doc, highlightBetween(doc, 0, doc.content.size)),
      apply: (tr, decorations, oldState, newState) => {
        const loaded = tr.getMeta(key);
        if (loaded) {
          // Positions may have changed or the user may have switched notes
          // while the import was pending. Only refresh matching blocks now.
          const doc = newState.doc;
          const stale: Decoration[] = [];
          const fresh = highlightBetween(doc, 0, doc.content.size, { language: loaded, previous: decorations, stale });
          return decorations.remove(stale).add(doc, fresh);
        }
        if (!tr.docChanged) return decorations;
        const before = oldState.doc;
        const after = newState.doc;
        const start = before.content.findDiffStart(after.content);
        // The loader may replace the document with identical content after
        // registering its grammars. Refresh existing tokens in that case.
        if (start === null) return DecorationSet.create(after, highlightBetween(after, 0, after.content.size));

        const end = before.content.findDiffEnd(after.content);
        // Include both sides of an edit boundary to cover joining or splitting blocks.
        const from = Math.max(0, start - 1);
        const oldEnd = Math.min(before.content.size, Math.max(start, end?.a ?? start) + 1);
        const newEnd = Math.min(after.content.size, Math.max(start, end?.b ?? start) + 1);
        const stale: Decoration[] = [];
        codeBlocksBetween(before, from, oldEnd, (block, pos) => {
          stale.push(...decorations.find(pos + 1, pos + block.nodeSize - 1));
        });

        const fresh = highlightBetween(after, from, newEnd);
        return decorations.remove(stale).map(tr.mapping, after).add(after, fresh);
      },
    },
    props: {
      decorations: state => key.getState(state),
    },
  });
}
