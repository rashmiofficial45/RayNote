import { useState, useEffect, useMemo, useRef } from "react";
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
  keys: string[];
  description: string;
  category: "Navigation & App" | "Formatting" | "Blocks & Lists" | "Sharing & View";
}

export function ShortcutsModal({ isOpen, onClose }: ShortcutsModalProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const [commandsConfig, setCommandsConfig] = useState<CommandRow[]>(getStoredCommandsConfig);

  useEffect(() => {
    return listenToSettingsSync({
      onCommandsConfigChange: (newConfig) => {
        setCommandsConfig(newConfig || getStoredCommandsConfig());
      },
    });
  }, []);

  useEffect(() => {
    if (isOpen) {
      setFilter("");
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      };
      window.addEventListener("keydown", handleKeyDown);
      return () => window.removeEventListener("keydown", handleKeyDown);
    }
  }, [isOpen, onClose]);

  const shortcutsList = useMemo(() => {
    const getKeys = (id: string, defaultHotkey: string): string[] => {
      const { enabled, hotkey } = getCommandHotkey(commandsConfig, id, defaultHotkey);
      return enabled ? splitHotkeyToKeys(hotkey) : ["Disabled"];
    };

    const navShortcuts: ShortcutItem[] = [
      { keys: getKeys("create", "⌘N"), description: "New Note", category: "Navigation & App" },
      { keys: getKeys("browse", "⌘P"), description: "Smart Search & Quick Switcher", category: "Navigation & App" },
      { keys: getKeys("search", "⌘K"), description: "Actions / Command Palette", category: "Navigation & App" },
      { keys: getKeys("duplicate", "⌘D"), description: "Duplicate Note", category: "Navigation & App" },
      { keys: getKeys("pin", "⇧⌘P"), description: "Pin / Unpin Note", category: "Navigation & App" },
      { keys: getKeys("prev_note", "⌥↑"), description: "Previous Note in List", category: "Navigation & App" },
      { keys: getKeys("next_note", "⌥↓"), description: "Next Note in List", category: "Navigation & App" },
      { keys: getKeys("history_back", "⌘["), description: "Go Back in History", category: "Navigation & App" },
      { keys: getKeys("history_forward", "⌘]"), description: "Go Forward in History", category: "Navigation & App" },
      { keys: getKeys("settings", "⌘,"), description: "Open Settings / Preferences", category: "Navigation & App" },
      { keys: getKeys("hide", "⌘W"), description: "Hide Window (Run in Background)", category: "Navigation & App" },
      { keys: getKeys("toggle_fullscreen", "⌃F"), description: "Toggle Fullscreen (Green Button)", category: "Navigation & App" },
      { keys: getKeys("quit", "⌘Q"), description: "Quit RayNote Completely", category: "Navigation & App" },
      { keys: getKeys("open-trash", OPEN_TRASH_HOTKEY), description: "Open Trash", category: "Navigation & App" },
      { keys: getKeys("delete", "⇧⌘⌫"), description: "Move Current Note to Trash", category: "Navigation & App" },
    ];

    const formattingShortcuts: ShortcutItem[] = [
      { keys: getKeys("bold", "⌘B"), description: "Toggle Bold", category: "Formatting" },
      { keys: getKeys("italic", "⌘I"), description: "Toggle Italic", category: "Formatting" },
      { keys: getKeys("underline", "⌘U"), description: "Toggle Underline", category: "Formatting" },
      { keys: getKeys("strike", "⇧⌘X"), description: "Toggle Strikethrough", category: "Formatting" },
      { keys: getKeys("code", "⌘E"), description: "Toggle Inline Code", category: "Formatting" },
      { keys: getKeys("highlight", "⇧⌘H"), description: "Toggle Highlight", category: "Formatting" },
      { keys: getKeys("link", "⌘L"), description: "Insert or Edit Link", category: "Formatting" },
    ];

    const blockShortcuts: ShortcutItem[] = [
      { keys: getKeys("heading1", "⌘⌥1"), description: "Heading 1", category: "Blocks & Lists" },
      { keys: getKeys("heading2", "⌘⌥2"), description: "Heading 2", category: "Blocks & Lists" },
      { keys: getKeys("heading3", "⌘⌥3"), description: "Heading 3", category: "Blocks & Lists" },
      { keys: ["⌘", "⌥", "0"], description: "Paragraph / Normal Text", category: "Blocks & Lists" },
      { keys: getKeys("bullet_list", "⇧⌘8"), description: "Bullet List", category: "Blocks & Lists" },
      { keys: getKeys("ordered_list", "⇧⌘7"), description: "Numbered List", category: "Blocks & Lists" },
      { keys: getKeys("checklist", "⇧⌘9"), description: "Task List (Checklist)", category: "Blocks & Lists" },
      { keys: ["⌘", "↵"], description: "Toggle Task Checkbox", category: "Blocks & Lists" },
      { keys: getKeys("blockquote", "⇧⌘B"), description: "Blockquote", category: "Blocks & Lists" },
      { keys: getKeys("code_block", "⌘⌥C"), description: "Code Block", category: "Blocks & Lists" },
      { keys: ["Tab"], description: "Indent List / 2 Spaces in Code", category: "Blocks & Lists" },
      { keys: ["⇧", "Tab"], description: "Outdent List", category: "Blocks & Lists" },
      { keys: getKeys("divider", "⌘⌥-"), description: "Horizontal Ruler / Separation Line", category: "Blocks & Lists" },
      { keys: ["-", "-", "-"], description: "Horizontal Line (Type --- on new line)", category: "Blocks & Lists" },
      { keys: ["/"], description: "Slash Command Menu", category: "Blocks & Lists" },
    ];

    const shareShortcuts: ShortcutItem[] = [
      { keys: getKeys("copy_markdown", "⇧⌘C"), description: "Copy Note as Markdown", category: "Sharing & View" },
      { keys: getKeys("copy_deeplink", "⇧⌘D"), description: "Copy Deeplink", category: "Sharing & View" },
      { keys: getKeys("export_note", "⇧⌘E"), description: "Export Note as Markdown", category: "Sharing & View" },
      { keys: getKeys("zoom_in", "⌘="), description: "Zoom In", category: "Sharing & View" },
      { keys: getKeys("zoom_out", "⌘-"), description: "Zoom Out", category: "Sharing & View" },
      { keys: getKeys("reset_zoom", "⌘0"), description: "Reset Zoom (120% Default)", category: "Sharing & View" },
      { keys: getKeys("shortcuts_help", "⌘/"), description: "Toggle Shortcuts Sheet", category: "Sharing & View" },
      { keys: ["Esc"], description: "Close Active Modal / Overlay", category: "Sharing & View" },
    ];

    return [...navShortcuts, ...formattingShortcuts, ...blockShortcuts, ...shareShortcuts];
  }, [commandsConfig]);

  if (!isOpen) return null;

  const query = filter.trim().toLowerCase();
  const filteredShortcuts = shortcutsList.filter(
    (s) =>
      s.description.toLowerCase().includes(query) ||
      s.keys.join("").toLowerCase().includes(query) ||
      s.category.toLowerCase().includes(query)
  );

  const categories = ["Navigation & App", "Formatting", "Blocks & Lists", "Sharing & View"] as const;

  return (
    <div className="command-overlay shortcuts-overlay" onClick={onClose}>
      <div
        className="shortcuts-modal-container"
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
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search shortcuts…"
            autoFocus
            spellCheck={false}
          />
          {filter && (
            <button type="button" className="smart-search-clear-btn" aria-label="Clear search"
              onClick={() => { setFilter(""); inputRef.current?.focus(); }}>
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="shortcuts-modal-body">
          {categories.map((cat) => {
            const items = filteredShortcuts.filter((s) => s.category === cat);
            if (items.length === 0) return null;
            return (
              <div key={cat} className="shortcuts-category-section">
                <h3 className="shortcuts-category-title">{cat}</h3>
                <div className="shortcuts-grid">
                  {items.map((item) => (
                    <div key={item.description} className="shortcut-row">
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
          <span><kbd className="shortcut-key">Esc</kbd> Close</span>
        </footer>
      </div>
    </div>
  );
}
