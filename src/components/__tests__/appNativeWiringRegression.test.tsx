// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import * as db from '../../lib/db';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { noteCache } from '../../lib/noteCache';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined), isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}), emit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ isFocused: () => Promise.resolve(true), onFocusChanged: () => Promise.resolve(() => {}), setFocus: () => Promise.resolve() }) }));
vi.mock('../TitleBar', () => ({ TitleBar: (props: any) => <>
  <button data-open-palette onClick={props.onOpenCommandPalette}>Palette</button>
  <button data-toggle-fullscreen onClick={props.onToggleFullscreen}>Fullscreen</button>
</> }));
const initialEditor = vi.hoisted(() => ({ props: null as null | {
  noteId: string | null;
  onInitialDocumentSettled?: (id: string, loaded: boolean) => void;
} }));
vi.mock('../NoteEditor', () => ({ NoteEditor: (props: NonNullable<typeof initialEditor.props> & { isFindOpen: boolean }) => {
  initialEditor.props = props;
  return <textarea data-editor data-find-open={props.isFindOpen} />;
} }));
vi.mock('../WindowResizeHandles', () => ({ WindowResizeHandles: () => null }));
vi.mock('../SmartSearch', () => ({ SmartSearch: ({ isOpen }: { isOpen: boolean }) => isOpen ? <input data-note-switcher /> : null, clearCachedRecentSearchResults: vi.fn() }));
vi.mock('../ShortcutsModal', () => ({ ShortcutsModal: ({ isOpen }: { isOpen: boolean }) => isOpen ? <div data-shortcuts /> : null }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  localStorage.clear(); noteCache.clear(); vi.clearAllMocks(); host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.spyOn(db, 'getRecentNotes').mockResolvedValue([]); vi.spyOn(db, 'flushEditorNow').mockResolvedValue(); vi.spyOn(db, 'flushSaveQueue').mockResolvedValue();
  vi.spyOn(db, 'setAlwaysOnTop').mockResolvedValue(); vi.spyOn(db, 'hideWindow').mockResolvedValue();
  vi.spyOn(db, 'registerExitFlushHandler').mockReturnValue(undefined); vi.spyOn(db, 'registerPanelHideHandler').mockReturnValue(undefined);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); noteCache.clear(); });
describe('App native wiring and Escape precedence', () => {
  it('restores the configured clipboard shortcuts to the native Edit menu', async () => {
    localStorage.setItem('notefast_commands_config', JSON.stringify([
      { id: 'copy', hotkey: '⌥⌘Y' },
      { id: 'paste', enabled: false },
    ]));
    await act(async () => root.render(<App />));
    expect(invoke).toHaveBeenCalledWith('set_clipboard_menu_shortcuts', {
      shortcuts: {
        cut: { key: 'x', ctrl: false, alt: false, shift: false, meta: true },
        copy: { key: 'y', ctrl: false, alt: true, shift: false, meta: true },
        paste: null,
      },
    });
  });

  it('keeps the underlying note selected when navigating with Quick View open', async () => {
    const note = { id: 'active', title: 'Active note', content: '', preview: '', created_at: '', updated_at: '', is_pinned: false };
    vi.mocked(db.getRecentNotes).mockResolvedValue([note]);
    vi.spyOn(db, 'getNote').mockResolvedValue(note);
    const getAdjacentNote = vi.spyOn(db, 'getAdjacentNote').mockResolvedValue(null);
    await act(async () => root.render(<App />));
    const fileInput = host.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
    Object.defineProperty(fileInput, 'files', { value: [new File(['# Preview'], 'test.md')] });
    await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })));
    await act(async () => { await import('../MarkdownViewerModal'); });
    expect(host.querySelector('.md-viewer-modal')).not.toBeNull();
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true,
    })));
    expect(getAdjacentNote).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'top when the entire note fits', height: 700, fullscreenScrollTop: 0, expected: 0 },
    { label: 'bottom when the reader scrolled there', height: 1100, fullscreenScrollTop: 300, expected: 700 },
  ])('returns to the $label in fullscreen', async ({ height, fullscreenScrollTop, expected }) => {
    await act(async () => root.render(<App />));
    const scroller = document.createElement('div');
    scroller.dataset.scrollContainer = '';
    scroller.innerHTML = '<div class="tiptap"><h1>Note</h1><p>Contents</p></div>';
    host.querySelector('.app-shell')!.append(scroller);

    let fullscreen = false;
    const content = scroller.firstElementChild!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 500, fullscreen ? 800 : 400));
    vi.spyOn(content, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -scroller.scrollTop, 500, height));
    vi.spyOn(content.firstElementChild!, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 60 - scroller.scrollTop, 500, 50));
    const scrollTo = vi.spyOn(scroller, 'scrollTo');
    await vi.mocked(invoke).withImplementation(async (command) => {
      if (command !== 'toggle_note_fullscreen') return;
      fullscreen = !fullscreen;
      return fullscreen;
    }, async () => {
      const fullscreenButton = host.querySelector<HTMLButtonElement>('[data-toggle-fullscreen]')!;
      await act(async () => fullscreenButton.click());
      scroller.scrollTop = fullscreenScrollTop;
      scrollTo.mockClear();
      await act(async () => fullscreenButton.click());
    });

    expect(scrollTo).toHaveBeenLastCalledWith({ top: expected, behavior: 'instant' });
  });

  it('reveals the native window only after the initial document has settled', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const note = { id: 'active', title: 'Active note', content: '', preview: '', created_at: '', updated_at: '', is_pinned: false };
    vi.mocked(db.getRecentNotes).mockResolvedValue([note]);
    vi.spyOn(db, 'getNote').mockResolvedValue(note);
    await act(async () => root.render(<App />));
    expect(initialEditor.props?.noteId).toBe(note.id);
    expect(invoke).not.toHaveBeenCalledWith('reveal_ready_window');
    await act(async () => initialEditor.props?.onInitialDocumentSettled?.(note.id, true));
    expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'reveal_ready_window')).toHaveLength(1);
  });
  it('mounts the main app when WebKit storage access is denied (B33)', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    await expect(act(async () => root.render(<App />))).resolves.toBeUndefined();
    expect(host.querySelector('.app-shell')).not.toBeNull();
  });
  it('hides on Escape when the loses-focus preference is disabled (B20)', async () => {
    localStorage.setItem('notefast_esc_loses_focus', 'false'); await act(async () => root.render(<App />));
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(db.hideWindow).toHaveBeenCalledTimes(1);
  });
  it.each(['raynote-link-popover', 'crop-overlay', 'editor-context-menu', 'code-lang-search-box'])(
    'leaves Escape to an open %s', async className => {
      localStorage.setItem('notefast_esc_loses_focus', 'false'); await act(async () => root.render(<App />));
      const overlay = document.createElement('div'); overlay.className = className; document.body.append(overlay);
      const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      await escape(); expect(db.hideWindow).not.toHaveBeenCalled();
      overlay.remove(); await escape(); expect(db.hideWindow).toHaveBeenCalledTimes(1);
    });
  it('keeps the window visible when Escape only drops focus (B20)', async () => {
    localStorage.setItem('notefast_esc_loses_focus', 'true'); await act(async () => root.render(<App />));
    const input = host.querySelector('textarea')!; input.focus();
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(db.hideWindow).not.toHaveBeenCalled(); expect(document.activeElement).not.toBe(input);
  });
  it('creates a note when the native tray emits new-note (B21)', async () => {
    const note = { id: 'new', title: '', content: '', preview: '', created_at: '2026-11-03', updated_at: '2026-11-03', is_pinned: false };
    const create = vi.spyOn(db, 'createNote').mockResolvedValue(note); await act(async () => root.render(<App />));
    const handler = vi.mocked(listen).mock.calls.find(([event]) => event === 'new-note')?.[1];
    expect(handler).toBeDefined();
    await act(async () => { await handler!({ event: 'new-note', id: 1, payload: undefined }); });
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('replaces the active panel when using shortcuts or the palette Notes button', async () => {
    await act(async () => root.render(<App />));
    const shortcut = async (key: string, metaKey = true) => {
      await act(async () => {
        const target = document.activeElement ?? window;
        target.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey, bubbles: true, cancelable: true }));
      });
    };
    const expectOnly = (selector?: string) => {
      const open = host.querySelectorAll('.command-palette, [data-note-switcher], [data-shortcuts], [data-find-open="true"]');
      expect(Array.from(open)).toEqual(selector ? [host.querySelector(selector)] : []);
    };

    await shortcut('k');
    expectOnly('.command-palette');
    await shortcut('p');
    expectOnly('[data-note-switcher]');
    await shortcut('k');
    expectOnly('.command-palette');

    await act(async () => host.querySelector<HTMLButtonElement>('.command-view-switch-btn')!.click());
    expectOnly('[data-note-switcher]');
    await shortcut('Escape', false);
    expectOnly();

    await shortcut('k');
    await shortcut('/');
    expectOnly('[data-shortcuts]');
    await shortcut('f');
    expectOnly('[data-find-open="true"]');
    await shortcut('Escape', false);
    expectOnly();
  });
  it('returns from palette appearance submenu before closing the palette (B31)', async () => {
    await act(async () => root.render(<App />));
    await act(async () => (host.querySelector('[data-open-palette]') as HTMLButtonElement).click());
    const appearance = Array.from(host.querySelectorAll<HTMLButtonElement>('.command-item')).find(button => button.textContent?.includes('Appearance Mode'))!;
    await act(async () => appearance.click());
    const input = host.querySelector<HTMLInputElement>('.command-search input')!;
    expect(input.placeholder).toContain('Choose appearance');
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(host.querySelector('.command-palette')).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('.command-search input')?.placeholder).toBe('Search commands & settings…');
  });
});

describe('File import paths', () => {
  const selectFile = async (input: HTMLInputElement, file: File) => {
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
  };
  const mockInsert = () => vi.spyOn(db, 'createNoteWithContent').mockImplementation(async (title, content) => ({
    id: 'imported', title, content, created_at: '2026-01-01', updated_at: '2026-01-02',
    preview: 'The complete note preview', is_pinned: false,
  }));

  it.each([0, 1])('uses the real row title and revision from file picker %s', async index => {
    const insert = mockInsert();
    await act(async () => root.render(<App />));
    const file = new File(['---\ntitle: "Sarah\'s Schedule"\n---\nOther text'], 'notes.md');
    await selectFile(host.querySelectorAll<HTMLInputElement>('input[type=file]')[index], file);
    if (index) {
      await act(async () => { await import('../MarkdownViewerModal'); });
      expect(host.querySelector('.md-viewer-title')?.textContent).toBe("Sarah's Schedule");
      expect(insert).not.toHaveBeenCalled();
      await act(async () => host.querySelector<HTMLButtonElement>('.md-viewer-footer-cta')!.click());
    }
    expect(insert).toHaveBeenCalledOnce();
    expect(insert.mock.calls[0][0]).toBe("Sarah's Schedule");
    expect(JSON.parse(insert.mock.calls[0][1]).content[0].content[0].text).toBe("Sarah's Schedule");
    expect(noteCache.peek('imported')).toMatchObject({ title: "Sarah's Schedule", baseUpdatedAt: '2026-01-02' });
  });

  it('previews literal text and keeps the source open on failed insert', async () => {
    const text = 'Sample <draft> text\n**literal**';
    const insert = mockInsert().mockRejectedValueOnce(new Error('Write failed'));
    const create = vi.spyOn(db, 'createNote');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => root.render(<App />));
    create.mockClear();
    await selectFile(host.querySelectorAll<HTMLInputElement>('input[type=file]')[1], new File([text], 'literal.TXT'));
    await act(async () => { await import('../MarkdownViewerModal'); });
    expect(host.querySelector('.md-viewer-rendered')?.textContent).toBe(text);
    expect(host.querySelector('.md-viewer-title')?.textContent).toBe('Sample <draft> text');
    await act(async () => host.querySelector<HTMLButtonElement>('.md-viewer-footer-cta')!.click());
    expect(create).not.toHaveBeenCalled();
    expect(insert).toHaveBeenCalledOnce();
    expect(host.querySelector('.md-viewer-rendered')?.textContent).toBe(text);
    expect(noteCache.has('imported')).toBe(false);
  });

  it('waits for an explicit file selection and rejects missing images before writing', async () => {
    const insert = mockInsert();
    await act(async () => root.render(<App />));
    const file = new File(['# Image\n\n![A](attachments/figure.png)'], 'figure.md');
    await selectFile(host.querySelectorAll<HTMLInputElement>('input[type=file]')[0], file);
    const picker = host.querySelector<HTMLInputElement>('.drop-prompt-modal input[accept="image/*"]')!;
    expect(host.querySelector('.drop-prompt-modal input[webkitdirectory]')).not.toBeNull();
    expect(insert).not.toHaveBeenCalled();
    await selectFile(picker, new File(['fake'], 'wrong.png', { type: 'image/png' }));
    expect(host.querySelector('[role=alert]')?.textContent).toContain('figure.png');
    expect(insert).not.toHaveBeenCalled();
    await selectFile(picker, new File(['example'], 'figure.png', { type: 'image/png' }));
    await act(async () => { await vi.waitFor(() => expect(insert).toHaveBeenCalledOnce()); });
    expect(insert.mock.calls[0][1]).toContain('data:image/png;base64,ZXhhbXBsZQ==');
    expect(host.querySelector('.drop-prompt-modal')).toBeNull();
  });
});
