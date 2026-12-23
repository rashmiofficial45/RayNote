import { Extension, CommandProps } from "@tiptap/react";
import { Plugin, PluginKey, TextSelection, type SelectionBookmark } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { Fragment, Node as ProseMirrorNode, type Slice } from "@tiptap/pm/model";
import { ReplaceStep, StepMap } from "@tiptap/pm/transform";
import { closeHistory } from "@tiptap/pm/history";
import { isMermaidLanguage } from "./mermaidPreview";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    search: {
      setSearchTerm: (term: string, options?: { rememberSelection: boolean }) => ReturnType;
      nextSearchResult: () => ReturnType;
      previousSearchResult: () => ReturnType;
      clearSearch: () => ReturnType;
      replaceCurrentResult: (replacement: string) => ReturnType;
      replaceAllResults: (replacement: string) => ReturnType;
    };
  }
}

export interface SearchMatch {
  from: number;
  to: number;
}

export interface SearchStorage {
  searchTerm: string;
  currentIndex: number;
  results: SearchMatch[];
  // Track only the active range through edits until the next full scan.
  activeMatch: SearchMatch | null;
  // A bookmark holds offsets, without retaining the document behind a Selection.
  selectionBeforeFind: SelectionBookmark | null;
  // ProseMirror nodes are immutable. Discard the reference on the first edit.
  matchedDoc: ProseMirrorNode | null;
}

function firstAtOrAfter(lo: number, hi: number, pos: number, position: (index: number) => number) {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (position(mid) < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Matches are in document order, including when a hit crosses multiple marks.
function lowerBound(results: SearchMatch[], pos: number) {
  return firstAtOrAfter(0, results.length, pos, i => results[i].from);
}

function activeIndex(results: SearchMatch[], active: SearchMatch | null) {
  if (!active) return -1;
  const index = lowerBound(results, active.from);
  const hit = results[index];
  return hit?.from === active.from && hit.to === active.to ? index : -1;
}

export const searchPluginKey = new PluginKey("searchPlugin");

function highlight({ from, to }: SearchMatch, active: boolean) {
  return Decoration.inline(from, to, {
    class: active ? "search-match search-match-active" : "search-match",
  });
}

// One span per hit can turn a single letter into thousands of DOM mutations.
// Only the paint window is bounded. Selection, counts and Replace All always
// operate on the complete set of matches.
const FULL_HIGHLIGHT_LIMIT = 300;
const OVERSCAN = 48;

function visibleHits(view: EditorView, viewport: HTMLElement, results: SearchMatch[]) {
  const box = viewport.getBoundingClientRect();
  const content = view.dom.getBoundingClientRect();
  const top = Math.max(box.top, content.top);
  const bottom = Math.min(box.bottom, content.bottom);
  if (bottom <= top || content.width < 2) return null;
  // Sample inside the text column. A hit in the padding resolves to the
  // beginning/end of the entire block, even for a book-length paragraph.
  const left = (content.left + content.right) / 2;
  const start = view.posAtCoords({ left, top: top + 1 });
  const end = view.posAtCoords({ left, top: bottom - 1 });
  if (!start || !end) return null;
  // Include a match that starts above the first visible line.
  const first = Math.max(0, lowerBound(results, Math.min(start.pos, end.pos)) - 1);
  const last = lowerBound(results, Math.max(start.pos, end.pos) + 1);
  // A single unwrapped code line may span thousands of screen widths.
  // The points above/below it resolve to the ends of the entire line.
  if (last - first > FULL_HIGHLIGHT_LIMIT) {
    const a = view.coordsAtPos(results[first].from);
    const b = view.coordsAtPos(results[last - 1].from);
    if (a.top === b.top && b.left - a.left > content.width) {
      // WebKit hit-testing can snap to the end of very long text nodes.
      // Search by the measured x positions of the hits instead.
      const x = (i: number) => view.coordsAtPos(results[i].from).left;
      return {
        first: firstAtOrAfter(first, last, box.left, x),
        end: firstAtOrAfter(first, last, box.right, x),
      };
    }
  }
  return { first, end: last };
}

export const SearchExtension = Extension.create<Record<string, never>, SearchStorage>({
  name: "search",

  addStorage() {
    return {
      searchTerm: "",
      currentIndex: 0,
      results: [],
      activeMatch: null,
      selectionBeforeFind: null,
      matchedDoc: null,
    };
  },

  addCommands() {
    // Reuse offsets only for this exact immutable document and search term.
    // During the edit debounce or a command chain the document may differ.
    const currentResults = (doc: ProseMirrorNode) => this.storage.matchedDoc === doc
      ? this.storage.results : findMatches(doc, this.storage.searchTerm);
    const update = (tr: CommandProps["tr"], results: SearchMatch[], index: number, replacement = false) => {
      // A command chain may have already changed the query, document or index.
      // Only patch a set that is known to describe the same results.
      const previousIndex = results === this.storage.results && !tr.getMeta(searchPluginKey) && !tr.docChanged
        ? this.storage.currentIndex : undefined;
      this.storage.results = results;
      this.storage.matchedDoc = this.storage.searchTerm.trim() ? tr.doc : null;
      this.storage.currentIndex = results.length ? index % results.length : 0;
      const match = results[this.storage.currentIndex];
      this.storage.activeMatch = match ?? null;
      if (match) {
        tr.setSelection(TextSelection.create(tr.doc, match.from, match.to));
        tr.scrollIntoView();
      }
      // Read the current viewport before modifying the DOM, so the first
      // paint doesn't need a second round of decoration and layout work.
      let visible;
      if (previousIndex === undefined && results.length > FULL_HIGHLIGHT_LIMIT &&
          !tr.docChanged && !this.editor.isDestroyed) {
        const view = this.editor.view;
        const viewport = view.dom.closest<HTMLElement>("[data-scroll-container]");
        if (viewport && view.state.doc === tr.doc) visible = visibleHits(view, viewport, results);
      }
      tr.setMeta(searchPluginKey, { update: true, replacement, previousIndex, visible });
    };
    const navigate = (step: number) => ({ tr, dispatch }: CommandProps) => {
      const results = currentResults(tr.doc);
      if (!results.length) return false;
      if (dispatch) {
        const index = (this.storage.currentIndex + step + results.length) % results.length;
        update(tr, results, index);
      }
      return true;
    };
    return {
      setSearchTerm: (term: string, options) => ({ tr, dispatch }: CommandProps) => {
        if (dispatch) {
          if (options?.rememberSelection) this.storage.selectionBeforeFind = tr.selection.getBookmark();
          const results = term === this.storage.searchTerm ? currentResults(tr.doc) : findMatches(tr.doc, term);
          this.storage.searchTerm = term;
          const selected = options?.rememberSelection && !tr.selection.empty
            ? lowerBound(results, tr.selection.from) : 0;
          update(tr, results, results[selected]?.to <= tr.selection.to ? selected : 0);
        }
        return true;
      },
      nextSearchResult: () => navigate(1),
      previousSearchResult: () => navigate(-1),
      clearSearch: () => ({ tr, dispatch }: CommandProps) => {
        if (dispatch) {
          const bookmark = this.storage.selectionBeforeFind;
          this.storage.selectionBeforeFind = null;
          if (bookmark) {
            const original = bookmark.map(tr.mapping).resolve(tr.doc);
            if (!original.eq(tr.selection)) tr.setSelection(original).scrollIntoView();
          }
          this.storage.searchTerm = "";
          update(tr, [], 0);
        }
        return true;
      },
      replaceCurrentResult: (replacement: string) => ({ tr, dispatch }: CommandProps) => {
        // The view's rescan is debounced while typing; destructive commands must use fresh offsets.
        const results = currentResults(tr.doc);
        const index = activeIndex(results, this.storage.activeMatch);
        // The highlighted occurrence may have been removed during the debounce.
        // Never silently substitute a neighbouring occurrence at the old index.
        if (index < 0) return false;
        if (dispatch) {
          closeHistory(tr);
          const match = results[index];
          tr.insertText(replacement, match.from, match.to);
          const remaining = findMatches(tr.doc, this.storage.searchTerm);
          // The replacement can itself match. Advance beyond it before wrapping.
          update(tr, remaining, lowerBound(remaining, match.from + replacement.length), true);
        }
        return true;
      },
      replaceAllResults: (replacement: string) => ({ tr, dispatch }: CommandProps) => {
        const results = currentResults(tr.doc);
        if (!results.length) return false;
        if (dispatch) {
          closeHistory(tr);
          const active = results[Math.min(this.storage.currentIndex, results.length - 1)];
          if (results.length === 1) {
            tr.insertText(replacement, results[0].from, results[0].to);
          } else {
            replaceMatches(tr, results, replacement);
          }
          // Returning focus to the editor must not select the span between hits.
          const map = tr.mapping.maps[tr.mapping.maps.length - 1];
          tr.setSelection(TextSelection.create(tr.doc, map.map(active.to)));
          update(tr, findMatches(tr.doc, this.storage.searchTerm), 0, true);
        }
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const extension = this;
    let painted = { first: 0, end: 0 };
    const inWindow = (index: number) => index >= painted.first && index < painted.end;
    return [
      new Plugin({
        key: searchPluginKey,
        appendTransaction(transactions, _oldState, newState) {
          // Keep subsequent typing out of the replacement undo event.
          if (transactions.some(tr => tr.getMeta(searchPluginKey)?.replacement)) {
            return closeHistory(newState.tr);
          }
          return null;
        },
        state: {
          init() {
            return DecorationSet.empty;
          },
          apply(tr, oldSet, _oldState, newState) {
            const { searchTerm, currentIndex, selectionBeforeFind } = extension.storage;
            const meta = tr.getMeta(searchPluginKey);
            if (selectionBeforeFind) {
              // Follow explicit editor selections and in-place note swaps. Find's
              // own navigation is temporary, but its replacements shift offsets.
              if (!meta?.update && (tr.selectionSet || tr.getMeta("preventUpdate") !== undefined)) {
                extension.storage.selectionBeforeFind = tr.selection.getBookmark();
              } else if (tr.docChanged) {
                extension.storage.selectionBeforeFind = selectionBeforeFind.map(tr.mapping);
              }
            }
            // Inactive search: return DecorationSet.empty in O(1)
            if (!searchTerm || !searchTerm.trim()) {
              return DecorationSet.empty;
            }

            // Map the old decorations until the debounced rescan.
            if (tr.docChanged && !meta?.update) {
              extension.storage.matchedDoc = null;
              const active = extension.storage.activeMatch;
              if (active) {
                extension.storage.activeMatch = {
                  from: tr.mapping.map(active.from, 1),
                  to: tr.mapping.map(active.to, -1),
                };
              }
              return oldSet.map(tr.mapping, tr.doc);
            }

            // Explicit search update (query change, next/prev navigation, or debounced rescan dispatch)
            if (meta?.update) {
              const results = extension.storage.results;
              if (results.length === 0) {
                return DecorationSet.empty;
              }

              if (meta.previousIndex !== undefined && !tr.docChanged) {
                if (meta.previousIndex === currentIndex) return oldSet;
                const previous = results[meta.previousIndex];
                const current = results[currentIndex];
                const remove = [highlight(previous, true)];
                const add = [highlight(current, true)];
                if (inWindow(currentIndex)) remove.push(highlight(current, false));
                if (inWindow(meta.previousIndex)) add.push(highlight(previous, false));
                return oldSet.remove(remove).add(newState.doc, add);
              }
              const range = meta.visible ?? { first: currentIndex, end: currentIndex + 1 };
              painted = results.length <= FULL_HIGHLIGHT_LIMIT
                ? { first: 0, end: results.length }
                : { first: Math.max(0, range.first - OVERSCAN), end: Math.min(results.length, range.end + OVERSCAN) };
              const decorations = [];
              for (let i = painted.first; i < painted.end; i++) {
                decorations.push(highlight(results[i], i === currentIndex));
              }
              if (!inWindow(currentIndex)) decorations.push(highlight(results[currentIndex], true));
              return DecorationSet.create(newState.doc, decorations);
            }

            return oldSet;
          },
        },
        view(view) {
          let debounceTimer: ReturnType<typeof setTimeout> | null = null;
          let viewport: HTMLElement | null = null;
          let resize: ResizeObserver | undefined;
          let frame = 0;
          let lastResults: SearchMatch[] | null = null;
          const schedule = () => {
            if (frame) return;
            frame = requestAnimationFrame(() => {
              frame = 0;
              const { results, matchedDoc } = extension.storage;
              if (!viewport || view.isDestroyed || matchedDoc !== view.state.doc) return;
              const visible = visibleHits(view, viewport, results);
              if (!visible || (visible.first >= painted.first && visible.end <= painted.end)) return;
              view.dispatch(view.state.tr.setMeta(searchPluginKey, { update: true, visible }));
            });
          };
          const stop = () => {
            viewport?.removeEventListener("scroll", schedule, true);
            resize?.disconnect();
            if (frame) cancelAnimationFrame(frame);
            frame = 0;
            viewport = null;
            lastResults = null;
          };

          return {
            update(view, prevState) {
              const { results } = extension.storage;
              if (results.length <= FULL_HIGHLIGHT_LIMIT) {
                if (viewport) stop();
              } else if (results !== lastResults) {
                // EditorContent is mounted after plugin creation.
                if (!viewport) {
                  viewport = view.dom.closest("[data-scroll-container]");
                  viewport?.addEventListener("scroll", schedule, { passive: true, capture: true });
                  if (viewport && typeof ResizeObserver !== "undefined") {
                    resize = new ResizeObserver(schedule);
                    resize.observe(viewport);
                    resize.observe(view.dom);
                  }
                }
                if (viewport) {
                  lastResults = results;
                  schedule();
                }
              }
              const term = extension.storage.searchTerm;
              if (!term || !term.trim() || extension.storage.matchedDoc === view.state.doc) {
                if (debounceTimer) {
                  clearTimeout(debounceTimer);
                  debounceTimer = null;
                }
                return;
              }

              // When document changes during active search, debounce full match re-scan by ~150ms in plugin view
              if (view.state.doc !== prevState.doc) {
                if (debounceTimer) {
                  clearTimeout(debounceTimer);
                }
                debounceTimer = setTimeout(() => {
                  if (!view.isDestroyed) {
                    const currentTerm = extension.storage.searchTerm;
                    if (currentTerm && currentTerm.trim()) {
                      const results = findMatches(view.state.doc, currentTerm);
                      const mapped = activeIndex(results, extension.storage.activeMatch);
                      const index = mapped >= 0 ? mapped :
                        extension.storage.currentIndex < results.length ? extension.storage.currentIndex : 0;
                      extension.storage.results = results;
                      extension.storage.matchedDoc = view.state.doc;
                      extension.storage.currentIndex = index;
                      extension.storage.activeMatch = results[index] ?? null;
                      view.dispatch(view.state.tr.setMeta(searchPluginKey, { update: true }));
                    }
                  }
                }, 150);
              }
            },
            destroy() {
              stop();
              if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
              }
            },
          };
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});

// Replace the content in one step, but expose only the actual hits as changed
// ranges. A single broad map would discard decorations between unrelated hits.
class ReplaceMatchesStep extends ReplaceStep {
  constructor(from: number, to: number, slice: Slice, private readonly positions: StepMap) {
    super(from, to, slice);
  }

  override getMap() {
    return this.positions;
  }

  override invert(doc: ProseMirrorNode): ReplaceMatchesStep {
    return new ReplaceMatchesStep(
      this.from, this.from + this.slice.size, doc.slice(this.from, this.to), this.positions.invert(),
    );
  }
}

// A transaction retains every intermediate document for history. Build changed
// branches once, sharing untouched nodes, then emit one reversible replacement.
function replaceMatches(tr: CommandProps["tr"], matches: SearchMatch[], replacement: string) {
  let index = 0;
  const rewrite = (node: ProseMirrorNode, start: number): ProseMirrorNode => {
    const end = start + node.content.size;
    if (index >= matches.length || matches[index].from >= end) return node;
    const children: ProseMirrorNode[] = [];
    if (!node.isTextblock) {
      node.forEach((child, offset) => {
        children.push(child.isLeaf ? child : rewrite(child, start + offset + 1));
      });
    } else {
      // Matches cannot span textblocks. Keep all intervening marks and atoms
      // and inherit the same marks as Transaction.insertText for each hit.
      let cursor = 0;
      const keepUntil = (offset: number) => {
        if (cursor < offset) node.content.cut(cursor, offset).forEach(child => children.push(child));
      };
      while (index < matches.length && matches[index].from < end) {
        const hit = matches[index++];
        const from = hit.from - start;
        const to = hit.to - start;
        keepUntil(from);
        if (replacement) {
          const marks = node.resolve(from).marksAcross(node.resolve(to));
          children.push(node.type.schema.text(replacement, marks));
        }
        cursor = to;
      }
      keepUntil(node.content.size);
    }
    return node.copy(Fragment.fromArray(children));
  };

  const updated = rewrite(tr.doc, 0);
  const from = matches[0].from;
  const to = matches[matches.length - 1].to;
  const delta = updated.content.size - tr.doc.content.size;
  // Autolinking triggers on a terminating space. Avoid TipTap's quadratic
  // changed-range comparison when none of the inserted text can trigger it.
  if (!/[\s\p{Cc}\p{Cf}\u2000-\u2029]$/u.test(replacement)) tr.setMeta("preventAutolink", true);
  const ranges: number[] = [];
  for (const hit of matches) ranges.push(hit.from, hit.to - hit.from, replacement.length);
  tr.step(new ReplaceMatchesStep(from, to, updated.slice(from, to + delta), new StepMap(ranges)));
}

function findMatches(doc: ProseMirrorNode, term: string): SearchMatch[] {
  if (!term || !term.trim()) return [];
  const matches: SearchMatch[] = [];
  // Match contiguous text across marks, without joining across blocks or inline atoms.
  // RegExp match offsets refer to the original string even when case folding changes its length.
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  doc.descendants((node: ProseMirrorNode, pos: number) => {
    if (!node.isTextblock) return;
    // Diagram source is edited through its own controls and is normally hidden.
    if (node.type.name === "codeBlock" && isMermaidLanguage(node.attrs.language)) return false;
    if (node.childCount === 1 && node.firstChild?.isText) {
      collect(node.firstChild.text!, pos + 1);
      return false;
    }
    let text = "";
    let start = pos + 1;
    node.forEach((child, offset) => {
      if (child.isText) {
        if (!text) start = pos + 1 + offset;
        text += child.text;
      } else {
        if (text) collect(text, start);
        text = "";
      }
    });
    if (text) collect(text, start);
    return false;
  });
  return matches;

  function collect(text: string, start: number) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      matches.push({ from: start + match.index, to: start + pattern.lastIndex });
    }
  }
}
