// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Editor as TiptapEditor } from '@tiptap/core';
import { Editor } from '../Editor';
import { noteCache } from '../../lib/noteCache';
import { invoke } from '@tauri-apps/api/core';
import { discardEditorNote, getEditorNoteId, handoffEditorRecovery } from '../../lib/db';
import { readActiveNoteSnapshot } from '../../lib/storage';
import { preloadLanguagesForContent } from '../extensions';
vi.mock('../extensions', async importOriginal => {
  const actual = await importOriginal<typeof import('../extensions')>();
  return {...actual, preloadLanguagesForContent: vi.fn(actual.preloadLanguagesForContent)};
});
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn().mockResolvedValue(undefined), listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onFocusChanged: vi.fn().mockResolvedValue(() => {}), listen: vi.fn().mockResolvedValue(() => {}) }) }));
const doc = (text: string) => JSON.stringify({type: 'doc', content: [{type: 'heading', attrs: {level: 1}, content: [{type: 'text', text}]}]});
let root: Root;
let host: HTMLDivElement;
let editor: TiptapEditor;
const render = async (id: string) => { await act(async () => { root.render(<Editor noteId={id} noteTitle={id} onUpdate={vi.fn().mockResolvedValue('2026-11-02')} onEditorReady={e => { editor = e; }} />); await Promise.resolve(); }); };
beforeEach(() => {
  vi.useFakeTimers(); noteCache.clear(); localStorage.clear();
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.mocked(preloadLanguagesForContent).mockReset().mockResolvedValue(undefined);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });
describe('Asynchronous editor document guards', () => {
  it('publishes the first character count when a cold note opens', async () => {
    let resolveNote!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation(command => command === 'get_note'
      ? new Promise(resolve => { resolveNote = resolve; })
      : Promise.resolve(undefined));

    await render('note-a');
    expect(host.querySelector('.editor-char-count')).toBeNull();

    await act(async () => {
      resolveNote({ id: 'note-a', content: doc('Ready to type'), updated_at: '2026-01-01' });
    });
    expect(editor.getText()).toBe('Ready to type');
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('13 characters');
  });

  it('only shows the selected note’s count while switching between short and long notes', async () => {
    const short = 'Short';
    const long = 'x'.repeat(200_598);
    const textById = { 'note-a': short, 'note-b': long };
    for (const [id, text] of Object.entries(textById)) {
      noteCache.set(id, doc(text), '2026-01-01', id);
    }
    vi.mocked(invoke).mockImplementation((command, args) => {
      const id = (args as { id: keyof typeof textById } | undefined)?.id;
      return Promise.resolve(command === 'get_note' && id
        ? { id, content: doc(textById[id]), updated_at: '2026-01-01' }
        : undefined);
    });

    await render('note-a');
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('5 characters');

    let finishLanguages!: () => void;
    vi.mocked(preloadLanguagesForContent).mockImplementationOnce(() => new Promise<void>(resolve => {
      finishLanguages = resolve;
    }));
    await render('note-b');
    expect(editor.getText()).toBe(short);
    expect(host.querySelector('.editor-char-count')).toBeNull();

    await act(async () => finishLanguages());
    expect(editor.state.doc.textContent.length).toBe(long.length);
    expect(host.querySelector('.editor-char-count')?.textContent).toBe(`${long.length.toLocaleString()} characters`);

    await render('note-a');
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('5 characters');
  });

  it('updates the count when SQLite replaces cached content for the same note', async () => {
    let resolveNote!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation(command => command === 'get_note'
      ? new Promise(resolve => { resolveNote = resolve; })
      : Promise.resolve(undefined));
    noteCache.set('note-a', doc('Cached'), '2026-01-01', 'Cached');

    await render('note-a');
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('6 characters');

    await act(async () => {
      resolveNote({ id: 'note-a', content: doc('New database content'), updated_at: '2026-01-02' });
    });
    expect(editor.getText()).toBe('New database content');
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('20 characters');
  });

  it('keeps the character count when recovery transfers a live document to another note ID', async () => {
    noteCache.set('note-a', doc('Live content'), '2026-01-01', 'Live content');
    vi.mocked(invoke).mockImplementation(command => Promise.resolve(command === 'get_note'
      ? { id: 'note-a', content: doc('Live content'), updated_at: '2026-01-01' }
      : undefined));
    await render('note-a');
    const liveDocument = editor.state.doc;

    act(() => expect(handoffEditorRecovery('note-a', 'recovered', JSON.stringify(editor.getJSON()), 'Recovered')).toBe(true));
    await render('recovered');
    expect(editor.state.doc).toBe(liveDocument);
    expect(host.querySelector('.editor-char-count')?.textContent).toBe('12 characters');
  });

  it('focuses a cold note as soon as it is ready and restores the current caret on refocus', async () => {
    let resolve!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation(command => command === 'get_note' ? new Promise(r => { resolve = r; }) : Promise.resolve(undefined));
    await render('note-a');
    expect(editor.isEditable).toBe(false);

    await act(async () => {
      resolve({ id: 'note-a', content: doc('Ready to type'), updated_at: '2026-01-01' });
      await vi.advanceTimersByTimeAsync(17);
    });
    expect(editor.isEditable).toBe(true);
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);

    act(() => {
      editor.commands.setTextSelection(3);
      editor.view.dom.blur();
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(17); });
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(3);
  });

  it('retains edits typed after cached document appears while SQLite revalidation is pending', async () => {
    let resolve!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation((command) => command === 'get_note' ? new Promise(r => { resolve = r; }) : Promise.resolve(undefined));
    noteCache.set('note-a', doc('Cached title'), '2026-01-01', 'Cached title');
    await render('note-a');
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    act(() => { editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' local edit'); });
    expect(editor.getText()).toContain('local edit');
    await act(async () => { resolve({ id: 'note-a', content: doc('Older database content'), updated_at: '2026-01-02' }); await Promise.resolve(); });
    expect(editor.getText()).toContain('local edit');
  });

  it('observes native boundary scroll events without writing a second scroll limit', async () => {
    noteCache.set('note-a', doc('Cached title'), '2026-01-01', 'Cached title');
    const callbacks: ResizeObserverCallback[] = [];
    class ResizeProbe {
      constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeProbe);
    try {
      await render('note-a');
      await act(async () => { await vi.advanceTimersByTimeAsync(25); });
      const scroll = host.querySelector<HTMLElement>('[data-scroll-container]')!;
      for (const callback of [...callbacks]) {
        callback([], new ResizeProbe(() => {}));
      }
      const scrollWrite = vi.spyOn(scroll, 'scrollTop', 'set');
      scroll.scrollTop = 1000;
      scrollWrite.mockClear();
      for (let i = 0; i < 6; i++) scroll.dispatchEvent(new Event('scroll'));
      expect(scrollWrite).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the live scroll and rendered document when a database refresh only changes metadata', async () => {
    let resolve!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation(command => command === 'get_note' ? new Promise(r => { resolve = r; }) : Promise.resolve(undefined));
    const content = doc('Cached title');
    noteCache.set('note-a', content, '2026-01-01', 'Cached title', 10);
    await render('note-a');
    await act(async () => { await vi.advanceTimersByTimeAsync(25); });
    const scroll = host.querySelector<HTMLElement>('[data-scroll-container]')!;
    scroll.scrollTop = 230;
    const shownDoc = editor.state.doc;
    await act(async () => {
      resolve({ id: 'note-a', content, updated_at: '2026-01-02' });
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(editor.state.doc).toBe(shownDoc);
    expect(scroll.scrollTop).toBe(230);
    expect(noteCache.get('note-a')).toMatchObject({ baseUpdatedAt: '2026-01-02', scrollTop: 230 });
  });

  it('retains edits made while a revalidation response is loading code languages', async () => {
    let resolveNote!: (note: unknown) => void;
    vi.mocked(invoke).mockImplementation(command => command === 'get_note' ? new Promise(r => { resolveNote = r; }) : Promise.resolve(undefined));
    noteCache.set('note-a', doc('Cached title'), '2026-01-01', 'Cached title');
    await render('note-a');
    let finishLanguages!: () => void;
    vi.mocked(preloadLanguagesForContent).mockImplementationOnce(() => new Promise<void>(resolve => { finishLanguages = resolve; }));
    await act(async () => { resolveNote({id: 'note-a', content: doc('Older database content'), updated_at: '2026-01-02'}); await Promise.resolve(); });
    act(() => { editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' new edit'); });
    await act(async () => { finishLanguages(); await Promise.resolve(); });
    expect(editor.getText()).toContain('new edit');
    expect(noteCache.get('note-a')?.content).not.toContain('Older database content');
  });

  it('does not save or recover a deliberately discarded note during debounce or unmount', async () => {
    const onUpdate = vi.fn().mockResolvedValue('2026-11-02');
    noteCache.set('note-a', doc('Cached title'), '2026-01-01', 'Cached title');
    await act(async () => { root.render(<Editor noteId="note-a" noteTitle="a" onUpdate={onUpdate} onEditorReady={e => {editor = e;}} />); });
    act(() => { editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' edit'); });
    act(() => discardEditorNote('note-a'));
    await act(async () => { root.render(<Editor noteId="note-a" noteTitle="a" onUpdate={onUpdate} />); });
    expect(getEditorNoteId()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('does not erase the newly recovered note snapshot when orphan recovery resolves', async () => {
    noteCache.set('orphan', doc('Unsaved orphan'), '2026-01-01', 'Unsaved orphan', 0, true);
    const recover = vi.fn().mockImplementation(async () => {
      localStorage.setItem('notefast_active_note_id', 'recovered');
      localStorage.setItem('notefast_active_note_content', doc('Recovered text'));
    });
    await act(async () => { root.render(<Editor noteId="orphan" noteTitle="orphan" onUpdate={vi.fn()} onRecoverOrphan={recover} />); });
    expect(recover).toHaveBeenCalled();
    expect(localStorage.getItem('notefast_active_note_id')).toBe('recovered');
    expect(localStorage.getItem('notefast_active_note_content')).toContain('Recovered text');
  });

  it('honors synchronous discard before the last-note editor unmounts', async () => {
    const onUpdate = vi.fn().mockResolvedValue('2026-11-02');
    noteCache.set('note-a', doc('Cached title'), '2026-01-01', 'Cached title');
    await act(async () => { root.render(<Editor noteId="note-a" noteTitle="a" onUpdate={onUpdate} onEditorReady={e => {editor = e;}} />); });
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' edit');
      discardEditorNote('note-a');
      root.render(null);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('persists dirty source recovery before a pending save and preserves it across rejected switching', async () => {
    const contents = {a: doc('Source'), b: doc('Target')};
    for (const [id, content] of Object.entries(contents)) noteCache.set(id, content, '2026-01-01', id);
    vi.mocked(invoke).mockImplementation((command, args: any) => Promise.resolve(command === 'get_note' ? {id: args.id, content: contents[args.id as keyof typeof contents], updated_at: '2026-01-01'} : undefined));
    let rejectSave!: (error: Error) => void;
    const onUpdate = vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {rejectSave = reject;}));
    const draw = async (id: string) => { await act(async () => root.render(<Editor noteId={id} noteTitle={id} onUpdate={onUpdate} onEditorReady={e => {editor = e;}} />)); };
    await draw('a');
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' unsaved text'));
    await act(async () => {await vi.advanceTimersByTimeAsync(350);});
    expect(readActiveNoteSnapshot()).toMatchObject({id: 'a', unsaved: true});
    expect(readActiveNoteSnapshot()?.content).toContain('unsaved text');
    noteCache.persistActiveToLocalStorage('b', contents.b, '2026-01-01', false);
    expect(readActiveNoteSnapshot()?.id).toBe('a');
    await draw('b');
    await act(async () => {rejectSave(new Error('Write failed')); await Promise.resolve();});
    expect(readActiveNoteSnapshot()?.content).toContain('unsaved text');
    expect(readActiveNoteSnapshot()).toMatchObject({id: 'a', unsaved: true});
  });

  it('publishes target recovery after the outgoing save and target document load finish', async () => {
    const contents = {a: doc('Source'), b: doc('Target')};
    for (const [id, content] of Object.entries(contents)) noteCache.set(id, content, '2026-01-01', id);
    vi.mocked(invoke).mockImplementation((command, args: any) => Promise.resolve(command === 'get_note' ? {id: args.id, content: contents[args.id as keyof typeof contents], updated_at: '2026-01-01'} : undefined));
    let resolveSave!: (updatedAt: string) => void;
    const onUpdate = vi.fn().mockImplementation(() => new Promise(resolve => {resolveSave = resolve;}));
    const draw = async (id: string) => { await act(async () => root.render(<Editor noteId={id} noteTitle={id} onUpdate={onUpdate} onEditorReady={e => {editor = e;}} />)); };
    await draw('a');
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' saved text'));
    await act(async () => {await vi.advanceTimersByTimeAsync(350);});
    noteCache.persistActiveToLocalStorage('b', contents.b, '2026-01-01', false);
    await draw('b');
    await act(async () => {resolveSave('2026-01-02'); await Promise.resolve();});
    expect(editor.getText()).toBe('Target');
    expect(readActiveNoteSnapshot()).toMatchObject({id: 'b', content: contents.b, unsaved: false});
  });

  it('keeps newer edits in recovery while the follow-up save is pending', async () => {
    const content = doc('Source');
    noteCache.set('a', content, '2026-01-01', 'Source');
    vi.mocked(invoke).mockImplementation(command => Promise.resolve(command === 'get_note' ? {id: 'a', content, updated_at: '2026-01-01'} : undefined));
    const finishes: Array<(updatedAt: string) => void> = [];
    const onUpdate = vi.fn().mockImplementation(() => new Promise(resolve => {finishes.push(resolve);}));
    await act(async () => root.render(<Editor noteId="a" noteTitle="a" onUpdate={onUpdate} onEditorReady={e => {editor = e;}} />));
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' first'));
    await act(async () => {await vi.advanceTimersByTimeAsync(350);});
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' newest'));
    await act(async () => {finishes[0]('2026-01-02'); await Promise.resolve();});
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(readActiveNoteSnapshot()).toMatchObject({id: 'a', unsaved: true});
    expect(readActiveNoteSnapshot()?.content).toContain('first newest');
    await act(async () => {finishes[1]('2026-01-03'); await Promise.resolve();});
    expect(readActiveNoteSnapshot()).toMatchObject({id: 'a', unsaved: false});
    expect(readActiveNoteSnapshot()?.content).toContain('first newest');
  });

  it('does not paste an asynchronously read file into another note after switching', async () => {
    noteCache.set('note-a', doc('First'), '2026-01-01', 'First');
    noteCache.set('note-b', doc('Second'), '2026-01-01', 'Second');
    await render('note-a');
    let finish!: (text: string) => void;
    const file = {name: 'pasted.md', type: 'text/markdown', text: () => new Promise<string>(resolve => { finish = resolve; })};
    const event = {clipboardData: {files: [file]}, preventDefault: vi.fn()} as any;
    act(() => { editor.view.someProp('handlePaste', f => f(editor.view, event, null as any)); });
    await render('note-b');
    await act(async () => { finish('# Wrong note content'); await Promise.resolve(); });
    expect(editor.getText()).toBe('Second');
  });
});

describe('File clipboard guards', () => {
  const paste = (file: Pick<File, 'name' | 'type' | 'text'>) => {
    const event = { clipboardData: { files: [file] }, preventDefault: vi.fn() } as unknown as ClipboardEvent;
    editor.view.someProp('handlePaste', handler => handler(editor.view, event, null as never));
  };

  it('pastes .txt literally without replacing an image-only note', async () => {
    const initial = JSON.stringify({ type: 'doc', content: [{ type: 'image', attrs: { src: 'data:image/png;base64,iVBORw==' } }] });
    noteCache.set('a', initial, '2026-01-01', 'Image');
    await render('a');
    await act(async () => paste(new File(['Sample <draft> **text**'], 'file.TXT')));
    expect(editor.getJSON().content?.[0].type).toBe('image');
    expect(editor.getText()).toContain('Sample <draft> **text**');
  });

  it('ignores a delayed file after moving the caret in the same note', async () => {
    noteCache.set('a', doc('original'), '2026-01-01', 'original');
    await render('a');
    let finish!: (value: string) => void;
    act(() => {
      editor.commands.setTextSelection(2);
      paste({ name: 'file.txt', type: 'text/plain', text: () => new Promise(resolve => { finish = resolve; }) });
      editor.commands.setTextSelection(3);
    });
    await act(async () => finish('unwanted'));
    expect(editor.getText()).toBe('original');
  });

  it('does not read clipboard image bytes in a locked note', async () => {
    noteCache.set('a', doc('original'), '2026-01-01', 'original');
    await render('a');
    const read = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    act(() => {
      editor.setEditable(false);
      paste(new File(['png'], 'cover.png', { type: 'image/png' }));
    });
    expect(read).not.toHaveBeenCalled();
  });
});
