import type { EditorView } from "@tiptap/pm/view";
import { performHaptic } from "../lib/haptics";

// TipTap has already applied a checkbox change when it bubbles to the editor.
// Listening here avoids checking every transaction or buzzing on undo/restore.
export function onTaskCheckboxChange(view: EditorView, event: Event) {
  const input = event.target;
  if (view.editable && input instanceof HTMLInputElement &&
      input.matches('li[data-checked] > label > input[type="checkbox"]')) {
    void performHaptic("levelChange");
  }
  return false;
}

// Keyboard and context menu actions update the document without a DOM change.
export function toggleTaskAt(view: EditorView, pos: number): boolean {
  const { state } = view;
  const task = state.doc.nodeAt(pos);
  if (!view.editable || task?.type.name !== "taskItem") return false;
  const checked = !task.attrs.checked;
  view.dispatch(state.tr.setNodeMarkup(pos, undefined, { ...task.attrs, checked }));
  if (view.state.doc.nodeAt(pos)?.attrs.checked !== checked) return false;
  void performHaptic("levelChange");
  return true;
}
