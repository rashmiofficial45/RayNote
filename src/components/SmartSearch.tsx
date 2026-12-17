import { nextMenuIndex, revealMenuItem } from "../lib/menuNavigation";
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
  // A pending query has no selectable rows. An empty array is a completed search.
  const [rows, setResults] = useState<SearchResult[] | null>(cachedRecentNotes);
  const results = rows ?? [];
  const trimmed = query.trim();
  const pendingEnter = useRef(false);
  const [searchError, setSearchError] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);

  useEffect(() => {
    return listenToSettingsSync({
      onCommandsConfigChange: (newConfig) => {
        setCommandsConfig(newConfig || getStoredCommandsConfig());
      },
    });
  }, []);

  const browseHotkey = getCommandHotkey(commandsConfig, "browse", "⌘P").hotkey;

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const requestIdRef = useRef<number>(0);
  const selectionFromPointer = useRef(false);
  const mousePosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const notesRef = useRef(notes);
  notesRef.current = notes;

  function changeQuery(value: string) {
    setQuery(value);
    if (value.trim() === trimmed) return;
    // Invalidate the old request immediately, including the debounce window.
    requestIdRef.current++;
    pendingEnter.current = false;
    setSelectedIndex(0);
    setResults(value.trim() ? null : cachedRecentNotes);
  }

  // Synchronously update recent notes when notes prop changes and query is empty
  useEffect(() => {
    if (!isOpen || query.trim() !== "") return;
    if (notes && notes.length > 0) {
      const mapped = notes.slice(0, 30).map(noteToSearchResult);
      setResults(mapped);
      cachedRecentNotes = mapped;
      setSelectedIndex(0);
    } else if (notes && notes.length === 0) {
      setResults([]);
      cachedRecentNotes = [];
      setSelectedIndex(0);
    }
  }, [isOpen, notes, query]);

  // Focus input and reset query on modal open with instant 0ms note list
  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setSelectedIndex(0);
      if (notes && notes.length > 0) {
        setResults(notes.slice(0, 30).map(noteToSearchResult));
      } else if (cachedRecentNotes.length > 0) {
        setResults(cachedRecentNotes);
      }
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else {
      // Cancel/ignore in-flight searches when palette closes
      pendingEnter.current = false;
      requestIdRef.current++;
      setQuery("");
      setResults(cachedRecentNotes);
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
      const currentNotes = notesRef.current;
      if (currentNotes && currentNotes.length > 0) {
        const mapped = currentNotes.slice(0, 30).map(noteToSearchResult);
        setResults(mapped);
        cachedRecentNotes = mapped;
        setSelectedIndex(0);
      } else if (cachedRecentNotes.length > 0) {
        setResults(cachedRecentNotes);
        setSelectedIndex(0);
      }
      flushEditorNow().then(() => flushSaveQueue()).then(async () => {
        if (requestIdRef.current !== reqId) return;
        const summaries = onRefreshRecents ? await getRecentNotes(30) : undefined;
        const fresh = summaries ? summaries.map(noteToSearchResult) : await getRecentSearchResults(30);
        if (requestIdRef.current !== reqId) return;
        if (summaries) onRefreshRecents?.(summaries);
        cachedRecentNotes = fresh;
        setResults(fresh);
        setSelectedIndex(0);
      }).catch(console.error);
      return;
    }

    // 10ms low-latency debounce: fast backend query across deep SQLite full-text content
    const timer = setTimeout(() => {
      searchDocuments(trimmed, 30)
        .then((res) => {
          if (requestIdRef.current === reqId) {
            setResults(res.slice(0, 30));
            setSelectedIndex(0);
          }
        })
        .catch((err) => {
          console.error("Search error:", err);
          if (requestIdRef.current === reqId) {
            setResults([]);
            setSearchError(true);
            setSelectedIndex(0);
          }
        });
    }, 10);

    return () => clearTimeout(timer);
  }, [trimmed, isOpen]);

  // Hover updates the highlight without moving the list under the pointer.
  useLayoutEffect(() => {
    const pointer = selectionFromPointer.current;
    selectionFromPointer.current = false;
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(`[data-index="${selectedIndex}"]`);
    revealMenuItem(list, row, 0,
      pointer ? "hover" : selectedIndex === 0 ? "first" : undefined);
  }, [selectedIndex, results]);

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
    if (e.key === "ArrowDown") {
      const { repeat } = e;
      e.preventDefault();
      e.stopPropagation();
      if (results.length > 0) {
        setSelectedIndex((prev) => nextMenuIndex(prev, results.length, 1, repeat));
      }
      return;
    }

    if (e.key === "ArrowUp") {
      const { repeat } = e;
      e.preventDefault();
      e.stopPropagation();
      if (results.length > 0) {
        setSelectedIndex((prev) => nextMenuIndex(prev, results.length, -1, repeat));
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
        setSelectedIndex(index);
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
            autoFocus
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
