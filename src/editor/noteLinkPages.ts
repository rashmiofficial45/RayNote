import { invoke } from "@tauri-apps/api/core";
import { useLayoutEffect, useRef, useState } from "react";
import { getAllNotes } from "../lib/db";
import { nextMenuIndex, revealMenuItem } from "../lib/menuNavigation";
import { normalizeQuery, scoreDocumentCandidate } from "../lib/searchRanking";
import { STORAGE_KEYS, safeLocalStorageGetItem } from "../lib/storage";

export interface InternalNoteItem {
  id: string;
  title: string;
  preview?: string;
  is_pinned?: boolean;
}

export interface InternalNoteListProps {
  items: InternalNoteItem[];
  command: (item: InternalNoteItem) => void;
}

interface Page {
  items: InternalNoteItem[];
  total: number;
  generation: number;
}

const PAGE_SIZE = 30;
const OVERLAP = PAGE_SIZE / 2;
const PREFETCH = 6;
// TipTap passes the original array to the renderer. Keep its paging metadata
// scoped to this request, including across overlapping editors and IME edits.
const pages = new WeakMap<InternalNoteItem[], { query: string; total: number; generation: number }>();
let recent: InternalNoteItem[] = [];

function getCachedNotes(): InternalNoteItem[] {
  try {
    const notes = JSON.parse(safeLocalStorageGetItem(STORAGE_KEYS.CACHED_NOTES) || "null");
    if (Array.isArray(notes) && notes.length) return notes.slice(0, PAGE_SIZE);
  } catch {}
  return recent;
}

async function loadPage(query: string, offset: number): Promise<Page> {
  const page = await invoke<Page>("get_note_link_page", { query, offset, limit: PAGE_SIZE });
  if (!Array.isArray(page?.items) || page.items.length > PAGE_SIZE) throw Error("Invalid note page");
  return page;
}

export async function getLinkSuggestions({ query, signal }: { query: string; signal: AbortSignal }) {
  query = normalizeQuery(query);
  try {
    const { items, total, generation } = await loadPage(query, 0);
    if (signal.aborted) return [];
    pages.set(items, { query, total, generation });
    if (!query) recent = items;
    return items;
  } catch {
    if (signal.aborted) return [];
    // Older bridges and disconnected profiles can still link to cached recents.
    const notes = await getAllNotes(PAGE_SIZE).catch(getCachedNotes);
    if (signal.aborted || !notes) return [];
    if (!query) return notes;
    return notes.map(note => ({
      note,
      ...scoreDocumentCandidate(query, {
        ...note, title: note.title || "Untitled Note", preview: note.preview || "",
        search_text: note.preview || "", updated_at: "1970-01-01T00:00:00Z",
        is_pinned: Boolean(note.is_pinned),
      }),
    })).filter(row => row.match_type !== "unmatched")
      .sort((a, b) => b.score - a.score).map(row => row.note);
  }
}

function initialPage(items: InternalNoteItem[]) {
  const meta = pages.get(items);
  return { items, offset: 0, total: meta?.total ?? items.length, generation: meta?.generation ?? 0 };
}

/**
 * A single sliding window preserves the original CSS grid and scroll range.
 * Overlap allows keyboard and wheel movement to continue during the IPC trip.
 */
export function useLinkWindow({ items, command }: InternalNoteListProps) {
  const list = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(() => initialPage(items));
  const [selected, setSelected] = useState(0);
  const index = useRef(0);
  const reveal = useRef<"hover" | "keyboard" | null>("keyboard");
  const pending = useRef<{ offset: number } | null>(null);
  const queuedEnter = useRef<number | null>(null);
  const { offset, total } = page;
  const end = offset + page.items.length;

  useLayoutEffect(() => {
    index.current = 0;
    reveal.current = "keyboard";
    setSelected(0);
    setPage(previous => previous.items === items ? previous : initialPage(items));
    return () => {
      pending.current = null;
      queuedEnter.current = null;
    };
  }, [items]);

  const ensureRow = (row: number, direction = 0) => {
    const meta = pages.get(items);
    if (!meta || total <= PAGE_SIZE) return;
    const nearStart = row < offset || (direction <= 0 && offset > 0 && row < offset + PREFETCH);
    const nearEnd = row >= end || (direction >= 0 && end < total && row >= end - PREFETCH);
    if (!nearStart && !nearEnd) {
      if (pending.current && (row < pending.current.offset || row >= pending.current.offset + PAGE_SIZE)) {
        pending.current = null;
      }
      return;
    }
    const target = Math.min(total - PAGE_SIZE, Math.max(0, Math.round((row - OVERLAP) / OVERLAP) * OVERLAP));
    if (pending.current?.offset === target || target === offset) return;
    const request = { offset: target };
    pending.current = request;
    void loadPage(meta.query, target).then(async result => {
      if (pending.current !== request) return;
      let start = target;
      // Never combine different revisions. Refresh from zero when a deletion
      // invalidates the requested range, and keep the same active ID if able.
      if (!result.items.length && result.total && target) {
        result = await loadPage(meta.query, 0);
        if (pending.current !== request) return;
        start = 0;
        index.current = 0;
        queuedEnter.current = null;
        reveal.current = "keyboard";
      }
      // The completed page is still pending until React commits it. A scroll
      // event between the reply and the commit must not request it again.
      request.offset = start;
      if (page.generation !== result.generation) {
        const active = page.items[index.current - offset];
        const relative = active ? result.items.findIndex(note => note.id === active.id) : -1;
        if (relative !== -1) index.current = start + relative;
        else queuedEnter.current = null;
      }
      index.current = Math.min(index.current, Math.max(0, result.total - 1));
      setSelected(index.current);
      setPage({ ...result, offset: start });
    }).catch(() => {
      if (pending.current !== request) return;
      pending.current = null;
      queuedEnter.current = null;
      // Leave the last valid page usable and retry on the next input.
      index.current = Math.min(end - 1, Math.max(offset, index.current));
      setSelected(index.current);
    });
  };

  useLayoutEffect(() => {
    if (pending.current?.offset === offset) pending.current = null;
    const container = list.current;
    const item = page.items[selected - offset];
    if (!container || !item) return;
    if (reveal.current) {
      const row = container.querySelector<HTMLElement>('[data-active="true"]');
      revealMenuItem(container, row, 0, reveal.current === "hover" ? "hover" : selected === 0 ? "first" : undefined);
      reveal.current = null;
    }
    if (queuedEnter.current === selected) {
      queuedEnter.current = null;
      command(item);
    }
  }, [page, selected, offset, command]);

  const move = (next: number, pointer = false) => {
    if (next === index.current && page.items[next - offset]) return;
    queuedEnter.current = null;
    reveal.current = pointer ? "hover" : "keyboard";
    index.current = next;
    setSelected(next);
    ensureRow(next);
  };

  const onKeyDown = ({ event }: { event: KeyboardEvent }) => {
    if (!total || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.key !== "Enter") {
      move(nextMenuIndex(index.current, total, event.key === "ArrowDown" ? 1 : -1, event.repeat));
    } else {
      const item = page.items[index.current - offset];
      if (item) command(item);
      else {
        queuedEnter.current = index.current;
        ensureRow(index.current);
      }
    }
    return true;
  };

  // The grid has a 34px minimum row and a 2px gap. Measure actual pitch after
  // mount so enlarged text keeps the same scroll range and hit targets.
  const [pitch, setPitch] = useState(36);
  useLayoutEffect(() => {
    const first = list.current?.querySelector<HTMLElement>("button");
    const second = first?.nextElementSibling as HTMLElement | null;
    if (first && second && second.offsetTop > first.offsetTop) setPitch(second.offsetTop - first.offsetTop);
  }, [page]);

  const previousScrollTop = useRef(0);
  const onScroll = () => {
    const container = list.current;
    if (!container || reveal.current || queuedEnter.current !== null) return;
    const first = Math.floor(container.scrollTop / pitch);
    const last = Math.ceil((container.scrollTop + container.clientHeight) / pitch) - 1;
    const up = container.scrollTop < previousScrollTop.current;
    previousScrollTop.current = container.scrollTop;
    ensureRow(up ? first : last, up ? -1 : 1);
  };
  return { list, page, selected, move, onKeyDown, onScroll, pitch };
}
