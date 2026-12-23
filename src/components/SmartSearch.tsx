import { nextMenuIndex } from "../lib/menuNavigation";
import { usePickerSelection } from "./usePickerSelection";
import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import {
  SearchResult,
  NoteSummary,
  searchDocuments,
  getRecentSearchResults,
  getRecentNotes,
  flushEditorNow,
  flushSaveQueue,
} from "../lib/db";
import { createHighlightPattern, getHighlightedSegments } from "../lib/searchRanking";
import { Search, FileText, Pin, X } from "lucide-react";
import { listenToSettingsSync } from "../lib/settingsSync";
import {
  getStoredCommandsConfig,
  getCommandHotkey,
  CommandRow,
} from "../lib/commandsConfig";

export interface SmartSearchProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectNote: (id: string, summaryHint?: NoteSummary) => void;
  activeNoteId?: string | null;
  notes?: NoteSummary[];
  onRefreshRecents?: (notes: NoteSummary[]) => void;
}

// In-memory module cache for instant (0ms) recent notes presentation
let cachedRecentNotes: SearchResult[] = [];

export function clearCachedRecentSearchResults(): void {
  cachedRecentNotes = [];
}

const noteToSearchResult = (n: NoteSummary): SearchResult => ({
  id: n.id,
  title: n.title,
  snippet: n.preview || "",
  score: 1000,
  match_type: "recent",
  updated_at: n.updated_at,
  is_pinned: n.is_pinned,
});

interface SearchPage {
  query: string;
  items: SearchResult[];
  failed?: boolean;
}

export const SmartSearch: React.FC<SmartSearchProps> = ({
  isOpen,
  onClose,
  onSelectNote,
  onRefreshRecents,
  notes,
}) => {
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  // Keep the last ranked page and its highlights together while a newer
  // query is in flight. Never open a note from that out-of-date page.
  const [page, setPage] = useState<SearchPage | null>(null);
  const displayedQuery = page?.query ?? "";
  const pattern = useMemo(() => createHighlightPattern(displayedQuery), [displayedQuery]);
  // A quick backspace may restore the previous text before the new request returns.
  const [pending, setPending] = useState(false);
  // Render supplied summaries on the very first frame, without setting the
  // same list again in an open effect and a query effect.
  const [refresh, setRefresh] = useState<{ source?: NoteSummary[]; items: SearchResult[] } | null>(null);
  const results = useMemo(() => {
    if (!isOpen) return [];
    if (page) return page.items;
    if (refresh && refresh.source === notes) return refresh.items;
    return notes ? notes.slice(0, 30).map(noteToSearchResult) : cachedRecentNotes;
  }, [isOpen, page, refresh, notes]);
  const pendingEnter = useRef(false);
  const pendingMoves = useRef<{ direction: -1 | 1; repeat: boolean }[]>([]);
  // A post-save refresh can reorder recents after the user has started navigating.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIndex = Math.max(0, results.findIndex(row => row.id === selectedId));
  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);

  useEffect(() => {
    return listenToSettingsSync({
      onCommandsConfigChange: (newConfig) => {
        setCommandsConfig(newConfig || getStoredCommandsConfig());
      },
    });
  }, []);

  const browseHotkey = getCommandHotkey(commandsConfig, "browse", "⌘P").hotkey;

  const { listRef, inputRef, selectionFromPointer } = usePickerSelection(isOpen, selectedIndex, results);
  const requestIdRef = useRef<number>(0);
  const mousePosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const notesRef = useRef(notes);
  notesRef.current = notes;

  function changeQuery(value: string) {
    setQuery(value);
    const next = value.trim();
    if (next === trimmed) return;
    // Invalidate the old request immediately, including the debounce window.
    requestIdRef.current++;
    pendingEnter.current = false;
    pendingMoves.current = [];
    setPending(Boolean(next));
    if (!next) {
      setSelectedId(null);
      setPage(null);
    }
  }

  useEffect(() => {
    if (!isOpen) {
      pendingEnter.current = false;
      pendingMoves.current = [];
      setPending(false);
      setQuery("");
      setSelectedId(null);
      setPage(null);
      setRefresh(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const reqId = ++requestIdRef.current;

    // Empty query -> show notes or cached recent documents immediately
    if (!trimmed) {
      flushEditorNow().then(() => flushSaveQueue()).then(async () => {
        if (requestIdRef.current !== reqId) return;
        const summaries = onRefreshRecents ? await getRecentNotes(30) : undefined;
        const fresh = summaries ? summaries.map(noteToSearchResult) : await getRecentSearchResults(30);
        if (requestIdRef.current !== reqId) return;
        cachedRecentNotes = fresh;
        if (summaries) onRefreshRecents?.(summaries);
        // The app owns the list when it supplies both props. Standalone
        // pickers keep their own response until new summaries arrive.
        if (!summaries || !notesRef.current) setRefresh({ source: notesRef.current, items: fresh });
      }).catch(console.error);
      return () => { requestIdRef.current++; };
    }

    // Group edits within roughly one frame before crossing the IPC boundary.
    const timer = setTimeout(() => {
      if (requestIdRef.current !== reqId) return;
      searchDocuments(trimmed, 30)
        .then((res) => {
          if (requestIdRef.current !== reqId) return;
          setPage({ query: trimmed, items: res.slice(0, 30) });
          setPending(false);
          setSelectedId(null);
        })
        .catch((err) => {
          if (requestIdRef.current !== reqId) return;
          console.error("Search error:", err);
          setPage({ query: trimmed, items: [], failed: true });
          setPending(false);
          setSelectedId(null);
        });
    }, 20);

    return () => {
      requestIdRef.current++;
      clearTimeout(timer);
    };
  }, [trimmed, isOpen]);

  const handleSelectCurrent = useCallback(
    (index: number) => {
      if (pending) return;
      const item = results[index];
      if (item) {
        const summary: NoteSummary = {
          id: item.id,
          title: item.title,
          preview: item.snippet || "",
          created_at: item.updated_at,
          updated_at: item.updated_at,
          is_pinned: item.is_pinned,
        };
        onSelectNote(item.id, summary);
        onClose();
      }
    },
    [pending, results, onSelectNote, onClose]
  );

  useLayoutEffect(() => {
    // An arrow key can still arrive between the IPC reply and React committing
    // the new rows. Consume those moves only once that ranking is on screen.
    if (!isOpen || pending || !page) return;
    const index = pendingMoves.current.reduce(
      (i, { direction, repeat }) => nextMenuIndex(i, results.length, direction, repeat), 0
    );
    pendingMoves.current = [];
    if (index) setSelectedId(results[index].id);
    if (!pendingEnter.current) return;
    pendingEnter.current = false;
    handleSelectCurrent(index);
  }, [isOpen, pending, page, results, handleSelectCurrent]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Tab") {
      const modal = inputRef.current?.closest('.smart-search-modal');
      const controls = Array.from(modal?.querySelectorAll<HTMLElement>('input, button:not([disabled])') || []);
      const index = controls.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      e.stopPropagation();
      controls[(index + (e.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const direction = e.key === "ArrowDown" ? 1 : -1;
      const { repeat } = e;
      e.preventDefault();
      e.stopPropagation();
      if (pending) {
        if (!pendingEnter.current) pendingMoves.current.push({ direction, repeat });
      } else if (results.length > 0) {
        setSelectedId(id => {
          const index = Math.max(0, results.findIndex(row => row.id === id));
          return results[nextMenuIndex(index, results.length, direction, repeat)].id;
        });
      }
      return;
    }

    if (e.key === "Enter") {
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      e.stopPropagation();
      if (pending) pendingEnter.current = true;
      else handleSelectCurrent(selectedIndex);
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
  };

  // Only update selection on deliberate mouse movement, never while stationary
  const handleItemMouseMove = (index: number, e: React.MouseEvent) => {
    if (pending) return;
    if (
      e.clientX !== mousePosRef.current.x ||
      e.clientY !== mousePosRef.current.y
    ) {
      mousePosRef.current = { x: e.clientX, y: e.clientY };
      if (selectedIndex !== index) {
        selectionFromPointer.current = true;
        setSelectedId(results[index].id);
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="smart-search-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Document Search"
    >
      <div
        className="smart-search-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Sleek Liquid Glass Search Header */}
        <div className="smart-search-header">
          <Search className="smart-search-icon" size={15} />

          <input
            ref={inputRef}
            type="text"
            className="smart-search-input"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            placeholder="Search notes…"
            spellCheck={false}
          />

          {query && (
            <button
              type="button"
              className="smart-search-clear-btn"
              onClick={() => {
                changeQuery("");
                inputRef.current?.focus();
              }}
              aria-label="Clear search"
            >
              <X size={11} />
            </button>
          )}

          {browseHotkey && (
            <div className="smart-search-badge">
              <span>{browseHotkey}</span>
            </div>
          )}
        </div>

        {/* Minimalist Results List (Strict single-item highlight) */}
        <div className="smart-search-list" ref={listRef} role="listbox" aria-busy={pending}>
          {results.length > 0 ? (
            results.map((item, index) => {
              const isSelected = index === selectedIndex;

              return (
                <div
                  key={item.id}
                  data-index={index}
                  role="option"
                  aria-disabled={pending}
                  aria-selected={isSelected}
                  className={`smart-search-item ${isSelected ? "is-selected" : ""}`}
                  onClick={() => handleSelectCurrent(index)}
                  onMouseMove={(e) => handleItemMouseMove(index, e)}
                >
                  <SearchRowContent item={item} pattern={pattern} />
                </div>
              );
            })
          ) : page ? (
            <div className="smart-search-empty">
              <div className="smart-search-empty-title">{page.failed ? "Search unavailable" : "No notes found"}</div>
              <div className="smart-search-empty-desc">
                {page.failed ? "Please try your search again." : <>No matching documents for &ldquo;{displayedQuery}&rdquo;</>}
              </div>
            </div>
          ) : (
            <div className="smart-search-empty" role="status">
              <FileText size={22} aria-hidden="true" />
              <div className="smart-search-empty-title">No notes yet</div>
              <div className="smart-search-empty-desc">Your notes will appear here as you create them.</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// Reuse the same icon elements when a new ranking only changes highlights.
const pinIcon = <Pin size={13} className="smart-search-pin-icon" />;
const noteIcon = <FileText size={13} />;

// Keystrokes and selection movement only change the outer option, not its content.
const SearchRowContent = React.memo(({ item, pattern }: { item: SearchResult; pattern: RegExp | null }) => (
  <>
    <div className="smart-search-item-icon">
      {item.is_pinned ? pinIcon : noteIcon}
    </div>
    <div className="smart-search-item-body">
      <span className="smart-search-item-title">
      <HighlightText text={item.title || "Untitled"} pattern={pattern} />
      </span>
      {item.snippet && (
        <span className="smart-search-item-snippet">
          <HighlightText text={item.snippet} pattern={pattern} />
        </span>
      )}
    </div>
  </>
));

function HighlightText({ text, pattern }: { text: string; pattern: RegExp | null }) {
  if (!pattern && !text.includes("==")) return text;
  return getHighlightedSegments(text, pattern).map((seg, idx) =>
    seg.isMatch ? <mark key={idx} className="smart-search-highlight">{seg.text}</mark> : seg.text
  );
}
