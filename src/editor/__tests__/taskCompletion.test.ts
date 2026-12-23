// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { executeContextMenuAction, resolveContextMenuState } from "../contextMenuUtils";
import { getExtensions } from "../extensions";
import { runEditorCommand } from "../shortcutsExtension";
import { onTaskCheckboxChange } from "../taskCompletion";

afterEach(() => vi.unstubAllGlobals());

it("pulses once per task change from the checkbox, command or menu, and stays silent during undo and read-only actions", async () => {
  const invoke = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const pulses = () => invoke.mock.calls.filter(([name]) => name === "perform_haptic").map(([, args]) => args.kind);
  const host = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element: host,
    extensions: getExtensions(),
    editorProps: { handleDOMEvents: { change: onTaskCheckboxChange } },
    content: '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Review</p></li></ul>',
  });
  try {
    editor.commands.setTextSelection(3);
    expect(pulses()).toEqual([]);
    const checkbox = () => editor.view.dom.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox().click();
    expect(checkbox().checked).toBe(true);
    expect(pulses()).toEqual(["levelChange"]);
    expect(runEditorCommand(editor, "toggle_task")).toBe(true);
    expect(checkbox().checked).toBe(false);
    expect(pulses()).toHaveLength(2);
    const menu = resolveContextMenuState(editor)!;
    await executeContextMenuAction(editor, "toggleTaskItem", menu);
    expect(checkbox().checked).toBe(true);
    expect(pulses()).toHaveLength(3);
    await executeContextMenuAction(editor, "toggleTaskItem", menu);
    editor.commands.undo();
    editor.setEditable(false);
    checkbox().click();
    expect(runEditorCommand(editor, "toggle_task")).toBe(false);
    await executeContextMenuAction(editor, "toggleTaskItem", resolveContextMenuState(editor)!);
    expect(pulses()).toHaveLength(3);
  } finally {
    editor.destroy();
    host.remove();
  }
});
