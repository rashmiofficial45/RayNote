// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { undoDepth } from '@tiptap/pm/history';
import StarterKit from '@tiptap/starter-kit';
import { SearchExtension } from '../searchExtension';
let editor: Editor;
afterEach(() => editor?.destroy());
function setup(html: string) { editor = new Editor({extensions: [StarterKit, SearchExtension], content: html}); return editor; }
describe('Search and replacement regressions', () => {
  it('replaces without dispatching a mismatched nested transaction and treats text literally', () => {
    setup('<p>cat cat</p>'); editor.commands.setSearchTerm('cat');
    expect(() => editor.commands.replaceCurrentResult('<b>dog</b>')).not.toThrow();
    expect(editor.getText()).toBe('<b>dog</b> cat');
  });
  it('replaces all non-overlapping occurrences', () => {
    setup('<p>aaaaa</p>'); editor.commands.setSearchTerm('aa');
    expect(() => editor.commands.replaceAllResults('b')).not.toThrow();
    expect(editor.getText()).toBe('bba');
  });
  it('refreshes match positions synchronously before replace after typing', () => {
    setup('<p>cat dog</p>'); editor.commands.setSearchTerm('dog');
    editor.commands.insertContentAt(1, 'new ');
    editor.commands.replaceCurrentResult('fox');
    expect(editor.getText()).toBe('new cat fox');
  });
  it('finds a phrase spanning mark boundaries', () => {
    setup('<p>hello <strong>world</strong></p>'); editor.commands.setSearchTerm('hello world');
    expect((editor.storage as any).search.results).toHaveLength(1);
    editor.commands.replaceAllResults('goodbye');
    expect(editor.getText()).toBe('goodbye');
  });
  it('replaces visible prose and ordinary code without touching Mermaid source', () => {
    setup('<p>Active</p><pre><code class="language-text">Active</code></pre><pre><code class="language-mermaid">stateDiagram-v2\n[*] --> Active</code></pre>');
    const diagram = editor.state.doc.lastChild!;
    expect(diagram.attrs.language).toBe('mermaid');
    editor.commands.setSearchTerm('Active');
    expect((editor.storage as any).search.results).toHaveLength(2);
    expect(editor.commands.replaceAllResults('Ready')).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toBe('Ready');
    expect(editor.state.doc.child(1).textContent).toBe('Ready');
    expect(editor.state.doc.child(2).eq(diagram)).toBe(true);

    editor.commands.setSearchTerm('stateDiagram-v2');
    expect(editor.commands.replaceCurrentResult('broken')).toBe(false);
    expect(editor.state.doc.child(2).eq(diagram)).toBe(true);
  });
  it('does not mutate search state or document when checking can()', () => {
    setup('<p>cat cat</p>'); editor.commands.setSearchTerm('cat');
    const before = JSON.stringify((editor.storage as any).search);
    editor.can().nextSearchResult(); editor.can().replaceAllResults('dog'); editor.can().setSearchTerm('dog');
    expect(JSON.stringify((editor.storage as any).search)).toBe(before);
    expect(editor.getText()).toBe('cat cat');
  });
});

describe('Atomic Replace All', () => {
  it.each(['', '<tag>$&', 'cats'])('preserves structure, marks and undo for replacement %j', replacement => {
    setup('<h1>cat</h1><blockquote><p><strong>cat</strong> / <em>unchanged</em> / cat</p></blockquote>' +
      '<ul><li><p>ca<strong>t rest</strong></p></li><li><p>cat<br>cat</p></li></ul>' +
      '<pre><code class="language-mermaid">cat</code></pre><p>cat</p>');
    const original = editor.state.doc;
    editor.commands.setSearchTerm('cat');
    // Compare against the original per-match transaction on the same immutable document.
    const expected = editor.state.tr;
    const matches = (editor.storage as any).search.results;
    for (const hit of [...matches].reverse()) expected.insertText(replacement, hit.from, hit.to);
    editor.commands.replaceAllResults(replacement);
    expect(editor.state.doc.eq(expected.doc)).toBe(true);
    expect(() => editor.state.doc.check()).not.toThrow();
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.eq(original)).toBe(true);
    expect(editor.commands.redo()).toBe(true);
    expect(editor.state.doc.eq(expected.doc)).toBe(true);
  });

  it.each(['dog', '', 'canine'])('collapses Replace All at the active hit after replacing with %j', replacement => {
    setup('<p>cat</p><h1>middle</h1><p>cat</p><p>cat</p>');
    editor.commands.setSearchTerm('cat');
    editor.commands.nextSearchResult();
    const second = editor.state.selection.from;
    const caret = second + (replacement.length - 3) + replacement.length;
    editor.commands.replaceAllResults(replacement);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(caret);
    editor.commands.undo();
    expect(editor.state.selection.from).toBe(second);
    editor.commands.redo();
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(caret);
    editor.commands.clearSearch();
    editor.commands.insertContent('!');
    expect(editor.state.doc.child(1).textContent).toBe('middle');
    expect(editor.state.doc.child(2).textContent).toBe(replacement + '!');
  });

  it('maps decorations over unchanged headings and links through Replace All, undo and redo', () => {
    setup('<p>cat</p><h2><a href="https://example.test">unchanged</a></h2><p>cat</p>');
    const heading = editor.state.doc.child(1);
    const from = editor.state.doc.child(0).nodeSize + 1;
    let decorations = DecorationSet.create(editor.state.doc, [
      Decoration.inline(from, from + heading.content.size, { class: 'probe' }),
    ]);
    editor.on('transaction', ({ transaction }) => {
      decorations = decorations.map(transaction.mapping, transaction.doc);
    });
    const check = (offset: number) => {
      expect(editor.state.doc.child(1).eq(heading)).toBe(true);
      const [decoration] = decorations.find();
      expect(decoration?.from).toBe(from + offset);
      expect(decoration?.to).toBe(from + offset + heading.content.size);
      expect(editor.view.dom.querySelector('h2 a')?.textContent).toBe('unchanged');
    };
    editor.commands.setSearchTerm('cat');
    editor.commands.replaceAllResults('kitten');
    check(3);
    editor.commands.undo();
    check(0);
    editor.commands.redo();
    check(3);
  });

  it('undoes a rapid edit, Replace All and the preceding typing separately', () => {
    setup('<p>cat x cat</p>');
    editor.commands.insertContentAt(5, 'my-');
    editor.commands.setSearchTerm('cat');
    editor.commands.replaceAllResults('dog');
    editor.commands.clearSearch();
    editor.commands.insertContent('!');
    expect(undoDepth(editor.state)).toBe(3);
    editor.commands.undo();
    expect(editor.getText()).toBe('dog my-x dog');
    editor.commands.undo();
    expect(editor.getText()).toBe('cat my-x cat');
    editor.commands.undo();
    expect(editor.getText()).toBe('cat x cat');
  });

  it('uses one history step for thousands of matches', () => {
    setup('<p>' + 'cat '.repeat(2000) + '</p>');
    editor.commands.setSearchTerm('cat');
    let steps = 0;
    editor.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) steps += transaction.steps.length;
    });
    editor.commands.replaceAllResults('fox');
    expect(steps).toBe(1);
    expect(editor.getText().trim()).toBe('fox '.repeat(2000).trim());
  });

  it('advances to the next original match when replacing identical text, then wraps', () => {
    setup('<p>cat cat</p>');
    editor.commands.setSearchTerm('cat');
    editor.commands.replaceCurrentResult('cat');
    expect(editor.state.selection.from).toBe(5);
    editor.commands.replaceCurrentResult('cat');
    expect(editor.state.selection.from).toBe(1);
  });

  it('keeps the adjacent next match after deleting one', () => {
    setup('<p>catcat cat</p>');
    editor.commands.setSearchTerm('cat');
    editor.commands.replaceCurrentResult('');
    expect(editor.state.selection.from).toBe(1);
    editor.commands.replaceCurrentResult('dog');
    expect(editor.getText()).toBe('dog cat');
  });
});
