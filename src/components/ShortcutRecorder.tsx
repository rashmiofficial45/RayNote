import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Keyboard, RotateCcw } from "lucide-react";
import {
  DEFAULT_COMMANDS, detectShortcutConflict, getStoredCommandsConfig, saveCommandsConfig,
  splitHotkeyToKeys, type CommandRow,
} from "../lib/commandsConfig";
import { broadcastSync, formatKeystrokeFromEvent, getKeystrokeModifierString, parseHotkey } from "../lib/settingsSync";

function HyperIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <title>✦</title>
      <path d="M8 0Q9 7 16 8Q9 9 8 16Q7 9 0 8Q7 7 8 0Z" />
    </svg>
  );
}

interface RecorderProps {
  command: CommandRow;
  label: string;
  onDismiss: () => void;
}

function validate(hotkey: string, id: string, commands: CommandRow[]) {
  const parsed = parseHotkey(hotkey);
  if (!parsed?.key || !(parsed.meta || parsed.ctrl || parsed.alt || parsed.hyper)) {
    return "Include ⌘, ⌥, ⌃ or Hyper with a key.";
  }
  const conflict = detectShortcutConflict(hotkey, id, commands);
  if (conflict) return `Already used by ${conflict.title}.`;
  if (id !== "toggle_fullscreen" && ["✦F", "⌃⌘F"].includes(hotkey)) {
    return "Reserved for Fullscreen.";
  }
  return "";
}

export function ShortcutRecorder({ command, label, onDismiss }: RecorderProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");
  const [useHyper, setUseHyper] = useState(false);
  const [modifiers, setModifiers] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const original = DEFAULT_COMMANDS.find(item => item.id === command.id)!.hotkey;
  const canSave = !useHyper && !saved && !error && !!draft && (draft !== command.hotkey || !command.enabled);

  function preview(value: string) {
    setUseHyper(false);
    setModifiers("");
    setDraft(value);
    setError(value === original && value === "---" ? "" : validate(value, command.id, getStoredCommandsConfig()));
  }

  function save() {
    if (!canSave) return;
    // Merge into the latest settings so other edits made while recording survive.
    const current = getStoredCommandsConfig();
    const latest = current.find(item => item.id === command.id);
    if (!latest || latest.hotkey !== command.hotkey || latest.enabled !== command.enabled) {
      return setError("This shortcut changed in Settings. Reopen it to try again.");
    }
    const conflict = draft === "---" ? "" : validate(draft, command.id, current);
    if (conflict) return setError(conflict);
    const updated = current.map(item => item.id === command.id
      ? { ...item, enabled: true, hotkey: draft } : item);
    if (!saveCommandsConfig(updated)) return setError("Couldn’t save. Check available storage and try again.");
    broadcastSync({ type: "commands_config", value: updated });
    setSaved(true);
  }

  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(onDismiss, 1100);
    return () => window.clearTimeout(timer);
  }, [saved, onDismiss]);

  useLayoutEffect(() => {
    const down = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      e.preventDefault();
      if (e.repeat || e.isComposing) return;
      const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
      if (plain && e.key === "Escape") return onDismiss();
      if (saved) return;
      if (plain && e.key === "Tab") {
        const buttons = Array.from(panel.current!.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const index = buttons.findIndex(button => button === document.activeElement);
        const next = index < 0 ? (e.shiftKey ? buttons.length - 1 : 0) : index + (e.shiftKey ? -1 : 1);
        buttons[(next + buttons.length) % buttons.length]?.focus();
        return;
      }
      if (plain && (e.key === "Enter" || e.key === " ") && e.target instanceof HTMLButtonElement && panel.current?.contains(e.target)) {
        e.target.click();
        return;
      }
      if (plain && e.key === "Enter") return save();
      if (!e.key || ["Dead", "Process", "Unidentified"].includes(e.key) && !e.code?.startsWith("Key")) return;
      const stroke = formatKeystrokeFromEvent(e);
      if (stroke.isModifierOnly) {
        setModifiers(stroke.result);
        return;
      }
      // Option can produce a dead key or a different character on macOS.
      const physical = e.code?.match(/^(?:Key|Digit)([A-Z0-9])$/)?.[1];
      const mods = getKeystrokeModifierString(e);
      const key = physical ?? stroke.result.slice(mods.length);
      preview((useHyper ? "✦" : mods) + key);
    };
    const up = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      if (saved || !modifiers) return;
      if (["Meta", "Control", "Alt", "Shift", "CapsLock"].includes(e.key)) {
        setModifiers(e.key === "CapsLock" ? "" : getKeystrokeModifierString(e));
      }
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
    };
  });

  const keys = splitHotkeyToKeys(useHyper ? "✦" : modifiers || draft || command.hotkey);
  return (
    <div className="shortcut-recorder-backdrop" onClick={onDismiss}>
      <div className="shortcut-recorder" role="dialog" aria-modal="true" aria-labelledby="recorder-label"
        aria-describedby="recorder-message" ref={panel} tabIndex={-1} data-saved={saved}
        onClick={event => event.stopPropagation()}>
        <div className="recorder-preview">
          <div className="recorder-keys">
            {keys.map((key, i) => key === "✦" ? (
              <kbd key={i} className="shortcut-key hyper-key" aria-label="Hyper">
                <HyperIcon size={16} />
              </kbd>
            ) : <kbd className="shortcut-key" key={i}>{key}</kbd>)}
          </div>
          <div id="recorder-message" role="status" aria-live="polite">
            {saved ? "Hotkey saved" : useHyper || modifiers ? "Press a key…" : error ||
              (draft ? (canSave ? "Press Return to save" : "Already assigned") : "Press a new key combination")}
          </div>
          {!saved && <button type="button" aria-pressed={useHyper}
            onClick={() => {
              setUseHyper(!useHyper);
              setModifiers("");
              panel.current?.focus({ preventScroll: true });
            }}>
            <HyperIcon size={12} />
            <span>Hyper</span>
          </button>}
        </div>
        <footer>
          <Keyboard size={17} aria-hidden="true" />
          <strong id="recorder-label" title={label}>{label}</strong>
          {saved ? <span>Saved <Check size={14} /></span> : <>
            {command.hotkey !== original && <button type="button" aria-label="Restore default" title="Restore default"
              onClick={() => preview(original)}><RotateCcw size={14} /></button>}
            <button type="button" onClick={onDismiss} title="Cancel (Esc)">Cancel</button>
            <button type="button" className="recorder-save" onClick={save} disabled={!canSave}>
              {command.enabled ? "Save" : "Save & enable"}
            </button>
          </>}
        </footer>
      </div>
    </div>
  );
}
