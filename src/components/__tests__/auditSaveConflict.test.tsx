// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import App from '../../App';
import {Editor as NoteEditor} from '../../editor/Editor';
import type {Editor as TiptapEditor} from '@tiptap/core';
import * as db from '../../lib/db';
import { noteCache } from '../../lib/noteCache';
import { readActiveNoteSnapshot } from '../../lib/storage';
import { titleStore } from '../../lib/titleStore';
import { copyToClipboard } from '../../lib/clipboard';
import { downloadFile } from '../../lib/utils';

const state = vi.hoisted(() => ({ palette: null as any, editor: null as any, search: null as any, live: null as TiptapEditor | null }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}), emit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFocused: () => Promise.resolve(true), onFocusChanged: () => Promise.resolve(() => {}), setFocus: () => Promise.resolve(), listen: () => Promise.resolve(() => {}) }) }));
vi.mock('../../lib/theme', () => ({ initTheme: vi.fn() }));
vi.mock('../../lib/clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }));
vi.mock('../../lib/utils', async (original) => ({ ...await original<typeof import('../../lib/utils')>(), downloadFile: vi.fn() }));
vi.mock('../TitleBar', () => ({ TitleBar: (p: any) => <>
  <button onClick={p.onOpenSaveConflict}>Not saved</button>
  <button data-delete onClick={p.onDeleteNote}>Move to Trash</button>
</> }));
vi.mock('../NoteEditor', () => ({ NoteEditor: (p: any) => { state.editor = p; return p.noteId ? <NoteEditor {...p} onEditorReady={e=>{state.live=e}}/> : null; } }));
vi.mock('../BottomToolbar',()=>({BottomToolbar:()=>null}));
vi.mock('../DocumentTickSlider',()=>({DocumentTickSlider:()=>null}));
vi.mock('../SmoothCaret',()=>({SmoothCaret:()=>null}));
vi.mock('../../editor/FloatingCodeBlockToolbar',()=>({FloatingCodeBlockToolbar:()=>null}));
vi.mock('../WindowResizeHandles', () => ({ WindowResizeHandles: () => null }));
vi.mock('../CommandPalette', () => ({ CommandPalette: (p: any) => { state.palette = p; return <div />; } }));
vi.mock('../SmartSearch', () => ({ SmartSearch: (p: any) => { state.search = p; return null; }, clearCachedRecentSearchResults: vi.fn() }));
vi.mock('../ShortcutsModal', () => ({ ShortcutsModal: () => null }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const version = '2026-01-02T00:00:00Z';
const summary = (id: string) => ({ id, title: id, preview: id, created_at: version, updated_at: version, is_pinned: false });
const doc = (title: string, body = '') => JSON.stringify({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: title }] }, { type: 'paragraph', content: body ? [{ type: 'text', text: body }] : [] }] });

describe('Audit save-conflict recovery regressions', () => {
  let host: HTMLDivElement; let root: Root;
  beforeEach(() => {
    localStorage.clear(); noteCache.clear(); titleStore.reset(); state.palette = null; state.editor = null; state.search = null;
    vi.mocked(copyToClipboard).mockClear(); vi.mocked(downloadFile).mockClear();
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    vi.spyOn(db, 'getRecentNotes').mockResolvedValue([summary('a'), summary('b')]);
    vi.spyOn(db, 'getNote').mockImplementation(async id => ({ ...summary(id), content: doc(id, 'old body') }));
    vi.spyOn(db, 'flushEditorNow').mockResolvedValue(); vi.spyOn(db, 'flushSaveQueue').mockResolvedValue();
    vi.spyOn(db, 'setAlwaysOnTop').mockResolvedValue();
    vi.spyOn(db, 'registerExitFlushHandler').mockReturnValue(undefined); vi.spyOn(db, 'registerPanelHideHandler').mockReturnValue(undefined);
    vi.spyOn(db, 'createNote').mockResolvedValue({ ...summary('copy'), content: doc('') });
    vi.spyOn(db, 'updateNote').mockResolvedValue(version);
    vi.spyOn(db, 'deleteNote').mockResolvedValue();
    window.confirm = vi.fn().mockReturnValue(true);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); noteCache.clear(); localStorage.clear(); });
  const mount = async () => { await act(async () => root.render(<App />)); };
  const click = async (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const select = async (id: string) => act(async () => state.search.onSelectNote(id, summary(id)));
  const append = (text: string) => act(() => { state.live!.commands.insertContentAt(state.live!.state.doc.content.size - 1, text); });
  const discard = async () => act(async () => Array.from(host.querySelectorAll('button'))
    .find(button => button.textContent?.includes('Discard and switch'))!.click());

  it.each([false, true])('autosaves a restored note after switching away and reopening it (last note = %s)', async lastNote => {
    vi.useFakeTimers();
    vi.mocked(db.flushEditorNow).mockRestore();
    const recents = lastNote ? [summary('a')] : [summary('a'), summary('b')];
    vi.mocked(db.getRecentNotes).mockResolvedValue(recents);
    let saved = doc('a', 'original');
    vi.mocked(db.getNote).mockImplementation(async id => ({ ...summary(id), content: id === 'a' ? saved : doc(id) }));
    vi.mocked(db.updateNote).mockImplementation(async (id, _title, content) => {
      if (id === 'a') saved = content;
      return version;
    });
    vi.spyOn(db, 'listTrashedNotes').mockResolvedValue([summary('a')]);
    vi.spyOn(db, 'restoreTrashedNote').mockImplementation(async () => {
      vi.mocked(db.getRecentNotes).mockResolvedValue(recents);
    });
    await mount();
    append(' before trash');
    vi.mocked(db.getRecentNotes).mockResolvedValue(recents.slice(1));
    await click('[data-delete]');
    await click('.move-trash-confirm');
    expect(saved).toContain('before trash');
    expect(state.editor.noteId).toBe(lastNote ? null : 'b');
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', code: 'KeyT', metaKey: true, shiftKey: true })); });
    await click('[aria-label="Restore a"]');
    expect(db.restoreTrashedNote).toHaveBeenCalledWith('a');
    await click('.trash-close');
    await select('a');
    expect(state.live!.getText()).toContain('before trash');
    append(' after restore');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(saved).toContain('after restore');
    expect(readActiveNoteSnapshot()).toMatchObject({ id: 'a', unsaved: false });
    append(' flush on switch');
    await select('b');
    noteCache.delete('a');
    await select('a');
    expect(state.live!.getText()).toContain('after restore flush on switch');
  });

  it('discards a failed draft on switch and saves future edits on the original note', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    vi.mocked(db.updateNote).mockRejectedValueOnce(new Error('Database busy'));
    append(' discarded draft');
    await select('b');
    expect(readActiveNoteSnapshot()?.content).toContain('discarded draft');
    await discard();
    expect(state.editor.noteId).toBe('b');
    expect(readActiveNoteSnapshot()?.id).toBe('b');
    await select('a');
    expect(state.live!.getText()).not.toContain('discarded draft');
    expect(state.live!.getText()).toContain('old body');
    append(' keep this');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(db.updateNote).toHaveBeenCalledTimes(2);
    expect(db.updateNote).toHaveBeenLastCalledWith('a', 'a', expect.stringContaining('old body keep this'), version);
  });

  it('preserves the original draft if the discard destination cannot be loaded', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mount();
    vi.mocked(db.updateNote).mockRejectedValueOnce(new Error('Database busy'));
    append(' still needed');
    await select('b');
    vi.mocked(db.getNote).mockRejectedValueOnce(new Error('Read failed'));
    await discard();
    expect(state.editor.noteId).toBe('a');
    expect(state.live!.getText()).toContain('still needed');
    expect(readActiveNoteSnapshot()).toMatchObject({ id: 'a', unsaved: true, content: expect.stringContaining('still needed') });
    expect(host.querySelector('#conflict-dialog-title')).not.toBeNull();
  });

  it('does not discard newer edits made while the saved copy is loading', async () => {
    vi.useFakeTimers();
    await mount();
    append(' first edit');
    await click('button');
    let finishRead!: (value: db.Note) => void;
    vi.mocked(db.getNote).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    await discard();
    append(' second edit');
    await act(async () => finishRead({ ...summary('a'), content: doc('a', 'old body') }));
    expect(state.live!.getText()).toContain('first edit second edit');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(db.updateNote).toHaveBeenLastCalledWith('a', 'a', expect.stringContaining('first edit second edit'), version);
  });

  it('copies the entire emergency recovery document rather than its preview (B01)', async () => {
    vi.useFakeTimers();
    const body = 'precious paragraph '.repeat(20) + 'END OF UNSAVED CONTENT';
    vi.mocked(db.getNote).mockImplementation(async id => ({ ...summary(id), content: doc(id, body) }));
    await mount();
    await act(async () => host.querySelector('button')!.click());
    const copyButton = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Copy text'))!;
    await act(async () => copyButton.click());
    const copied = vi.mocked(copyToClipboard).mock.calls[0][0];
    expect(copied).toContain(body);
    expect(copied).not.toContain('…');
  });

  it('persists new edits after discarding a failed save from its badge (B02)', async () => {
    vi.useFakeTimers();
    await mount();
    act(() => state.live!.commands.insertContentAt(state.live!.state.doc.content.size - 1, ' DISCARD THIS'));
    await act(async () => host.querySelector('button')!.click());
    const discardButton = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Discard'))!;
    await act(async () => discardButton.click());
    vi.mocked(db.updateNote).mockClear();
    act(() => state.live!.commands.insertContentAt(state.live!.state.doc.content.size - 1, ' NEW EDIT AFTER DISCARD'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(vi.mocked(db.updateNote).mock.calls.some(c => c[2].includes('NEW EDIT AFTER DISCARD'))).toBe(true);
  });
  it('ignores repeated Discard clicks so a late response cannot erase new edits', async () => {
    vi.useFakeTimers(); await mount();
    let resolveFirst!: (value: any) => void;
    let resolveSecond: ((value: any) => void) | undefined;
    vi.mocked(db.getNote).mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));
    await act(async () => host.querySelector('button')!.click());
    const button = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('Discard'))!;
    await act(async () => { button.click(); button.click(); });
    await act(async () => resolveFirst({ ...summary('a'), content: doc('a', 'old body') }));
    act(() => state.live!.commands.insertContentAt(state.live!.state.doc.content.size - 1, ' NEW PRECIOUS TEXT'));
    await act(async () => resolveSecond?.({ ...summary('a'), content: doc('a', 'old body') }));
    expect(state.live!.getText()).toContain('NEW PRECIOUS TEXT');
    vi.mocked(db.updateNote).mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(vi.mocked(db.updateNote).mock.calls.some(call => call[2].includes('NEW PRECIOUS TEXT'))).toBe(true);
  });


  it("reads a cold note only once and rejects stale metadata after a save", async () => {
    vi.useFakeTimers(); await mount();
    vi.mocked(db.getNote).mockClear();
    await select("b");
    expect(db.getNote).toHaveBeenCalledTimes(1);
    const revision = "2026-03-01T00:00:00Z";
    vi.mocked(db.updateNote).mockResolvedValueOnce(revision);
    append(" LatestSaved");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(db.updateNote).toHaveBeenCalledWith("b","b",expect.stringContaining("LatestSaved"),version);
    await act(async () => state.editor.onDocumentLoaded({ ...summary("b"), title:"stale" }));
    expect(noteCache.peek("b")).toMatchObject({ content:expect.stringContaining("LatestSaved"), baseUpdatedAt:revision });
    expect(readActiveNoteSnapshot()?.content).toContain("LatestSaved");
    expect(state.editor.noteTitle).toBe("b");
  });

  it("recovers a competing edit separately without retrying against the original", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(db.updateNote).mockRejectedValueOnce(new Error("NOTE_REVISION_CONFLICT"));
    await mount();
    append(" local edit");
    await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
    const calls = vi.mocked(db.updateNote).mock.calls;
    expect(calls.filter(([id]) => id === "a")).toHaveLength(1);
    expect(calls.find(([id]) => id === "copy")?.[2]).toContain("local edit");
    expect(state.editor.noteId).toBe("copy");
    expect(state.live!.getText()).toContain("local edit");
  });
});
