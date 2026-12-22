import { useState, useLayoutEffect, useRef } from "react";
import { Editor, useEditorState } from "@tiptap/react";
import { Search, ChevronUp, ChevronDown, X, Replace, ArrowRight } from "lucide-react";
import type { SearchStorage } from "../editor/searchExtension";

interface FindBarProps {
  isOpen: boolean;
  onClose: () => void;
  editor: Editor | null;
  readOnly?: boolean;
}

export function FindBar({ isOpen, onClose, editor, readOnly = false }: FindBarProps) {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [showReplace, setShowReplace] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const findBarRef = useRef<HTMLDivElement>(null);
  const selectQueryOnOpen = useRef<string | null>(null);

  // Subscribed via useEditorState so match count and current index update automatically on doc edits & rescans
  const searchState = useEditorState({
    editor,
    selector: (ctx) => {
      const ed = ctx.editor;
      const searchStorage = (ed?.storage as { search?: SearchStorage })?.search;
      return {
        matchCount: searchStorage?.results?.length || 0,
        currentIndex: searchStorage?.currentIndex || 0,
      };
    },
  });

  const matchCount = searchState?.matchCount ?? 0;
  const currentIndex = searchState?.currentIndex ?? 0;

  // Transfer focus before the next keystroke can reach the note.
  useLayoutEffect(() => {
    if (!isOpen) {
      selectQueryOnOpen.current = null;
      editor?.commands.clearSearch();
      return;
    }

    searchInputRef.current?.focus({ preventScroll: true });
    let effectiveQuery = query;
    const selection = editor?.state.selection;
    if (editor && selection && !selection.empty) {
      const text = editor.state.doc.textBetween(selection.from, selection.to, "\n", "\n");
      // A multi-line selection cannot be represented by the single-line search.
      // Clear any previous query too, so Replace cannot target a stale match.
      effectiveQuery = /[\r\n]/.test(text) || text.trim().length >= 60 ? "" : text.trim();
      setQuery(effectiveQuery);
    }
    selectQueryOnOpen.current = effectiveQuery;
    // Find owns the active text range. Do not leave blocks selected behind
    // the match, where Delete or Cut would otherwise target whole paragraphs.
    editor?.chain().clearBlockSelection().setSearchTerm(effectiveQuery, { rememberSelection: true }).run();
  }, [isOpen, editor]);

  useLayoutEffect(() => {
    const input = searchInputRef.current;
    if (input && input.value === selectQueryOnOpen.current) {
      input.select();
      selectQueryOnOpen.current = null;
    }
  }, [isOpen, editor, query]);

  const revealCurrentMatch = () => {
    if (!editor) return;
    // ProseMirror ignores scrollIntoView while the search input owns DOM focus.
    const search = (editor.storage as { search?: SearchStorage }).search;
    const match = search?.results[search.currentIndex];
    const bar = findBarRef.current;
    const viewport = editor.view.dom.closest<HTMLElement>("[data-scroll-container]");
    if (!match || !bar || !viewport) return;

    const bounds = viewport.getBoundingClientRect();
    const top = Math.max(bounds.top, bar.getBoundingClientRect().bottom) + 8;
    const footerFade = parseFloat(getComputedStyle(viewport).getPropertyValue("--footer-fade")) || 0;
    const bottom = bounds.bottom - footerFade - 8;
    if (bottom <= top) return;

    const target = editor.view.coordsAtPos(match.from);
    if (target.top < top || target.bottom > bottom) {
      viewport.scrollTop += (target.top + target.bottom - top - bottom) / 2;
    }
  };

  const handleSearchChange = (val: string) => {
    setQuery(val);
    editor?.commands.setSearchTerm(val);
    revealCurrentMatch();
  };

  const navigateMatch = (direction: "next" | "previous") => {
    if (!editor || matchCount === 0) return;
    const moved = direction === "next"
      ? editor.commands.nextSearchResult()
      : editor.commands.previousSearchResult();
    if (moved) revealCurrentMatch();
  };
  const handleNext = () => navigateMatch("next");
  const handlePrevious = () => navigateMatch("previous");

  const handleReplaceCurrent = () => {
    if (!editor || matchCount === 0) return;
    if (!readOnly && editor.isEditable && editor.commands.replaceCurrentResult(replacement)) revealCurrentMatch();
  };

  const handleReplaceAll = () => {
    if (!editor || matchCount === 0) return;
    if (!readOnly && editor.isEditable && editor.commands.replaceAllResults(replacement)) revealCurrentMatch();
  };

  const handleClose = () => {
    if (editor) {
      editor.commands.clearSearch();
      editor.commands.focus();
    }
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    } else if (e.key === "Enter" && e.target === searchInputRef.current && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (e.shiftKey) {
        handlePrevious();
      } else {
        handleNext();
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div ref={findBarRef} className="find-bar-container" onKeyDown={handleKeyDown}>
      {/* Search row */}
      <div className="find-bar-row">
        <Search size={14} className="find-bar-icon" />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => handleSearchChange(e.target.value)}
          placeholder="Find in note…"
          className="find-bar-input"
        />

        {query.trim() && (
          <span className="find-bar-counter text-[10.5px] [font-weight:500] text-[color:var(--text-muted)]">
            {matchCount > 0 ? `${currentIndex + 1} of ${matchCount}` : "0 matches"}
          </span>
        )}

        <div className="find-bar-actions">
          <button
            type="button"
            className="find-bar-btn"
            onClick={handlePrevious}
            disabled={matchCount === 0}
            title="Previous Match (Shift+Enter)"
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="find-bar-btn"
            onClick={handleNext}
            disabled={matchCount === 0}
            title="Next Match (Enter)"
          >
            <ChevronDown size={14} />
          </button>
          {!readOnly && <button
            type="button"
            className={`find-bar-btn ${showReplace ? "is-active" : ""}`}
            onClick={() => setShowReplace((prev) => !prev)}
            title="Toggle Replace"
          >
            <Replace size={13} />
          </button>}
          <button
            type="button"
            className="find-bar-btn close"
            onClick={handleClose}
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Replace row */}
      {showReplace && !readOnly && (
        <div className="find-bar-row replace-row">
          <ArrowRight size={13} className="find-bar-icon" />
          <input
            type="text"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                handleReplaceCurrent();
              }
            }}
            placeholder="Replace with…"
            className="find-bar-input"
          />
          <div className="find-bar-actions">
            <button
              type="button"
              className="find-replace-action-btn"
              onClick={handleReplaceCurrent}
              disabled={matchCount === 0}
            >
              Replace
            </button>
            <button
              type="button"
              className="find-replace-action-btn"
              onClick={handleReplaceAll}
              disabled={matchCount === 0}
            >
              All
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
