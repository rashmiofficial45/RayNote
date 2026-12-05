// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import { MarkdownViewerModal } from '../MarkdownViewerModal';
import { openUrl } from '@tauri-apps/plugin-opener';
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../lib/db', () => ({ openSettingsWindow: vi.fn() }));
vi.mock('../DocumentTickSlider', () => ({ DocumentTickSlider: () => null }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('Audit preview navigation boundary', () => {
  it('moves focus into Quick View and wraps Shift+Tab within the dialog', async () => {
    const host = document.createElement('div');
    const opener = document.createElement('button');
    document.body.append(opener, host);
    opener.focus();
    const root = createRoot(host);
    try {
      await act(async () => root.render(<MarkdownViewerModal fileData={{ name: 'preview.md', content: '# Title' }} onClose={() => {}} onImportToNotes={() => {}} />));
      const settings = host.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!;
      const close = host.querySelector<HTMLButtonElement>('[aria-label="Close Preview"]')!;
      expect(document.activeElement).toBe(close);
      settings.focus();
      await act(async () => settings.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })));
      expect(document.activeElement).toBe(host.querySelector('.md-viewer-footer-cta'));
    } finally {
      await act(async () => root.unmount());
      expect(document.activeElement).toBe(opener);
      opener.remove();
      host.remove();
    }
  });

  it('resolves a duplicate heading fragment inside the preview without changing the URL', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const url = window.location.href;
    try {
      await act(async () => root.render(<MarkdownViewerModal
        fileData={{ name: 'preview.md', content: '[Go](#error-handling-1)\n\n## Error Handling\n\n## Error *Handling*' }}
        onClose={() => {}}
        onImportToNotes={() => {}}
      />));
      const headings = host.querySelectorAll('.md-viewer-rendered h2');
      const scroll = vi.fn();
      Object.assign(headings[1], { scrollIntoView: scroll });
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      await act(async () => host.querySelector('a')!.dispatchEvent(event));
      expect(scroll).toHaveBeenCalledOnce();
      expect(event.defaultPrevented).toBe(true);
      expect(window.location.href).toBe(url);
    } finally { await act(async () => root.unmount()); host.remove(); }
  });

  it('opens an HTTPS preview link externally without replacing the app context (R03)', async () => {
    const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
    try {
      await act(async () => root.render(<MarkdownViewerModal fileData={{ name: 'links.md', content: '[Documentation](https://example.com/docs)' }} onClose={() => {}} onImportToNotes={() => {}} />));
      const anchor = host.querySelector('a')!;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      // Prevent jsdom from attempting real navigation after collecting whether
      // the application canceled it first.
      
      document.addEventListener('click', e => { e.preventDefault(); }, { once: true });
      await act(async () => anchor.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(openUrl).toHaveBeenCalledWith('https://example.com/docs');
    } finally { await act(async () => root.unmount()); host.remove(); }
  });
});
