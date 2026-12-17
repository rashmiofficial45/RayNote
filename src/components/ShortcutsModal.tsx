import { useCallback, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { ShortcutRecorder } from "./ShortcutRecorder";
import { nextMenuIndex, revealMenuItem } from "../lib/menuNavigation";
import { Search, X, Keyboard } from "lucide-react";
import { listenToSettingsSync } from "../lib/settingsSync";
import {
  getStoredCommandsConfig,
  getCommandHotkey,
  OPEN_TRASH_HOTKEY,
  splitHotkeyToKeys,
  CommandRow,
} from "../lib/commandsConfig";

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface ShortcutItem {
  id?: string;
  keys: string[];
  description: string;
  category: "Navigation & App" | "Formatting" | "Blocks & Lists" | "Sharing & View";
}

export function ShortcutsModal({ isOpen, onClose }: ShortcutsModalProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const fromPointer = useRef(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [editing, setEditing] = useState<CommandRow | null>(null);
  const dismissRecorder = useCallback(() => setEditing(null), []);
  const [filter, setFilter] = useState("");
  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);
  const editShortcut = useCallback((item: ShortcutItem) => {
    const command = commandsConfig.find(row => row.id === item.id);
    if (command) setEditing({ ...command, title: item.description });
  }, [commandsConfig]);

  useEffect(() => {
    return listenToSettingsSync({
      onCommandsConfigChange: (newConfig) => {
        setCommandsConfig(newConfig || getStoredCommandsConfig());
      },
    });
  }, []);

  const shortcutsList = useMemo(() => {
    const binding = (id: string, defaultHotkey: string) => {
      const { enabled, hotkey } = getCommandHotkey(commandsConfig, id, defaultHotkey);
      return { id, keys: enabled ? splitHotkeyToKeys(hotkey) : ["Disabled"] };
    };

    const navShortcuts: ShortcutItem[] = [
      { ...binding("create", "⌘N"), description: "New Note", category: "Navigation & App" },
      { ...binding("browse", "⌘P"), description: "Smart Search & Quick Switcher", category: "Navigation & App" },
      { ...binding("search", "⌘K"), description: "Actions / Command Palette", category: "Navigation & App" },
      { ...binding("duplicate", "⌘D"), description: "Duplicate Note", category: "Navigation & App" },
      { ...binding("pin", "⇧⌘P"), description: "Pin / Unpin Note", category: "Navigation & App" },
      { ...binding("prev_note", "⌥↑"), description: "Previous Note in List", category: "Navigation & App" },
      { ...binding("next_note", "⌥↓"), description: "Next Note in List", category: "Navigation & App" },
      { ...binding("history_back", "⌘["), description: "Go Back in History", category: "Navigation & App" },
      { ...binding("history_forward", "⌘]"), description: "Go Forward in History", category: "Navigation & App" },
      { ...binding("settings", "⌘,"), description: "Open Settings / Preferences", category: "Navigation & App" },
      { ...binding("hide", "⌘W"), description: "Hide Window (Run in Background)", category: "Navigation & App" },
      { ...binding("toggle_fullscreen", "⌃F"), description: "Toggle Fullscreen (Green Button)", category: "Navigation & App" },
      { ...binding("quit", "⌘Q"), description: "Quit RayNote Completely", category: "Navigation & App" },
      { ...binding("open-trash", OPEN_TRASH_HOTKEY), description: "Open Trash", category: "Navigation & App" },
      { ...binding("delete", "⇧⌘⌫"), description: "Move Current Note to Trash", category: "Navigation & App" },
    ];

    const formattingShortcuts: ShortcutItem[] = [
      { ...binding("bold", "⌘B"), description: "Toggle Bold", category: "Formatting" },
      { ...binding("italic", "⌘I"), description: "Toggle Italic", category: "Formatting" },
      { ...binding("underline", "⌘U"), description: "Toggle Underline", category: "Formatting" },
      { ...binding("strike", "⇧⌘X"), description: "Toggle Strikethrough", category: "Formatting" },
      { ...binding("code", "⌘E"), description: "Toggle Inline Code", category: "Formatting" },
      { ...binding("highlight", "⇧⌘H"), description: "Toggle Highlight", category: "Formatting" },
      { ...binding("link", "⌘L"), description: "Insert or Edit Link", category: "Formatting" },
    ];

    const blockShortcuts: ShortcutItem[] = [
      { ...binding("heading1", "⌘⌥1"), description: "Heading 1", category: "Blocks & Lists" },
      { ...binding("heading2", "⌘⌥2"), description: "Heading 2", category: "Blocks & Lists" },
      { ...binding("heading3", "⌘⌥3"), description: "Heading 3", category: "Blocks & Lists" },
      { ...binding("paragraph", "⌘⌥0"), description: "Paragraph / Normal Text", category: "Blocks & Lists" },
      { ...binding("bullet_list", "⇧⌘8"), description: "Bullet List", category: "Blocks & Lists" },
      { ...binding("ordered_list", "⇧⌘7"), description: "Numbered List", category: "Blocks & Lists" },
      { ...binding("checklist", "⇧⌘9"), description: "Task List (Checklist)", category: "Blocks & Lists" },
      { ...binding("toggle_task", "⌘↵"), description: "Toggle Task Checkbox", category: "Blocks & Lists" },
      { ...binding("blockquote", "⇧⌘B"), description: "Blockquote", category: "Blocks & Lists" },
      { ...binding("code_block", "⌘⌥C"), description: "Code Block", category: "Blocks & Lists" },
      { keys: ["Tab"], description: "Indent List / 2 Spaces in Code", category: "Blocks & Lists" },
      { keys: ["⇧", "Tab"], description: "Outdent List", category: "Blocks & Lists" },
      { ...binding("divider", "⌘⌥-"), description: "Horizontal Ruler / Separation Line", category: "Blocks & Lists" },
      { keys: ["-", "-", "-"], description: "Horizontal Line (Type --- on new line)", category: "Blocks & Lists" },
      { keys: ["/"], description: "Slash Command Menu", category: "Blocks & Lists" },
    ];

    const shareShortcuts: ShortcutItem[] = [
      { ...binding("copy_markdown", "⇧⌘C"), description: "Copy Note as Markdown", category: "Sharing & View" },
      { ...binding("copy_deeplink", "⇧⌘D"), description: "Copy Deeplink", category: "Sharing & View" },
      { ...binding("export_note", "⇧⌘E"), description: "Export Note as Markdown", category: "Sharing & View" },
      { ...binding("zoom_in", "⌘="), description: "Zoom In", category: "Sharing & View" },
      { ...binding("zoom_out", "⌘-"), description: "Zoom Out", category: "Sharing & View" },
      { ...binding("reset_zoom", "⌘0"), description: "Reset Zoom (120% Default)", category: "Sharing & View" },
      { ...binding("shortcuts_help", "⌘/"), description: "Toggle Shortcuts Sheet", category: "Sharing & View" },
      { keys: ["Esc"], description: "Close Active Modal / Overlay", category: "Sharing & View" },
    ];

    return [...navShortcuts, ...formattingShortcuts, ...blockShortcuts, ...shareShortcuts];
  }, [commandsConfig]);

  const query = filter.trim().toLowerCase();
  const filteredShortcuts = !query ? shortcutsList : shortcutsList.filter(
    (s) =>
      s.description.toLowerCase().includes(query) ||
      s.keys.join("").toLowerCase().includes(query) ||
      s.category.toLowerCase().includes(query)
  );

  const count = filteredShortcuts.length;
  const selected = filteredShortcuts[selectedIndex];

  function updateFilter(value: string) {
    setFilter(value);
    setSelectedIndex(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  useLayoutEffect(() => {
    if (!isOpen) {
      setFilter("");
      setEditing(null);
      setSelectedIndex(0);
      return;
    }
    const list = listRef.current;
    if (!list || !count) return;
    if (selectedIndex >= count) {
      setSelectedIndex(0);
    } else {
      const edge = fromPointer.current ? "hover" : selectedIndex === 0 ? "first" : undefined;
      fromPointer.current = false;
      revealMenuItem(list, list.querySelector('[aria-selected="true"]'), 4, edge);
    }
  }, [isOpen, count, selectedIndex]);

  useEffect(() => {
    if (!isOpen || editing) return;
    inputRef.current?.focus({ preventScroll: true });
    const handleKeyDown = (e: KeyboardEvent) => {
      const input = inputRef.current;
      if (!input || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Enter" && selected?.id && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        e.stopPropagation();
        editShortcut(selected);
        return;
      }
      // App owns Escape. Closing here first can unmount the focused input
      // before the app's capture listener restores the editor selection.
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        input.focus({ preventScroll: true });
        setSelectedIndex(index => nextMenuIndex(index, count, e.key === "ArrowDown" ? 1 : -1, e.repeat));
        return;
      }
      if (e.target === input || Array.from(e.key).length !== 1 ||
          (e.key === " " && e.target instanceof HTMLButtonElement)) return;
      e.preventDefault();
      e.stopPropagation();
      input.focus({ preventScroll: true });
      updateFilter(input.value + e.key);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, count, editing, selected, editShortcut]);

  if (!isOpen) return null;

  const indexed = filteredShortcuts.map((item, index) => ({ item, index }));
  const categories = ["Navigation & App", "Formatting", "Blocks & Lists", "Sharing & View"] as const;

  return (
    <div className="command-overlay shortcuts-overlay" onClick={editing ? dismissRecorder : onClose}>
      <div
        className="shortcuts-modal-container"
        inert={!!editing}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="shortcuts-modal-header">
          <Keyboard size={21} strokeWidth={1.7} aria-hidden="true" />
          <h2 id="shortcuts-title">Keyboard Shortcuts</h2>
          <button type="button" onClick={onClose} aria-label="Close shortcuts" title="Close (Esc)">
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="smart-search-header shortcuts-modal-search">
          <Search size={15} className="smart-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="smart-search-input"
            aria-label="Search shortcuts"
            role="combobox"
            aria-expanded="true"
            aria-controls="shortcut-results"
            aria-activedescendant={selected ? "shortcut-" + selectedIndex : undefined}
            value={filter}
            onChange={(e) => updateFilter(e.target.value)}
            placeholder="Search shortcuts…"
            autoFocus
            spellCheck={false}
          />
          {filter && (
            <button type="button" className="smart-search-clear-btn" aria-label="Clear search"
              onClick={() => { updateFilter(""); inputRef.current?.focus(); }}>
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>

        <div ref={listRef} className="shortcuts-modal-body" id="shortcut-results" role="listbox" aria-label="Shortcuts">
          {categories.map((cat) => {
            const items = indexed.filter(({ item }) => item.category === cat);
            if (items.length === 0) return null;
            return (
              <div key={cat} className="shortcuts-category-section" role="group" aria-label={cat}>
                <h3 className="shortcuts-category-title">{cat}</h3>
                <div className="shortcuts-grid">
                  {items.map(({ item, index }) => (
                    <div key={item.description} className="shortcut-row" role="option"
                      id={`shortcut-${index}`}
                      aria-selected={item === selected}
                      aria-disabled={!item.id}
                      title={item.id ? "Edit shortcut" : "Built-in editor gesture"}
                      aria-haspopup={item.id ? "dialog" : undefined}
                      onMouseMove={({ clientX: x, clientY: y }) => {
                        // Scrolling rows beneath a stationary pointer must not undo arrow navigation.
                        if (editing || (lastPointer.current?.x === x && lastPointer.current.y === y)) return;
                        lastPointer.current = { x, y };
                        if (index === selectedIndex) return;
                        fromPointer.current = true;
                        setSelectedIndex(index);
                      }}
                      onClick={() => {
                        setSelectedIndex(index);
                        if (item.id) editShortcut(item);
                        else inputRef.current?.focus({ preventScroll: true });
                      }}>
                      <span className="shortcut-description">{item.description}</span>
                      <div className="shortcut-keys">
                        {item.keys.map((k, kIdx) => (
                          <kbd key={kIdx} className="shortcut-key">
                            {k}
                          </kbd>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          {filteredShortcuts.length === 0 && (
            <div role="status" className="smart-search-empty">
              <strong className="smart-search-empty-title">No matching shortcuts</strong>
              Try a command name or key combination.
            </div>
          )}
        </div>

        <footer className="shortcuts-modal-footer">
          <span aria-live="polite">{filteredShortcuts.length} {filteredShortcuts.length === 1 ? "shortcut" : "shortcuts"}</span>
          <span className="shortcuts-nav-hint"><kbd className="shortcut-key">↑</kbd><kbd className="shortcut-key">↓</kbd> Navigate</span>
          {selected?.id && <span><kbd className="shortcut-key">↵</kbd> Edit</span>}
          <span><kbd className="shortcut-key">Esc</kbd> Close</span>
        </footer>
      </div>
      {editing && (
        <ShortcutRecorder command={editing} label={editing.title} onDismiss={dismissRecorder} />
      )}
    </div>
  );
}
