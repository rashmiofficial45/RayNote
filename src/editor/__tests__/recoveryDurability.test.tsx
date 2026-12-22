// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Editor as TiptapEditor } from '@tiptap/core';
import { Editor } from '../Editor';
import { noteCache } from '../../lib/noteCache';
import { invoke } from '@tauri-apps/api/core';
import { flushEditorNow } from '../../lib/db';
import { readActiveNoteSnapshot } from '../../lib/storage';
import { preloadLanguagesForContent } from '../extensions';

vi.mock('../extensions', async importOriginal => {
  const actual = await importOriginal<typeof import('../extensions')>();
  return { ...actual, preloadLanguagesForContent: vi.fn(actual.preloadLanguagesForContent) };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn().mockResolvedValue(undefined), listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onFocusChanged: vi.fn().mockResolvedValue(() => {}), listen: vi.fn().mockResolvedValue(() => {}) }) }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const doc = (text: string) => JSON.stringify({ type: 'doc', content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text }] }] });
const version = '2026-11-01T00:00:00Z';
let root: Root;
let host: HTMLDivElement;
let editor: TiptapEditor;

beforeEach(() => {
  vi.useFakeTimers(); noteCache.clear(); localStorage.clear();
  vi.mocked(invoke).mockReset().mockResolvedValue(null);
  vi.mocked(preloadLanguagesForContent).mockReset().mockResolvedValue(undefined);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); noteCache.clear(); localStorage.clear(); });

describe('Recovery durability and document ownership', () => {
  it.each(['0', 'false', 'null', '"quoted text"', '{"answer":42}', '[1,2]'])(
    'keeps JSON-like legacy plain text %s visible and editable', async raw => {
      const update = vi.fn().mockResolvedValue('v2');
      vi.mocked(invoke).mockResolvedValue({ id: 'a', content: raw, updated_at: version });
      await act(async () => root.render(<Editor noteId="a" onUpdate={update} onEditorReady={e => { editor = e; }} />));
      expect(editor.getText()).toBe(raw);
      expect(update).not.toHaveBeenCalled();
      act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' edited'));
      await act(async () => { await flushEditorNow(); });
      expect(JSON.parse(update.mock.calls[0][1]).content[0].content[0].text).toBe(raw + ' edited');
    }
  );

  it('commits a restored dirty snapshot without requiring another edit (B01)', async () => {
    const update = vi.fn().mockResolvedValue('2026-11-03T00:00:00Z');
    noteCache.set('a', doc('Recovered draft'), version, 'Recovered draft', 0, true);
    vi.mocked(invoke).mockImplementation(command => Promise.resolve(command === 'get_note' ? { id: 'a', content: doc('Old database draft'), updated_at: version } : undefined));
    await act(async () => root.render(<Editor noteId="a" noteTitle="Recovered draft" onUpdate={update} onEditorReady={e => { editor = e; }} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(editor.getText()).toBe('Recovered draft');
    expect(update).toHaveBeenCalledWith('a', expect.stringContaining('Recovered draft'), 'Recovered draft', 'Recovered draft');
    expect(readActiveNoteSnapshot()).toMatchObject({ id: 'a', unsaved: false });
  });

  it.each(['reject', 'missing'] as const)('never assigns source content to an unloaded target after a %s response (B02)', async failure => {
    const update = vi.fn().mockResolvedValue('2026-11-03T00:00:00Z');
    const draw = async (id: string) => act(async () => root.render(<Editor noteId={id} noteTitle={id} onUpdate={update} onEditorReady={e => { editor = e; }} />));
    noteCache.set('a', doc('Source document A'), version, 'Source document A');
    vi.mocked(invoke).mockImplementation((command, args: any) => {
      if (command !== 'get_note') return Promise.resolve(undefined);
      if (args.id === 'a') return Promise.resolve({ id: 'a', content: doc('Source document A'), updated_at: version });
      return failure === 'reject' ? Promise.reject(new Error('Database temporarily unavailable')) : Promise.resolve(null);
    });
    await draw('a'); await draw('b');
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' new edit'));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(update.mock.calls.some(([id, content]) => id === 'b' && content.includes('Source document A'))).toBe(false);
  });

  it('keeps source cache and persistent recovery if orphan replacement fails (B03)', async () => {
    noteCache.set('orphan', doc('Precious draft'), version, 'Precious draft', 0, true);
    noteCache.persistActiveToLocalStorage('orphan', doc('Precious draft'), version, true);
    const recover = vi.fn().mockRejectedValue(new Error('Disk full'));
    await act(async () => root.render(<Editor noteId="orphan" noteTitle="Precious draft" onUpdate={vi.fn()} onRecoverOrphan={recover} />));
    expect(recover).toHaveBeenCalled();
    expect(noteCache.peek('orphan')?.content).toBe(doc('Precious draft'));
    expect(readActiveNoteSnapshot()).toMatchObject({ id: 'orphan', content: doc('Precious draft'), unsaved: true });
  });

  it('reports a failed explicit flush to lifecycle callers (B07)', async () => {
    noteCache.set('a', doc('Source'), version, 'Source');
    vi.mocked(invoke).mockResolvedValue({ id: 'a', content: doc('Source'), updated_at: version });
    const update = vi.fn().mockRejectedValue(new Error('Disk write failed'));
    await act(async () => root.render(<Editor noteId="a" onUpdate={update} onEditorReady={e => { editor = e; }} />));
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' unsaved'));
    await act(async () => { await expect(flushEditorNow()).rejects.toThrow('Disk write failed'); });
    expect(readActiveNoteSnapshot()).toMatchObject({ id: 'a', unsaved: true });
  });

  it('does not let canceled switch completion unlock a newer pending switch', async () => {
    for (const id of ['a', 'b', 'c']) noteCache.set(id, doc(id), version, id);
    vi.mocked(invoke).mockImplementation((_command, args: any) => Promise.resolve({ id: args.id, content: doc(args.id), updated_at: version }));
    const update = vi.fn().mockResolvedValue(version);
    const draw = async (id: string) => act(async () => root.render(<Editor noteId={id} onUpdate={update} onEditorReady={e => { editor = e; }} />));
    await draw('a');
    let finishB!: () => void; let finishC!: () => void;
    vi.mocked(preloadLanguagesForContent).mockImplementation(content => {
      if (content === doc('b')) return new Promise<void>(resolve => { finishB = resolve; });
      if (content === doc('c')) return new Promise<void>(resolve => { finishC = resolve; });
      return Promise.resolve();
    });
    await draw('b'); await draw('c');
    await act(async () => { finishB(); await Promise.resolve(); });
    expect(editor.isEditable).toBe(false);
    await act(async () => { finishC(); await Promise.resolve(); });
    expect(editor.getText()).toBe('c'); expect(editor.isEditable).toBe(true);
  });

  it('preserves edits made while orphan recovery is in flight (R01)', async () => {
    const update = vi.fn().mockResolvedValue('2026-11-03T00:00:00Z');
    noteCache.set('orphan', doc('Original text'), version, 'Original text', 0, true);
    noteCache.persistActiveToLocalStorage('orphan', doc('Original text'), version, true);

    let resolveRecovery!: (newId: string) => void;
    const recover = vi.fn().mockImplementation(() => new Promise<string>(resolve => {
      resolveRecovery = resolve;
    }));

    await act(async () => root.render(
      <Editor
        noteId="orphan"
        noteTitle="Original text"
        onUpdate={update}
        onRecoverOrphan={recover}
        onEditorReady={e => { editor = e; }}
      />
    ));

    expect(recover).toHaveBeenCalledWith(doc('Original text'), 'orphan');

    // User types newer text while recovery is still pending!
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' + newer typing'));

    // Now recovery completes with new note ID 'recovered-123'
    await act(async () => {
      resolveRecovery('recovered-123');
      await Promise.resolve();
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(600); });

    // The newer edits must be persisted under 'recovered-123', never discarded!
    expect(update).toHaveBeenCalledWith('recovered-123', expect.stringContaining('+ newer typing'), expect.any(String), expect.stringContaining('+ newer typing'));
    expect(editor.getText()).toContain('+ newer typing');
  });
});

describe('Retry and recovery journal', () => {
  async function open(update: () => Promise<string>) {
    noteCache.set('a', doc('Original'), version, 'Original');
    vi.mocked(invoke).mockResolvedValue({ id: 'a', content: doc('Original'), updated_at: version });
    await act(async () => root.render(<Editor noteId="a" onUpdate={update} onEditorReady={e => { editor = e; }} />));
    act(() => editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' edited'));
  }
  it('checkpoints new typing on blur before an earlier slow write returns', async () => {
    let finish!: (updatedAt: string) => void;
    const update = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValue('v3');
    await open(update);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' before hiding');
      window.dispatchEvent(new Event('blur'));
    });
    const interrupted = readActiveNoteSnapshot();
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => { finish('v2'); await flushEditorNow(); });
    expect(interrupted).toMatchObject({
      id: 'a', content: expect.stringContaining('edited before hiding'), unsaved: true, baseUpdatedAt: version,
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(readActiveNoteSnapshot()).toMatchObject({ unsaved: false, baseUpdatedAt: 'v3' });
  });
  it('retries a single failed save while idle and retires the dirty draft only after success', async () => {
    const update = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('v2');
    await open(update);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(readActiveNoteSnapshot()?.unsaved).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(update).toHaveBeenCalledTimes(2);
    expect(readActiveNoteSnapshot()).toMatchObject({ unsaved: false, baseUpdatedAt: 'v2' });
    expect(readActiveNoteSnapshot()?.content).toContain('edited');
  });
  it('stages a new image edit immediately after a fifth failing write without a concurrent save', async () => {
    const update = vi.fn();
    for (let n = 0; n < 4; n++) update.mockRejectedValueOnce(new Error('busy'));
    let fail!: (error: Error) => void;
    update.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue('saved');
    await open(update);
    for (let n = 0; n < 4; n++) {
      await act(async () => { await expect(flushEditorNow()).rejects.toThrow('busy'); });
    }
    let pending!: Promise<void>;
    const src = 'data:image/png;base64,' + 'A'.repeat(300_000);
    const serialize = vi.spyOn(editor, 'getJSON');
    act(() => {
      pending = flushEditorNow();
      editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'image', attrs: { src } });
      serialize.mockClear();
      window.dispatchEvent(new Event('blur'));
    });
    expect(update).toHaveBeenCalledTimes(5);
    const serializationsDuringBlur = serialize.mock.calls.length;
    await act(async () => { fail(new Error('busy')); await pending; });
    expect(serializationsDuringBlur).toBe(0);
    expect(update).toHaveBeenCalledTimes(6);
    expect(update.mock.calls[5][4]).toBe(true);
    expect(update.mock.calls[5][1].includes(src)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(update).toHaveBeenCalledTimes(6);
  });
  it('retries the live document and preserves undo after a failed save', async () => {
    const update = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue('v2');
    await open(update);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    act(() => editor.commands.undo());
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1][1]).not.toContain('edited');
    expect(readActiveNoteSnapshot()?.unsaved).toBe(false);
  });
  it('requests native staging on quota failure and never retries an unresolved revision blindly', async () => {
    const update = vi.fn().mockRejectedValue(new Error('NOTE_REVISION_CONFLICT'));
    await open(update);
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('Quota','QuotaExceededError'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][4]).toBe(true);
  });
});
