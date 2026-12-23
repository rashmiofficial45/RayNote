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
import { getHighlightedSegments } from "../lib/searchRanking";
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

export const SmartSearch: React.FC<SmartSearchProps> = ({
  isOpen,
  onClose,
  onSelectNote,
  onRefreshRecents,
  notes,
}) => {
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  const [searchResults, setResults] = useState<SearchResult[] | null>(null);
  // Render supplied summaries on the very first frame, without setting the
  // same list again in an open effect and a query effect.
  const [refresh, setRefresh] = useState<{ source?: NoteSummary[]; items: SearchResult[] } | null>(null);
  const rows = useMemo(() => {
    if (!isOpen) return null;
    if (trimmed) return searchResults;
    if (refresh && refresh.source === notes) return refresh.items;
    return notes ? notes.slice(0, 30).map(noteToSearchResult) : cachedRecentNotes;
  }, [isOpen, trimmed, searchResults, refresh, notes]);
  const results = rows ?? [];
  const pendingEnter = useRef(false);
  const [searchError, setSearchError] = useState(false);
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

  const { listRef, inputRef, selectionFromPointer } = usePickerSelection(isOpen, selectedIndex, rows);
  const requestIdRef = useRef<number>(0);
  const mousePosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const notesRef = useRef(notes);
  notesRef.current = notes;

  function changeQuery(value: string) {
    setQuery(value);
    if (value.trim() === trimmed) return;
    // Invalidate the old request immediately, including the debounce window.
    requestIdRef.current++;
    pendingEnter.current = false;
    setSelectedId(null);
    setResults(null);
    setRefresh(null);
  }

  useEffect(() => {
    if (!isOpen) {
      pendingEnter.current = false;
      setQuery("");
      setSelectedId(null);
      setResults(null);
      setRefresh(null);
    }
  }, [isOpen]);

  // Real-time query execution with 0ms instant local match + fast FTS5 backend
  useEffect(() => {
    if (!isOpen) {
      requestIdRef.current++;
      return;
    }

    setSearchError(false);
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
      return;
    }

    // 10ms low-latency debounce: fast backend query across deep SQLite full-text content
    const timer = setTimeout(() => {
      searchDocuments(trimmed, 30)
        .then((res) => {
          if (requestIdRef.current === reqId) {
            setResults(res.slice(0, 30));
            setSelectedId(null);
          }
        })
        .catch((err) => {
          console.error("Search error:", err);
          if (requestIdRef.current === reqId) {
            setResults([]);
            setSearchError(true);
            setSelectedId(null);
          }
        });
    }, 10);

    return () => clearTimeout(timer);
  }, [trimmed, isOpen]);

  const handleSelectCurrent = useCallback(
    (index: number) => {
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
    [results, onSelectNote, onClose]
  );

  useLayoutEffect(() => {
    if (!isOpen || rows === null || !pendingEnter.current) return;
    pendingEnter.current = false;
    if (rows.length) handleSelectCurrent(0);
  }, [isOpen, rows, handleSelectCurrent]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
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
      if (results.length > 0) {
        setSelectedId(id => {
          const index = Math.max(0, results.findIndex(row => row.id === id));
          return results[nextMenuIndex(index, results.length, direction, repeat)].id;
        });
      }
      return;
    }

    if (e.key === "Enter") {
      if (e.nativeEvent.isComposing || e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      e.stopPropagation();
      if (rows === null) pendingEnter.current = true;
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
        <div className="smart-search-list" ref={listRef} role="listbox" aria-busy={rows === null}>
          {rows === null ? (
            <div className="smart-search-empty" role="status">Searching…</div>
          ) : results.length > 0 ? (
            results.map((item, index) => {
              const isSelected = index === selectedIndex;

              return (
                <div
                  key={item.id}
                  data-index={index}
                  role="option"
                  aria-selected={isSelected}
                  className={`smart-search-item ${isSelected ? "is-selected" : ""}`}
                  onClick={() => handleSelectCurrent(index)}
                  onMouseMove={(e) => handleItemMouseMove(index, e)}
                >
                  <div className="smart-search-item-icon">
                    {item.is_pinned ? (
                      <Pin size={13} className="smart-search-pin-icon" />
                    ) : (
                      <FileText size={13} />
                    )}
                  </div>

                  <div className="smart-search-item-body">
                    <span className="smart-search-item-title">
                      <HighlightText text={item.title || "Untitled"} query={query} />
                    </span>

                    {item.snippet && (
                      <span className="smart-search-item-snippet">
                        <HighlightText text={item.snippet} query={query} />
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          ) : query.trim() !== "" ? (
            <div className="smart-search-empty">
              <div className="smart-search-empty-title">{searchError ? "Search unavailable" : "No notes found"}</div>
              <div className="smart-search-empty-desc">
                {searchError ? "Please try your search again." : <>No matching documents for &ldquo;{query}&rdquo;</>}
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

/**
 * Fast memoized highlight component
 */
const HighlightText: React.FC<{ text: string; query: string }> = React.memo(
  ({ text, query }) => {
    const segments = useMemo(
      () => getHighlightedSegments(text, query),
      [text, query]
    );

    return (
      <>
        {segments.map((seg, idx) =>
          seg.isMatch ? (
            <mark key={idx} className="smart-search-highlight">
              {seg.text}
            </mark>
          ) : (
            <span key={idx}>{seg.text}</span>
          )
        )}
      </>
    );
  }
);
