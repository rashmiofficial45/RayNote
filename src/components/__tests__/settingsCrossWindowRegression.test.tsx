// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Editor } from '@tiptap/core';
import { getExtensions } from '../../editor/extensions';
import { BottomToolbar } from '../BottomToolbar';
import SettingsApp from '../../SettingsApp';
import { listenToSettingsSync } from '../../lib/settingsSync';
import { emit, listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getPreferredBrowser } from '../../lib/webBrowsers';
import { getStoredGlassClarity } from '../../lib/theme';
import { ZOOM_KEYS } from '../../lib/zoom';
import * as db from '../../lib/db';
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue({ notes_count: 0, size_bytes: 0, db_path: '/tmp/disposable.db' }), isTauri: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn().mockResolvedValue(undefined), listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onFocusChanged: vi.fn().mockResolvedValue(() => {}) }) }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement; let root: Root; let editor: Editor; let stop: (() => void) | undefined;
beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); editor = new Editor({ extensions: getExtensions(), content: '<p>Test</p>' }); });
afterEach(() => { stop?.(); stop = undefined; act(() => root.unmount()); editor.destroy(); host.remove(); vi.restoreAllMocks(); localStorage.clear(); });
async function deliver(payload: unknown) {
  await act(async () => {
    for (const [event, callback] of [...vi.mocked(listen).mock.calls]) {
      if (event === 'notefast://settings-sync') await callback({ event, id: 1, payload } as any);
    }
  });
}
async function drawToolbar() {
  stop = listenToSettingsSync();
  await act(async () => root.render(<BottomToolbar editor={editor} />));
  act(() => (host.querySelector('[aria-label="Format"]') as HTMLButtonElement).click());
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Appearance"]')!.click());
}
describe('Cross-window preference controls', () => {
  it('disposes Storage subscriptions and deletion consent on close, including a batched reopen', async () => {
    localStorage.setItem('notefast_settings_active_pane', 'storage');
    const load = vi.spyOn(db, 'getStorageStats').mockResolvedValue({
      notes_count: 2, size_bytes: 1024, db_path: '/tmp/disposable.db',
    });
    await act(async () => root.render(<SettingsApp />));
    const [event, listener, options] = vi.mocked(listen).mock.calls.find(([name]) => name === 'settings-session')!;
    expect(options?.target).toBe('settings');
    const session = (open: boolean, updates = false) => listener({ event, id: 1, payload: { open, updates } });
    const authorize = async () => {
      await act(async () => host.querySelector<HTMLButtonElement>('.settings-danger-btn')!.click());
      await act(async () => host.querySelector<HTMLInputElement>('.settings-danger-checkbox input')!.click());
      expect(host.querySelector<HTMLButtonElement>('.danger-confirm')!.disabled).toBe(false);
    };
    await authorize();
    await act(async () => session(false));
    expect(host.childElementCount).toBe(0);
    load.mockClear();
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(load).not.toHaveBeenCalled();
    await act(async () => session(true));
    expect(load).toHaveBeenCalledOnce();
    expect(host.querySelector('.danger-confirm')).toBeNull();
    await authorize();
    await act(async () => { session(false); session(true); });
    expect(host.querySelector('.danger-confirm')).toBeNull();
    expect(host.querySelector('.settings-danger-btn')).toBeTruthy();
    expect(vi.mocked(listen).mock.calls.filter(([name]) => name === event)).toHaveLength(1);
  });

  it('reopens the requested pane with current glass values and no stale update route', async () => {
    await act(async () => root.render(<SettingsApp />));
    const [event, listener] = vi.mocked(listen).mock.calls.find(([name]) => name === 'settings-session')!;
    const session = (open: boolean, updates = false) => listener({ event, id: 1, payload: { open, updates } });
    await act(async () => { session(false); session(true, true); });
    expect(host.querySelector('#software-updates')).toBeTruthy();
    await act(async () => session(false));
    localStorage.setItem('notefast_settings_active_pane', 'general');
    localStorage.setItem('raynote_glass_clarity', '87');
    await act(async () => session(true));
    expect(host.querySelector('#software-updates')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('.glass-clarity-slider')?.value).toBe('87');
  });

  it('rejects re-enabling a shortcut claimed by another enabled command', async () => {
    localStorage.setItem('notefast_settings_active_pane', 'commands');
    localStorage.setItem('notefast_commands_config', JSON.stringify([
      { id: 'browse', enabled: false },
      { id: 'find', hotkey: '⌘P' },
    ]));
    await act(async () => root.render(<SettingsApp />));

    const toggle = host.querySelector<HTMLButtonElement>('[aria-label="Toggle Search & Navigate Notes"]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => toggle.click());

    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(host.textContent).toContain('"⌘P" is already assigned to "Find in Note".');
  });

  it('refreshes Storage when returning from the editor or re-entering the pane', async () => {
    const stats = { notes_count: 2, size_bytes: 1024, db_path: '/tmp/disposable.db' };
    const load = vi.spyOn(db, 'getStorageStats').mockImplementation(async () => ({ ...stats }));
    localStorage.setItem('notefast_settings_active_pane', 'storage');
    await act(async () => root.render(<SettingsApp />));

    stats.notes_count = 3;
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(host.querySelector('dd')?.textContent).toBe('3');

    const pane = (title: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.settings-sidebar-item'))
      .find((button) => button.textContent?.trim() === title)!;
    await act(async () => pane('General').click());
    load.mockClear();
    stats.notes_count = 4;
    await act(async () => pane('Storage').click());
    expect(load).toHaveBeenCalledOnce();
    expect(host.querySelector('dd')?.textContent).toBe('4');
  });

  it('reveals Settings after the saved theme and pane have committed', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    localStorage.setItem('notefast_theme_mode', 'light');
    localStorage.setItem('notefast_settings_active_pane', 'commands');
    const native = vi.mocked(invoke);
    const defaultInvoke = native.getMockImplementation()!;
    let visibleTheme: string | undefined;
    let visiblePane: string | null | undefined;
    native.mockImplementation((command, ...args) => {
      if (command === 'reveal_ready_window') {
        visibleTheme = document.documentElement.dataset.resolvedTheme;
        visiblePane = host.querySelector('.settings-sidebar-item[aria-current="page"]')?.textContent;
      }
      return defaultInvoke(command, ...args);
    });
    try {
      await act(async () => root.render(<SettingsApp />));
      expect(visibleTheme).toBe('light');
      expect(visiblePane).toContain('Commands');
    } finally {
      native.mockImplementation(defaultInvoke);
      vi.unstubAllGlobals();
    }
  });

  it('opens Software Updates when Settings is launched from the update banner', async () => {
    localStorage.setItem('notefast_settings_active_pane', 'commands');
    const originalUrl = window.location.href;
    window.history.replaceState(null, '', '?window=settings&section=updates');
    try {
      await act(async () => root.render(<SettingsApp />));
      expect(host.querySelector('.settings-sidebar-item[aria-current="page"]')?.textContent).toContain('About');
      expect(host.querySelector('#software-updates')).toBeTruthy();
    } finally {
      window.history.replaceState(null, '', originalUrl);
    }
  });

  it('opens Software Updates from another pane in an existing Settings window', async () => {
    localStorage.setItem('notefast_settings_active_pane', 'commands');
    await act(async () => root.render(<SettingsApp />));
    expect(host.querySelector('#software-updates')).toBeNull();
    const [event, showUpdates] = vi.mocked(listen).mock.calls.find(([name]) => name === 'show-software-updates')!;
    await act(async () => showUpdates({ event, id: 1, payload: undefined }));
    expect(host.querySelector('.settings-sidebar-item[aria-current="page"]')?.textContent).toContain('About');
    expect(host.querySelector('#software-updates')).toBeTruthy();
  });

  it('shows, saves, and syncs windowed and full screen zoom independently', async () => {
    localStorage.setItem(ZOOM_KEYS.windowed, '1.4');
    localStorage.setItem(ZOOM_KEYS.fullscreen, '1.8');
    await act(async () => root.render(<SettingsApp />));

    const steppers = host.querySelectorAll<HTMLElement>('.settings-zoom-stepper');
    expect(Array.from(steppers, (stepper) => stepper.getAttribute('aria-labelledby'))).toEqual([
      'zoom-windowed', 'zoom-fullscreen',
    ]);
    const [windowed, fullscreen] = Array.from(steppers);
    const percentage = (stepper: HTMLElement) => stepper.querySelector('output')?.textContent?.trim();
    expect(percentage(windowed)).toBe('140%');
    expect(percentage(fullscreen)).toBe('180%');

    await act(async () => fullscreen.querySelector<HTMLButtonElement>('[title="Zoom In"]')!.click());
    expect(percentage(fullscreen)).toBe('190%');
    expect(percentage(windowed)).toBe('140%');
    expect(localStorage.getItem(ZOOM_KEYS.fullscreen)).toBe('1.9');
    expect(localStorage.getItem(ZOOM_KEYS.windowed)).toBe('1.4');
    expect(emit).toHaveBeenCalledWith('notefast://settings-sync', expect.objectContaining({
      type: 'zoom', mode: 'fullscreen', value: 1.9,
    }));

    await deliver({ type: 'zoom', mode: 'windowed', value: 1.3 });
    expect(percentage(windowed)).toBe('130%');
    expect(percentage(fullscreen)).toBe('190%');
    await act(async () => fullscreen.querySelector<HTMLButtonElement>('[title="Reset Zoom to 120%"]')!.click());
    expect(percentage(fullscreen)).toBe('120%');
    expect(percentage(windowed)).toBe('130%');
  });

  it('previews glass clarity immediately and ignores out-of-order updates from another window', async () => {
    await act(async () => root.render(<SettingsApp />));
    const picker = host.querySelector<HTMLInputElement>('.glass-clarity-slider')!;
    expect(picker.value).toBe('0');
    await act(async () => {
      const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setNativeValue.call(picker, '100');
      picker.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.documentElement.style.getPropertyValue('--app-glass-clarity')).toBe('100%');
    expect(getStoredGlassClarity()).toBe(100);

    // The native bus can deliver an older value after the webview bus.
    const changedAt = Date.now() + 10;
    await deliver({ type: 'glass_clarity', value: 63, changedAt });
    await deliver({ type: 'glass_clarity', value: 29, changedAt: changedAt - 1 });
    expect(picker.value).toBe('63');
    expect(document.documentElement.style.getPropertyValue('--app-glass-clarity')).toBe('63%');
  });

  it('updates the browser picker when macOS reports added and removed browsers', async () => {
    const native = vi.mocked(invoke);
    const stockResponse = native.getMockImplementation()!;
    let browsers = [{ bundleId: 'com.apple.Safari', name: 'Safari', icon: 'data:image/png;base64,stub' }];
    native.mockImplementation((command, ...args) => command === 'list_web_browsers'
      ? Promise.resolve(browsers) as ReturnType<typeof invoke>
      : stockResponse(command, ...args));

    try {
      await act(async () => root.render(<SettingsApp />));
      const picker = host.querySelector<HTMLButtonElement>('#web-browser')!;
      const items = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
      await act(async () => picker.click());
      expect(items().map(item => item.textContent)).toEqual(['System Default', 'Safari']);
      expect(items()[1].querySelector('img')?.getAttribute('src')).toBe(browsers[0].icon);
      await act(async () => {
        const selected = items()[0];
        selected.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
      expect(document.activeElement).toBe(items()[1]);
      await act(async () => items()[1].click());
      expect(getPreferredBrowser()).toBe('com.apple.Safari');
      expect(picker.querySelector('img')?.getAttribute('src')).toBe(browsers[0].icon);

      browsers = [{ bundleId: 'org.mozilla.firefox', name: 'Firefox', icon: 'data:image/png;base64,other' }];
      await act(async () => { window.dispatchEvent(new Event('focus')); });
      await act(async () => picker.click());
      expect(items().map(item => item.textContent)).toEqual([
        'System Default', 'Preferred Browser Unavailable', 'Firefox',
      ]);
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(items()).toHaveLength(0);
      expect(document.activeElement).toBe(picker);
      expect(host.querySelector('#web-browser-description')?.textContent).toContain('system default');
    } finally {
      native.mockImplementation(stockResponse);
    }
  });

  it('mounts Settings when WebKit storage access is denied (B33)', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    await expect(act(async () => root.render(<SettingsApp />))).resolves.toBeUndefined();
    expect(host.querySelector('.settings-window-root')).not.toBeNull();
  });
  it('reflects another window theme selection in the toolbar (B23)', async () => {
    await drawToolbar(); await deliver({ type: 'theme_mode', value: 'light' });
    expect(host.querySelector('[aria-label="Light Mode"]')?.classList.contains('is-selected')).toBe(true);
  });
  it('reflects another window accent selection in the toolbar (B23)', async () => {
    await drawToolbar(); await deliver({ type: 'accent', value: 'emerald' });
    expect(host.querySelector('[aria-label="Accent: Emerald Mint"]')?.classList.contains('is-selected')).toBe(true);
  });
  it('reflects another window font selection in the toolbar (B23)', async () => {
    await drawToolbar(); await deliver({ type: 'font', value: 'mono' });
    expect(host.querySelector('.toolbar-font-btn')?.textContent).toContain('JetBrains Mono');
  });
  it('reflects a cross-window menu-bar storage preference in Settings (B24)', async () => {
    await act(async () => root.render(<SettingsApp />));
    const row = Array.from(host.querySelectorAll('.settings-row')).find(row => row.textContent?.includes('Menu Bar'))!;
    expect((row.querySelector('input') as HTMLInputElement).checked).toBe(true);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'notefast_show_menubar', newValue: 'false' })); });
    expect((row.querySelector('input') as HTMLInputElement).checked).toBe(false);
  });
});
