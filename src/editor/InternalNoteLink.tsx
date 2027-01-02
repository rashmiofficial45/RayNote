import { Extension, ReactRenderer } from "@tiptap/react";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, { exitSuggestion, SuggestionProps, SuggestionKeyDownProps, SuggestionOptions } from "@tiptap/suggestion";

import { Editor, Range } from "@tiptap/core";
import tippy, { Instance as TippyInstance } from "tippy.js";
import { forwardRef, useImperativeHandle, useRef } from "react";
import { FileText, Pin } from "lucide-react";
import { computeSlashMenuPlacementAndHeight } from "./SlashCommand";
import { matchOutsideCodeBlock } from "./suggestionMatch";
import { createInternalNoteUrl } from "../lib/linkUtils";
import { getLinkSuggestions, useLinkWindow, type InternalNoteListProps, type InternalNoteItem } from "./noteLinkPages";

export const internalNoteLinkPluginKey = new PluginKey("internalNoteLink");

/** Block selection handles Escape before the picker's own plugin can. */
export function dismissNoteLinkPicker(editor: Editor | undefined): boolean {
  if (!editor || editor.isDestroyed || !internalNoteLinkPluginKey.getState(editor.state)?.active) return false;
  exitSuggestion(editor.view, internalNoteLinkPluginKey);
  return true;
}
export type { InternalNoteItem, InternalNoteListProps } from "./noteLinkPages";

export interface InternalNoteListRef {
  onKeyDown: (props: { event: KeyboardEvent }) => boolean;
}

export const InternalNoteList = forwardRef<InternalNoteListRef, InternalNoteListProps>(
  ({ items, command }, ref) => {
    const { list, page, selected, move, onKeyDown, onScroll, pitch } = useLinkWindow({ items, command });
    const mousePosition = useRef<{ x: number; y: number } | null>(null);
    useImperativeHandle(ref, () => ({ onKeyDown }));
    const after = page.total - page.offset - page.items.length;
    const spacer = (count: number) => count > 0 && (
      <div aria-hidden="true" style={{ height: count * pitch - 2 }} />
    );

    return (
      <div className="internal-note-picker">
        <div className="internal-note-picker-heading">Link to note</div>
        {page.items.length ? (
          <div ref={list} onScroll={onScroll} className="internal-note-picker-list" role="menu" aria-label="Link to note">
            {spacer(page.offset)}
            {page.items.map((item, index) => (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="internal-note-picker-row"
                data-active={page.offset + index === selected}
                aria-posinset={page.offset + index + 1}
                aria-setsize={page.total}
                aria-label={item.title || "Untitled Note"}
                onClick={() => command(item)}
                onMouseMove={(event) => {
                  const previous = mousePosition.current;
                  mousePosition.current = { x: event.clientX, y: event.clientY };
                  if (previous && (Math.abs(previous.x - event.clientX) > 3 || Math.abs(previous.y - event.clientY) > 3)) {
                    move(page.offset + index, true);
                  }
                }}
              >
                <FileText size={15} aria-hidden="true" />
                <span title={item.title || "Untitled Note"}>{item.title || "Untitled Note"}</span>
                {item.is_pinned && <Pin size={12} aria-hidden="true" />}
              </button>
            ))}
            {spacer(after)}
          </div>
        ) : (
          <div className="internal-note-picker-empty" role="status">No matching notes found</div>
        )}
      </div>
    );
  }
);
InternalNoteList.displayName = "InternalNoteList";

export const InternalNoteLink = Extension.create({
  name: "internalNoteLink",

  addOptions() {
    return {
      suggestion: {
        char: "[[",
        findSuggestionMatch: matchOutsideCodeBlock,
        allowSpaces: true,
        command: ({
          editor,
          range,
          props,
        }: {
          editor: Editor;
          range: Range;
          props: InternalNoteItem;
        }) => {
          const finalTitle = props.title?.trim() || "Untitled Note";
          const href = createInternalNoteUrl(props.id);

          editor
            .chain()
            .focus()
            .deleteRange(range)
            .insertContent([
              {
                type: "text",
                text: finalTitle,
                marks: [{ type: "link", attrs: { href } }],
              },
              {
                type: "text",
                text: " ",
              },
            ])
            .run();
        },
        items: getLinkSuggestions,
        render: () => {
          let component: ReactRenderer<InternalNoteListRef> | null = null;
          let popup: TippyInstance[] | null = null;
          let latestProps: SuggestionProps | null = null;

          const updatePosition = (event?: Event) => {
            if (event?.target instanceof Node && component?.element.contains(event.target)) return;
            if (!latestProps?.clientRect || !popup?.[0]) return;
            const rect = latestProps.clientRect();
            // The shared placement helper assumes 28px slash rows and 12px
            // padding. Link results also have a heading and a 36px row pitch.
            // Reserve space for one real row even while the query is loading.
            const height = 48 + 36 * Math.max(1, latestProps.items.length);
            const { placement, maxHeight } = computeSlashMenuPlacementAndHeight(
              rect, Math.ceil((height - 12) / 28)
            );
            const menu = component?.element.querySelector(".internal-note-picker") as HTMLElement | null;
            if (menu) menu.style.maxHeight = `${maxHeight}px`;
            popup[0].setProps({ placement, getReferenceClientRect: latestProps.clientRect as () => DOMRect });
          };

          return {
            onStart: (props: SuggestionProps) => {
              latestProps = props;
              component = new ReactRenderer(InternalNoteList, {
                props,
                editor: props.editor,
              });

              if (!props.clientRect) return;

              popup = tippy("body", {
                getReferenceClientRect: props.clientRect as () => DOMRect,
                appendTo: () => document.body,
                content: component.element,
                showOnCreate: true,
                interactive: true,
                trigger: "manual",
                placement: "bottom-start",
                arrow: false,
                zIndex: 10006,
                animation: false,
                offset: [0, 6],
                popperOptions: {
                  strategy: "fixed",
                  modifiers: [{ name: "preventOverflow", options: { boundary: "viewport", padding: 8, altAxis: true } }],
                },
              });
              updatePosition();
              window.addEventListener("resize", updatePosition);
              window.addEventListener("scroll", updatePosition, true);
            },
            onUpdate: (props: SuggestionProps) => {
              latestProps = props;
              component?.updateProps(props);
              updatePosition();
            },
            onKeyDown: (props: SuggestionKeyDownProps) => {
              if (props.event.key === "Escape") {
                popup?.[0]?.hide();
                return true;
              }
              return component?.ref?.onKeyDown(props) ?? false;
            },
            onExit: () => {
              window.removeEventListener("resize", updatePosition);
              window.removeEventListener("scroll", updatePosition, true);
              popup?.[0]?.destroy();
              component?.destroy();
              latestProps = null;
              popup = null;
              component = null;
            },
          };
        },
      } as Partial<SuggestionOptions>,
    };
  },

  addProseMirrorPlugins() {
    return [
      Suggestion({
        pluginKey: internalNoteLinkPluginKey,
        editor: this.editor,
        ...this.options.suggestion,
      }),
    ];
  },
});
