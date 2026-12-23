// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { SmartSearch, clearCachedRecentSearchResults } from '../SmartSearch';
import * as db from '../../lib/db';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue([]) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const note = { id: 'old', title: 'Unrelated previous result', preview: '', created_at: '2026-11-03', updated_at: '2026-11-03', is_pinned: false };
const recent = { id: note.id, title: note.title, snippet: '', score: 1000, match_type: 'recent', updated_at: note.updated_at, is_pinned: false };
describe('Audit search failure and keyboard regressions', () => {
  let host: HTMLDivElement; let root: Root;
  beforeEach(() => {
    vi.useFakeTimers(); clearCachedRecentSearchResults();
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    vi.spyOn(db, 'flushEditorNow').mockResolvedValue(); vi.spyOn(db, 'flushSaveQueue').mockResolvedValue();
    vi.spyOn(db, 'getRecentSearchResults').mockResolvedValue([recent]);
    vi.spyOn(db, 'searchDocuments').mockResolvedValue([]);
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });
  const typeQuery = async (value: string) => {
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const pressReturn = () => act(() => {
    host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const match = { ...recent, id: 'new', title: 'Bravo' };
  it('waits for the typed query when Return arrives during debounce or a slow search', async () => {
    const select = vi.fn(), close = vi.fn();
    vi.mocked(db.searchDocuments).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([match]), 650)));
    await act(async () => root.render(<SmartSearch isOpen onClose={close} onSelectNote={select} notes={[note]} />));
    const previous = host.querySelector<HTMLElement>('[role=option]')!;
    await typeQuery('Bravo');
    expect(host.querySelector('[role=option]')).toBe(previous);
    expect(previous.getAttribute('aria-disabled')).toBe('true');
    expect(host.querySelector('[role=listbox]')?.getAttribute('aria-busy')).toBe('true');
    expect(host.textContent).not.toMatch(/Searching|Loading/);
    act(() => previous.click());
    pressReturn();
    await act(async () => { await vi.advanceTimersByTimeAsync(75); });
    pressReturn();
    expect(select).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(host.querySelector('[role=option]')).toBe(previous);
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith('new', expect.objectContaining({ title: 'Bravo' }));
    expect(close).toHaveBeenCalledOnce();
  });
  it('coalesces fast edits and keeps the last ranked rows and highlights until the next response', async () => {
    const select = vi.fn();
    vi.mocked(db.searchDocuments).mockResolvedValueOnce([match]).mockResolvedValueOnce([recent]);
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    await typeQuery('Br');
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    const row = host.querySelector<HTMLElement>('[role=option]')!;
    const highlight = row.querySelector('mark');
    expect(highlight?.textContent).toBe('Br');
    for (const value of ['p', 'pr', 'pre']) {
      await typeQuery(value);
      await act(async () => { await vi.advanceTimersByTimeAsync(15); });
      expect(host.querySelector('[role=option]')).toBe(row);
      expect(row.querySelector('mark')).toBe(highlight);
      expect(highlight?.textContent).toBe('Br');
      expect(host.textContent).not.toMatch(/Searching|Loading|No notes found/);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(vi.mocked(db.searchDocuments).mock.calls).toEqual([['Br', 30], ['pre', 30]]);
    expect(host.querySelector('[role=listbox]')?.getAttribute('aria-busy')).toBe('false');
    expect(host.querySelector('mark')?.textContent).toBe('pre');
    pressReturn();
    expect(select).toHaveBeenCalledWith(recent.id, expect.objectContaining({ title: recent.title }));
  });
  it('applies quick arrow keys and Return to the new ranking, never to the visible stale results', async () => {
    const select = vi.fn();
    const second = { ...match, id: 'second', title: 'Brave' };
    vi.mocked(db.searchDocuments).mockResolvedValueOnce([match, second]);
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    await typeQuery('Br');
    act(() => { host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    pressReturn();
    expect(select).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith(second.id, expect.objectContaining({ title: second.title }));
  });
  it('waits for the latest search after typing and backspacing to the same text', async () => {
    const select = vi.fn();
    const fresh = { ...match, id: 'fresh', title: 'Brave' };
    vi.mocked(db.searchDocuments).mockResolvedValueOnce([match]).mockResolvedValueOnce([fresh]);
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    await typeQuery('Br');
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    await typeQuery('Bro');
    await typeQuery('Br');
    pressReturn();
    expect(select).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(40); });
    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith(fresh.id, expect.objectContaining({ title: fresh.title }));
  });
  it('honors arrows received after the reply but before the list commits', async () => {
    let respond!: (items: db.SearchResult[]) => void;
    vi.mocked(db.searchDocuments).mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
    const select = vi.fn();
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    await typeQuery('Br');
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await act(async () => {
      respond([match, { ...match, id: 'second' }]);
      await Promise.resolve();
      for (const key of ['ArrowDown', 'Enter']) {
        host.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      }
    });
    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith('second', expect.anything());
  });
  it('does not open a note when Return confirms IME text in WebKit', async () => {
    const select = vi.fn();
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    const event = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
    act(() => { host.querySelector('input')!.dispatchEvent(event); });
    expect(select).not.toHaveBeenCalled();
  });
  it.each(['clear', 'rewrite', 'close', 'no matches', 'error'])('cancels queued Return after %s', async action => {
    const select = vi.fn(), close = vi.fn();
    const renderSearch = (isOpen: boolean) => act(async () => root.render(
      <SmartSearch isOpen={isOpen} onClose={close} onSelectNote={select} notes={[note]} />
    ));
    vi.mocked(db.searchDocuments)
      .mockImplementationOnce(() => new Promise((resolve, reject) => setTimeout(() => {
        if (action === 'error') reject(new Error('Search failed'));
        else resolve(action === 'no matches' ? [] : [match]);
      }, 200)))
      .mockResolvedValue([recent]);
    await renderSearch(true);
    await typeQuery('Bravo');
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    pressReturn();
    if (action === 'clear') await typeQuery('');
    if (action === 'rewrite') await typeQuery('previous');
    if (action === 'close') { await renderSearch(false); await renderSearch(true); }
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(select).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(host.querySelector('[role=option]')?.textContent ?? '').not.toContain('Bravo');
    if (action === 'error') expect(host.textContent).toContain('Search unavailable');
    else if (action === 'no matches') expect(host.textContent).toContain('No notes found');
    else expect(host.textContent).toContain(note.title);
  });
  it('does not open a stale result after the current query fails (B09)', async () => {
    const select = vi.fn();
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    expect(host.textContent).toContain(note.title);
    vi.mocked(db.searchDocuments).mockRejectedValue(new Error('database temporarily unavailable'));
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'zzzz-no-match');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(select).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(note.title);
  });
  it.each([false, true])('contains %s-shift Tab when the query input is the sole tab stop (B11)', async shiftKey => {
    await act(async () => root.render(<><button>Background control</button><SmartSearch isOpen onClose={() => {}} onSelectNote={() => {}} notes={[]} /></>));
    const input = host.querySelector('input')!; input.focus();
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
    act(() => input.dispatchEvent(event));
    // happy-dom does not perform native Tab traversal. Preventing its default is
    // required at this boundary to keep focus inside the one-control modal.
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });
  it('does not open a result when Enter is pressed on the clear button', async () => {
    const select = vi.fn();
    await act(async () => root.render(<SmartSearch isOpen onClose={() => {}} onSelectNote={select} notes={[note]} />));
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Unrelated');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const clear = host.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
    clear.focus();
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await act(async () => clear.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(select).not.toHaveBeenCalled();
  });
});
