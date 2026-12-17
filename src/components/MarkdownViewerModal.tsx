import { useState, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import { safeOpenUrl } from "../lib/linkUtils";
import DOMPurify from "dompurify";
import {
  FileText,
  X,
  Plus,
  Copy,
  Check,
  Eye,
  Code2,
  HardDriveDownload,
  ShieldCheck,
  Settings,
} from "lucide-react";
import { isMermaidLanguage, mountMermaidPreview } from "../editor/mermaidPreview";
import { ensureFirstLineHeading, markdownToTipTapHtml } from "../editor/markdownUtils";
import { splitFrontmatter } from "../lib/utils";
import { openSettingsWindow } from "../lib/db";
import { copyToClipboard } from "../lib/clipboard";
import { DocumentTickSlider } from "./DocumentTickSlider";

export interface PreviewFileData {
  name: string;
  content: string;
  size?: number;
}

interface MarkdownViewerModalProps {
  fileData: PreviewFileData | null;
  onClose: () => void;
  onImportToNotes: (title: string, markdown: string) => void | Promise<unknown>;
  onShowToast?: (message: string, icon?: React.ReactNode) => void;
}

export function MarkdownViewerModal({
  fileData,
  onClose,
  onImportToNotes,
  onShowToast,
}: MarkdownViewerModalProps) {
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [copied, setCopied] = useState(false);
  const importingRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const renderedRef = useRef<HTMLDivElement>(null);

  const isOpen = fileData !== null;
  useLayoutEffect(() => {
    if (!isOpen) return;
    const previousFocus = document.activeElement;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (!fileData) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fileData, onClose]);

  const stats = useMemo(() => {
    if (!fileData?.content) return { words: 0, chars: 0, lines: 0 };
    const text = fileData.content;
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    const chars = text.length;
    const lines = text.split(/\r?\n/).length;
    return { words, chars, lines };
  }, [fileData?.content]);

  const plainText = /\.txt$/i.test(fileData?.name ?? "");
  const { renderedHtml, hasLocalImages } = useMemo(() => {
    if (!fileData?.content || plainText) return { renderedHtml: "", hasLocalImages: false };
    const { body } = splitFrontmatter(fileData.content);
    const rendered = DOMPurify.sanitize(markdownToTipTapHtml(body), {
      USE_PROFILES: { html: true },
      RETURN_DOM: true,
    });
    if (!rendered) return { renderedHtml: "", hasLocalImages: false };
    // Local paths are relative to the source file, never the WebView origin.
    let hasLocalImages = false;
    for (const image of Array.from(rendered.querySelectorAll("img"))) {
      image.removeAttribute("srcset");
      if (!/^(https?:|data:image\/)/i.test(image.getAttribute("src") ?? "")) {
        hasLocalImages = true;
        image.replaceWith(image.alt || image.getAttribute("src") || "Linked image");
      }
    }
    return { renderedHtml: rendered.innerHTML, hasLocalImages };
  }, [fileData, plainText]);

  useLayoutEffect(() => {
    const blocks = renderedRef.current?.querySelectorAll("pre > code[class]");
    const cleanups: (() => void)[] = [];
    blocks?.forEach((code) => {
      if (!Array.from(code.classList).some(name =>
        name.startsWith("language-") && isMermaidLanguage(name.slice("language-".length))
      )) return;

      const pre = code.parentElement!;
      const preview = document.createElement("div");
      pre.replaceWith(preview);
      const unmount = mountMermaidPreview(preview, code.textContent ?? "");
      cleanups.push(() => {
        unmount();
        preview.replaceWith(pre);
      });
    });
    return () => cleanups.forEach(cleanup => cleanup());
  }, [renderedHtml, viewMode]);

  const docTitle = useMemo(() => {
    if (!fileData) return "Untitled";
    const fallback = fileData.name.replace(/\.(md|markdown|txt)$/i, "").trim() || "Untitled Note";
    if (plainText) return fileData.content.split(/\r?\n|\r/, 1)[0].trim() || fallback;
    const heading = ensureFirstLineHeading(fileData.content, fallback).split(/\r?\n/, 1)[0];
    const title = DOMPurify.sanitize(markdownToTipTapHtml(heading), { RETURN_DOM: true });
    return title?.textContent?.trim() || fallback;
  }, [fileData, plainText]);

  if (!fileData) return null;

  const handleCopy = async () => {
    const copied = await copyToClipboard(fileData.content);
    if (!copied) {
      onShowToast?.("Failed to copy Markdown content to clipboard");
      return;
    }
    setCopied(true);
    onShowToast?.("Copied Markdown content to clipboard", <Check size={14} />);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleImport = async () => {
    if (importingRef.current) return;
    importingRef.current = true;
    try {
      await onImportToNotes(docTitle, fileData.content);
      onClose();
    } catch (error) {
      console.error("Import failed; keeping the preview available", error);
    } finally { importingRef.current = false; }
  };

  return (
    <div className="command-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="md-viewer-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Tab" || !dialogRef.current) return;
          const controls = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(
            'a[href], button, input, select, textarea, [tabindex]',
          )).filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && !control.closest('[hidden]'));
          const lastControl = controls[controls.length - 1];
          const destination = event.shiftKey ? lastControl : controls[0];
          const boundary = event.shiftKey ? controls[0] : lastControl;
          if (destination && event.target === boundary) {
            event.preventDefault();
            destination.focus();
          }
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="md-viewer-heading"
      >
        {/* Tier 1: Main Header (Document identity, badge, close button) */}
        <div className="md-viewer-topbar">
          <div className="md-viewer-header-left">
            <div className="md-viewer-icon-wrapper">
              <FileText size={18} className="text-[var(--color-accent)]" />
            </div>

            <div className="md-viewer-title-box">
              <div className="md-viewer-title-row">
                <h2 id="md-viewer-heading" className="md-viewer-title" title={docTitle}>
                  {docTitle}
                </h2>
                <div className="md-viewer-status-badge">
                  <span className="md-viewer-status-dot" />
                  <span>Preview Only</span>
                </div>
              </div>
              <p className="md-viewer-meta-text" title={fileData.name}>
                <span>{fileData.name}</span>
                <span className="meta-separator">•</span>
                <span>In-Memory</span>
              </p>
            </div>
          </div>

          <div className="md-viewer-header-right">
            <button
              type="button"
              className="md-viewer-tool-btn"
              onClick={() => openSettingsWindow().catch(console.error)}
              title="RayNote Settings (⌘,)"
              aria-label="Settings"
            >
              <Settings size={14} />
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="md-viewer-close-btn"
              onClick={onClose}
              title="Close Preview (Esc)"
              aria-label="Close Preview"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Tier 2: Action Toolbar (View switch, stats, primary actions) */}
        <div className="md-viewer-toolbar">
          <div className="md-viewer-toolbar-left">
            {/* View Mode Segmented Control */}
            <div className="md-viewer-segmented-control">
              <button
                type="button"
                className={`md-viewer-segment ${viewMode === "rendered" ? "is-active" : ""}`}
                onClick={() => setViewMode("rendered")}
                title="Rendered Markdown Preview"
              >
                <Eye size={13} />
                <span>Preview</span>
              </button>
              <button
                type="button"
                className={`md-viewer-segment ${viewMode === "raw" ? "is-active" : ""}`}
                onClick={() => setViewMode("raw")}
                title="Raw Markdown Code"
              >
                <Code2 size={13} />
                <span>Raw</span>
              </button>
            </div>

            {/* Document Statistics Pill */}
            <div className="md-viewer-stats-pill">
              <span>{stats.words.toLocaleString()} words</span>
              <span className="stats-dot">•</span>
              <span>{stats.lines.toLocaleString()} lines</span>
            </div>
          </div>

          <div className="md-viewer-toolbar-right">
            {/* Copy Button */}
            <button
              type="button"
              className="md-viewer-btn md-viewer-copy-btn"
              onClick={handleCopy}
              title="Copy Markdown content to clipboard"
            >
              {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>

            {/* Import to Notes Button */}
            <button
              type="button"
              className="md-viewer-btn md-viewer-import-btn"
              onClick={handleImport}
              title="Save this document permanently into your RayNote notes database"
            >
              <Plus size={14} />
              <span>Import to Notes</span>
            </button>
          </div>
        </div>

        {/* Content Body */}
        <div ref={bodyRef} className="md-viewer-body relative" onClickCapture={event => {
          const link = (event.target as HTMLElement).closest('a');
          if (!link) return;
          const href = link.getAttribute('href');
          if (!href) return;
          event.preventDefault();
          if (href.startsWith('#')) {
            const fragment = href.slice(1);
            if (!fragment || !renderedRef.current) return;
            let targetId: string;
            try {
              targetId = decodeURIComponent(fragment);
            } catch {
              return;
            }
            const rendered = renderedRef.current;
            const ids = new Set<string>();
            for (const element of rendered.querySelectorAll('[id]')) {
              if (element.id === targetId) {
                element.scrollIntoView({ block: "start" });
                return;
              }
              ids.add(element.id);
            }
            for (const heading of rendered.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
              if (heading.id) continue;
              const base = (heading.textContent ?? "").toLowerCase().trim()
                .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
              if (!base) continue;
              let id = base;
              for (let suffix = 1; ids.has(id); suffix++) id = `${base}-${suffix}`;
              if (id === targetId) {
                heading.scrollIntoView({ block: "start" });
                return;
              }
              ids.add(id);
            }
            return;
          }
          if (/^(https?:|mailto:)/i.test(href)) {
            void safeOpenUrl(href).then((opened) => {
              if (!opened) onShowToast?.("Could not open link");
            });
          }
        }}>
          {viewMode === "rendered" && hasLocalImages && (
            <p className="drop-prompt-desc" role="status">Linked images are unavailable in Quick View. Select the originals when importing this note.</p>
          )}
          {viewMode === "rendered" && plainText ? (
            <div className="tiptap md-viewer-rendered" style={{ whiteSpace: "pre-wrap" }}>{fileData.content}</div>
          ) : viewMode === "rendered" ? (
            <div
              ref={renderedRef}
              className="tiptap md-viewer-rendered"
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          ) : (
            <pre className="md-viewer-raw">
              <code>{fileData.content}</code>
            </pre>
          )}
          <DocumentTickSlider scrollContainerRef={bodyRef} />
        </div>

        {/* Footer */}
        <div className="md-viewer-footer">
          <div className="md-viewer-footer-info">
            <ShieldCheck size={13} className="text-emerald-400 flex-shrink-0" />
            <span>Viewing strictly in memory. Your SQLite database remains untouched.</span>
          </div>

          <button
            type="button"
            className="md-viewer-footer-cta"
            onClick={handleImport}
            title="Import note"
          >
            <HardDriveDownload size={13} />
            <span>Want to save this note? Click to import →</span>
          </button>
        </div>
      </div>
    </div>
  );
}
