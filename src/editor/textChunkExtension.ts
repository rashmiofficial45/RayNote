import { Extension } from "@tiptap/core";
import { Plugin, TextSelection } from "@tiptap/pm/state";

/**
 * Dictation, text replacement and text expanders insert several characters at
 * once. TipTap's input rules expect the match to start before the new text. A
 * rule that matches inside the insertion computes a range past the document,
 * throws and loses the text. Insert these chunks as they are.
 */
export const TextChunkExtension = Extension.create({
  name: "textChunk",
  // Run before every extension's input rules.
  priority: 10_000,

  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        handleTextInput(view, from, to, text) {
          // Surrogate pairs, such as emoji, are still one typed character.
          if (Array.from(text).length < 2 || view.composing ||
              !(view.state.selection instanceof TextSelection)) return false;
          view.dispatch(view.state.tr.insertText(text, from, to).scrollIntoView());
          return true;
        },
      },
    })];
  },
});
