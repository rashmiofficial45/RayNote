import { findSuggestionMatch, type Trigger } from "@tiptap/suggestion";

// Skip the prefix scan before TipTap runs its matcher. Paths and Bash [[
// expressions must leave arrow keys and Enter available to the code editor.
export function matchOutsideCodeBlock(trigger: Trigger) {
  return trigger.$position.parent.type.spec.code ? null : findSuggestionMatch(trigger);
}
