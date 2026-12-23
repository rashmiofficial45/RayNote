// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { getExtensions } from '../extensions';

it('keeps the hint on the current empty line and out of selections and saved content', () => {
  const editor = new Editor({ extensions: getExtensions(), content: '<h1></h1><p></p><p>Body</p>' });
  const hint = () => editor.view.dom.querySelector('[data-placeholder]:not([data-placeholder=""])');
  try {
    const before = editor.getJSON();
    expect(hint()?.getAttribute('data-placeholder')).toBe('Note Title');
    editor.commands.setTextSelection(3);
    expect(hint()?.getAttribute('data-placeholder')).toBe("Type '/' for commands…");
    editor.commands.setTextSelection({ from: 3, to: 6 });
    expect(hint()).toBeNull();
    expect(editor.getJSON()).toEqual(before);

    editor.commands.setTextSelection(3);
    editor.commands.insertContent('First line');
    expect(hint()).toBeNull();
    editor.commands.splitBlock();
    expect(hint()).toBe(editor.view.dom.children[2]);
    editor.commands.setContent('<pre><code></code></pre>');
    editor.commands.setTextSelection(1);
    expect(hint()).toBeNull();
  } finally {
    editor.destroy();
  }
});

it('repairs a margin-click text selection between Library and its divider', () => {
  const editor = new Editor({ extensions: getExtensions(), content: '<h1>Library</h1><hr><p>Body</p>' });
  const gap = editor.state.doc.firstChild!.nodeSize;
  const before = editor.getJSON();
  editor.commands.setTextSelection(gap);
  expect(editor.state.selection).toBeInstanceOf(TextSelection);
  expect(editor.state.selection.$from.parent.inlineContent).toBe(true);
  expect(editor.state.selection.from).toBe(gap - 1);
  expect(editor.getJSON()).toEqual(before);
  editor.destroy();
});
