import { useCodeLanguageMenuLayout } from "./useCodeLanguageMenuLayout";
import { nextMenuIndex, revealMenuItem } from "../lib/menuNavigation";
import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { Editor } from "@tiptap/react";
import { Copy, Check, ChevronDown, Search } from "lucide-react";
import { copyToClipboard } from "../lib/clipboard";
import { POPULAR_LANGUAGES } from "./CodeBlockComponent";
import { blockSelectionPluginKey } from "../extensions/BlockSelection";
import { ensureLanguageLoaded } from "./extensions";

interface FloatingCodeBlockToolbarProps {
  editor: Editor | null;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  zoomLevel?: number;
}

interface ActiveBlockState {
  dom: HTMLElement;
  language: string;
  top: number;
  right: number;
}

export function FloatingCodeBlockToolbar({
  editor,
  scrollContainerRef,
  zoomLevel = 1,
}: FloatingCodeBlockToolbarProps) {
  const [activeBlock, setActiveBlock] = useState<ActiveBlockState | null>(null);
  const [copied, setCopied] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const menuLayout = useCodeLanguageMenuLayout(isOpen, dropdownRef);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const hoveredPreRef = useRef<HTMLElement | null>(null);
  const activeBlockRef = useRef<ActiveBlockState | null>(null);
  const menuMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const selectionFromPointer = useRef(false);
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  activeBlockRef.current = activeBlock;

  // Calculates exact top-right coordinates for a code block element within the zoomed container
  const computePosition = useCallback(
    (preEl: HTMLElement): { top: number; right: number } | null => {
      const container = scrollContainerRef.current;
      if (!container || !preEl || preEl.hidden || !document.body.contains(preEl)) return null;
      // Mermaid owns its diagram actions even while its source is visible.
      if (preEl.closest(".mermaid-block")) return null;

      // The toolbar sits inside the zoomed content wrapper (offsetParent)
      const parentEl =
        (toolbarRef.current?.offsetParent as HTMLElement | null) ||
        (container.firstElementChild as HTMLElement | null);
      if (!parentEl) return null;

      const preRect = preEl.getBoundingClientRect();
      const parentRect = parentEl.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      const zoom = zoomLevel > 0 ? zoomLevel : 1;

      // If the code block is completely scrolled outside visible viewport of the scroll container, hide it
      if (preRect.bottom < containerRect.top + 10 || preRect.top > containerRect.bottom - 10) {
        return null;
      }

      // Exact pixel position inside parentEl, normalized for zoom
      const top = (preRect.top - parentRect.top) / zoom + 4;
      const right = (parentRect.right - preRect.right) / zoom + 8;

      return { top, right };
    },
    [scrollContainerRef, zoomLevel]
  );

  // Find the code block enclosing the current cursor selection
  const getCursorCodeBlock = useCallback((): { preEl: HTMLElement; lang: string } | null => {
    if (!editor || editor.isDestroyed) return null;
    const { $from } = editor.state.selection;
    for (let d = $from.depth; d >= 0; d--) {
      const n = $from.node(d);
      if (n && n.type.name === "codeBlock") {
        const blockPos = $from.before(d);
        try {
          const domNode = editor.view.nodeDOM(blockPos) as HTMLElement | null;
          const preEl = domNode?.tagName === "PRE" ? domNode : domNode?.querySelector("pre");
          if (preEl && document.body.contains(preEl)) {
            return { preEl: preEl as HTMLElement, lang: n.attrs.language || "bash" };
          }
        } catch {}
        break;
      }
    }
    return null;
  }, [editor]);

  // Synchronize toolbar position and visibility
  const syncToolbar = useCallback(() => {
    if (!editor || editor.isDestroyed) {
      if (activeBlockRef.current) setActiveBlock(null);
      return;
    }

    // If text selection is active or blocks are selected in block selection mode, toolbar should not appear
    if (!editor.state.selection.empty) {
      if (activeBlockRef.current) {
        setActiveBlock(null);
      }
      return;
    }

    const blockPluginState = blockSelectionPluginKey.getState(editor.state);
    if (blockPluginState && blockPluginState.selectedPositions.length > 0) {
      if (activeBlockRef.current) {
        setActiveBlock(null);
      }
      return;
    }

    const showBlock = (dom: HTMLElement, language: string, { top, right }: { top: number; right: number }) => {
      const current = activeBlockRef.current;
      // Scrolling moves the toolbar with its block. Ignore subpixel rounding when
      // converting both rectangles back into the same content coordinates.
      if (current?.dom === dom && current.language === language &&
          Math.abs(current.top - top) < 0.5 && Math.abs(current.right - right) < 0.5) return;
      setActiveBlock({ dom, language, top, right });
    };

    // 1. If dropdown is open, keep current code block anchored if still valid
    if (isOpen && activeBlockRef.current?.dom) {
      const dom = activeBlockRef.current.dom;
      if (document.body.contains(dom)) {
        const coords = computePosition(dom);
        if (coords) {
          showBlock(dom, activeBlockRef.current.language, coords);
          return;
        }
      }
      // If code block was removed or scrolled out of view, close dropdown & hide
      setIsOpen(false);
      setActiveBlock(null);
      return;
    }

    // 2. Prioritize block under cursor (text caret)
    const cursorBlock = getCursorCodeBlock();
    if (cursorBlock && document.body.contains(cursorBlock.preEl)) {
      const coords = computePosition(cursorBlock.preEl);
      if (coords) {
        showBlock(cursorBlock.preEl, cursorBlock.lang, coords);
        return;
      }
    }

    // If text cursor has moved away, verify if mouse pointer is genuinely still over the block
    if (hoveredPreRef.current && lastMousePosRef.current) {
      const elAtPoint = document.elementFromPoint(
        lastMousePosRef.current.x,
        lastMousePosRef.current.y
      );
      if (
        !elAtPoint ||
        (!hoveredPreRef.current.contains(elAtPoint) &&
          !toolbarRef.current?.contains(elAtPoint))
      ) {
        hoveredPreRef.current = null;
      }
    }

    // 3. Check block hovered by mouse
    const hoveredEl = hoveredPreRef.current;
    if (hoveredEl && document.body.contains(hoveredEl)) {
      let lang = "bash";
      try {
        const nodePos = editor.view.posAtDOM(hoveredEl, 0);
        const resolved = editor.state.doc.resolve(nodePos);
        for (let d = resolved.depth; d >= 0; d--) {
          const n = resolved.node(d);
          if (n?.type.name === "codeBlock") {
            lang = n.attrs.language || "bash";
            break;
          }
        }
      } catch {}

      const coords = computePosition(hoveredEl);
      if (coords) {
        showBlock(hoveredEl, lang, coords);
        return;
      }
    }

    // 4. Neither cursor in code block nor hovering -> HIDE IMMEDIATELY
    if (activeBlockRef.current) {
      setActiveBlock(null);
    }
    if (isOpen) {
      setIsOpen(false);
    }
  }, [editor, isOpen, computePosition, getCursorCodeBlock]);

  // Listen for editor updates (typing, deleting, formatting) and selection updates
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;

    editor.on("selectionUpdate", syncToolbar);
    editor.on("update", syncToolbar);

    return () => {
      editor.off("selectionUpdate", syncToolbar);
      editor.off("update", syncToolbar);
    };
  }, [editor, syncToolbar]);

  // Listen for scroll & window resize
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    let rafId: number | null = null;
    const handleScrollOrResize = () => {
      if (rafId !== null || !editor || editor.isDestroyed) return;
      if (!activeBlockRef.current && !hoveredPreRef.current &&
          !editor.state.selection.$from.parent.type.spec.code) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncToolbar();
      });
    };

    container.addEventListener("scroll", handleScrollOrResize, { passive: true });
    window.addEventListener("resize", handleScrollOrResize, { passive: true });

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      container.removeEventListener("scroll", handleScrollOrResize);
      window.removeEventListener("resize", handleScrollOrResize);
    };
  }, [editor, scrollContainerRef, syncToolbar]);

  // Track mouse pointer over code blocks and toolbar
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const handlePointerMove = (e: PointerEvent) => {
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      const target = e.target as HTMLElement | null;
      if (!target) return;

      // If mouse is inside toolbar or dropdown, keep toolbar active
      if (toolbarRef.current?.contains(target)) {
        return;
      }

      const pre = target.closest("pre.notefast-code-block") as HTMLElement | null;
      if (pre !== hoveredPreRef.current) {
        hoveredPreRef.current = pre;
        syncToolbar();
      }
    };

    const handlePointerLeave = () => {
      if (hoveredPreRef.current) {
        hoveredPreRef.current = null;
        syncToolbar();
      }
    };

    const handleWindowMouseOut = (e: MouseEvent) => {
      if (!e.relatedTarget) {
        hoveredPreRef.current = null;
        syncToolbar();
      }
    };

    const handleWindowBlur = () => {
      hoveredPreRef.current = null;
      syncToolbar();
    };

    container.addEventListener("pointermove", handlePointerMove, { passive: true });
    container.addEventListener("pointerleave", handlePointerLeave, { passive: true });
    window.addEventListener("mouseout", handleWindowMouseOut);
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      container.removeEventListener("pointermove", handlePointerMove);
      container.removeEventListener("pointerleave", handlePointerLeave);
      window.removeEventListener("mouseout", handleWindowMouseOut);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [scrollContainerRef, syncToolbar]);

  // Re-observe activeBlock DOM mutations / resizing
  useEffect(() => {
    if (!activeBlock?.dom) return;

    const ro = new ResizeObserver(() => {
      syncToolbar();
    });

    ro.observe(activeBlock.dom);
    return () => ro.disconnect();
  }, [activeBlock?.dom, syncToolbar]);

  // Copy code handler
  const handleCopy = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeBlock?.dom) return;

      const codeEl = activeBlock.dom.querySelector("code");
      const text = codeEl?.textContent || activeBlock.dom.textContent || "";
      if (text) {
        copyToClipboard(text).then((success) => {
        if (!success) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        });
      }
    },
    [activeBlock]
  );

  const currentLang = (activeBlock?.language || "bash").toLowerCase();

  const currentOption = useMemo(() => {
    return POPULAR_LANGUAGES.find((l) => l.value.toLowerCase() === currentLang);
  }, [currentLang]);

  const displayLabel = currentOption
    ? currentOption.label
    : currentLang
    ? currentLang.charAt(0).toUpperCase() + currentLang.slice(1)
    : "Bash";

  const filteredLanguages = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return POPULAR_LANGUAGES;
    return POPULAR_LANGUAGES.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        item.ext.toLowerCase().includes(q)
    );
  }, [searchQuery]);

  const toggleDropdown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      setIsOpen((prev) => {
        const willOpen = !prev;
        if (willOpen) {
          setSearchQuery("");
          const activeIdx = POPULAR_LANGUAGES.findIndex(
            (l) => l.value.toLowerCase() === currentLang
          );
          setSelectedIndex(activeIdx >= 0 ? activeIdx : 0);
        }
        return willOpen;
      });
    },
    [currentLang]
  );

  const handleSelectLanguage = useCallback(
    async (langValue: string, e?: React.MouseEvent | React.KeyboardEvent) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (!editor || !activeBlock?.dom) return;

      const sourceDoc = editor.state.doc;
      const sourceDom = activeBlock.dom;
      try {
        // A single editor may switch documents while a lazy grammar import is loading.
        await ensureLanguageLoaded(langValue);
        if (editor.isDestroyed || editor.state.doc !== sourceDoc ||
            activeBlockRef.current?.dom !== sourceDom || !document.body.contains(sourceDom)) return;
        const pos = editor.view.posAtDOM(activeBlock.dom, 0);
        const resolved = editor.state.doc.resolve(pos);
        let blockPos = pos;
        for (let d = resolved.depth; d >= 0; d--) {
          const n = resolved.node(d);
          if (n && n.type.name === "codeBlock") {
            blockPos = resolved.before(d);
            break;
          }
        }
        const node = editor.state.doc.nodeAt(blockPos);
        if (node && node.type.name === "codeBlock") {
          const tr = editor.state.tr.setNodeMarkup(blockPos, null, {
            ...node.attrs,
            language: langValue,
          });
          editor.view.dispatch(tr);
        }
      } catch (err) {
        console.error("Failed to update code block language:", err);
        return;
      }

      setActiveBlock((prev) => (prev ? { ...prev, language: langValue } : null));
      setIsOpen(false);
      editor.view.focus();
    },
    [editor, activeBlock]
  );

  // Close dropdown when clicking outside
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        requestAnimationFrame(() => {
          syncToolbar();
        });
      }
    };

    document.addEventListener("mousedown", handleClickOutside, true);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside, true);
    };
  }, [isOpen, syncToolbar]);

  // Focus search input on open
  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  // Keyboard navigation inside dropdown
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!isOpen) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
        editor?.view?.focus();
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setSelectedIndex((prev) => nextMenuIndex(prev, filteredLanguages.length, 1, e.repeat));
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setSelectedIndex((prev) => nextMenuIndex(prev, filteredLanguages.length, -1, e.repeat));
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const target = filteredLanguages[selectedIndex];
        if (target) {
          handleSelectLanguage(target.value, e);
        }
      }
    },
    [isOpen, filteredLanguages, selectedIndex, handleSelectLanguage, editor]
  );

  useLayoutEffect(() => {
    const pointer = selectionFromPointer.current;
    selectionFromPointer.current = false;
    const list = menuRef.current;
    if (!isOpen || !list) return;
    const row = list.querySelectorAll<HTMLElement>(".code-lang-item")[selectedIndex];
    revealMenuItem(list, row, 0,
      pointer ? "hover" : selectedIndex === 0 ? "first" : undefined);
  }, [selectedIndex, isOpen, filteredLanguages]);

  if (!activeBlock || !document.body.contains(activeBlock.dom)) return null;

  return (
    <div
      ref={toolbarRef}
      className="floating-code-block-toolbar"
      style={{
        position: "absolute",
        top: `${activeBlock.top}px`,
        right: `${activeBlock.right}px`,
        zIndex: 35,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="code-block-header-right">
        <div className="code-block-lang-dropdown" ref={dropdownRef}>
          <button
            type="button"
            onMouseDown={(e) => {
              e.stopPropagation();
            }}
            onClick={toggleDropdown}
            className={`code-block-lang-btn ${isOpen ? "is-active" : ""}`}
            aria-label="Select code block language"
            aria-expanded={isOpen}
          >
            <span>{displayLabel}</span>
            <ChevronDown
              size={9}
              strokeWidth={2.2}
              className={`code-block-chevron transition-transform duration-150 ${
                isOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {isOpen && (
            <div
              className={`slash-command-menu code-lang-liquid-menu ${
                menuLayout?.upward ? "is-upward" : ""
              }`}
              style={menuLayout?.style}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={handleKeyDown}
              role="listbox"
            >
              <div className="code-lang-search-box" onMouseDown={(e) => e.stopPropagation()}>
                <Search size={9} className="code-lang-search-icon" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSelectedIndex(0);
                  }}
                  placeholder="Search language..."
                  className="code-lang-search-input"
                  onKeyDown={handleKeyDown}
                />
              </div>

              <div
                className="code-lang-items-container"
                ref={menuRef}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {filteredLanguages.length === 0 ? (
                  <div className="slash-command-empty">No languages found</div>
                ) : (
                  filteredLanguages.map((lang, idx) => {
                    const isCurrent = lang.value.toLowerCase() === currentLang;
                    const isHighlighted = idx === selectedIndex;
                    return (
                      <button
                        key={lang.value}
                        type="button"
                        className={`slash-command-item code-lang-item ${
                          isHighlighted ? "is-selected" : ""
                        } ${isCurrent ? "is-current-active" : ""}`}
                        onMouseDown={(e) => {
                          e.stopPropagation();
                        }}
                        onClick={(e) => handleSelectLanguage(lang.value, e)}
                        onMouseMove={(e) => {
                          if (!menuMousePosRef.current) {
                            menuMousePosRef.current = { x: e.clientX, y: e.clientY };
                            return;
                          }
                          const dx = Math.abs(e.clientX - menuMousePosRef.current.x);
                          const dy = Math.abs(e.clientY - menuMousePosRef.current.y);
                          if (dx > 2 || dy > 2) {
                            menuMousePosRef.current = { x: e.clientX, y: e.clientY };
                            if (selectedIndex !== idx) {
                              selectionFromPointer.current = true;
                              setSelectedIndex(idx);
                            }
                          }
                        }}
                      >
                        <div className="slash-command-item-icon code-lang-icon-cell">
                          {isCurrent ? (
                            <Check size={8.5} strokeWidth={2.8} />
                          ) : (
                            <span className="code-lang-dot" />
                          )}
                        </div>
                        <span className="slash-command-item-title">{lang.label}</span>
                        <span className="slash-command-item-badge">.{lang.ext}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>

        <button
          type="button"
          onMouseDown={(e) => {
            e.stopPropagation();
          }}
          onClick={handleCopy}
          className={`code-block-copy-btn ${copied ? "is-copied" : ""}`}
          aria-label={copied ? "Copied code" : "Copy code"}
        >
          {copied ? (
            <Check size={11} strokeWidth={2.2} className="text-emerald-400" />
          ) : (
            <Copy size={11} strokeWidth={1.8} />
          )}
        </button>
      </div>
    </div>
  );
}
