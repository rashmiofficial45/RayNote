// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { SmartSearch, clearCachedRecentSearchResults } from '../SmartSearch';
import * as db from '../../lib/db';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue([]) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const summary = { id: 'one', title: 'Original note', preview: '', created_at: '2026-01-01', updated_at: '2026-01-01', is_pinned: false };
describe('SmartSearch library refresh regressions', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    clearCachedRecentSearchResults();
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    vi.spyOn(db, 'flushSaveQueue').mockResolvedValue();
    vi.spyOn(db, 'flushEditorNow').mockResolvedValue();
    vi.spyOn(db, 'getRecentSearchResults').mockResolvedValue([]);
    vi.spyOn(db, 'searchDocuments').mockResolvedValue([]);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });
  it('focuses immediately and keeps the selected note when a pending refresh changes the order', async () => {
    let finish!: (rows: db.SearchResult[]) => void;
    vi.mocked(db.getRecentSearchResults).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const notes = [summary, { ...summary, id: 'two', title: 'Second' }, { ...summary, id: 'three', title: 'Third' }];
    const select = vi.fn();
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={notes} />));
    const input = host.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await act(async () => finish([notes[0], notes[2], notes[1]].map(n => ({
      ...n, snippet: '', score: 1, match_type: 'recent',
    }))));
    expect(host.querySelector('[aria-selected=true]')?.textContent).toBe('Second');
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(select).toHaveBeenCalledWith('two', expect.objectContaining({ title: 'Second' }));
  });
  it('preserves typed query when autosave refreshes note summaries', async () => {
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={() => {}} notes={[summary]} />));
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'typing');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={() => {}} notes={[{ ...summary, title: 'Saved change' }]} />));
    expect(input.value).toBe('typing');
  });
  it('accepts authoritative empty results and removes cached deleted notes', async () => {
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={() => {}} notes={[summary]} />));
    expect(host.textContent).not.toContain('Original note');
    expect(host.querySelector('[role=status]')?.textContent).toContain('No notes yet');
  });
});
