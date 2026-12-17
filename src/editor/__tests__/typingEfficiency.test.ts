// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { SlashCommand } from "../SlashCommand";
import { getExtensions, LOWLIGHT_LANGUAGE_LOADERS } from "../extensions";
import { getStoredCommandsConfig } from "../../lib/commandsConfig";

let editor: Editor;
afterEach(() => {
  editor?.destroy();
  vi.restoreAllMocks();
  localStorage.clear();
});

function slashIsActive() {
  const plugin = editor.state.plugins.find(p =>
    (p.spec.key as { key?: string } | undefined)?.key?.startsWith("raynoteSlashCommand"));
  return plugin?.getState(editor.state).active;
}

it("skips shortcut reads while typing but respects a newly disabled slash command", () => {
  editor = new Editor({ extensions: getExtensions(SlashCommand), content: "<h1>Note</h1><p></p>" });
  editor.commands.setTextSelection(7);
  const reads = vi.spyOn(Storage.prototype, "getItem");
  for (const char of "typing") editor.commands.insertContent(char);
  expect(reads.mock.calls.filter(([key]) => key === "notefast_commands_config")).toHaveLength(0);
  localStorage.setItem("notefast_commands_config", JSON.stringify([{ id: "slash", enabled: false }]));
  editor.commands.insertContent(" /");
  expect(reads).toHaveBeenCalledWith("notefast_commands_config");
  expect(slashIsActive()).toBe(false);
});

it("keeps the validated slash trigger without consuming letters or modifier shortcuts", () => {
  editor = new Editor({ extensions: getExtensions(SlashCommand), content: "<h1>Note</h1><p></p>" });
  editor.commands.setTextSelection(7);
  localStorage.setItem("notefast_commands_config", JSON.stringify([{ id: "slash", hotkey: "A" }]));
  expect(getStoredCommandsConfig().find(c => c.id === "slash")?.hotkey).toBe("/");
  editor.commands.insertContent("A");
  expect(slashIsActive()).toBe(false);
  localStorage.setItem("notefast_commands_config", JSON.stringify([{ id: "slash", hotkey: "⌘J" }]));
  expect(getStoredCommandsConfig().find(c => c.id === "slash")?.hotkey).toBe("⌘J");
  editor.commands.insertContent(" /");
  expect(slashIsActive()).toBe(true);
});

it("loads one grammar per language and refreshes matching blocks at their current offsets", async () => {
  const language = "test-queued";
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const loader = vi.fn(async () => {
    await pending;
    return { default: () => ({ keywords: "testword", contains: [] }) };
  });
  LOWLIGHT_LANGUAGE_LOADERS[language] = loader;
  try {
    editor = new Editor({ extensions: getExtensions(), content: "<h1>Note</h1>" });
    editor.commands.insertContentAt(editor.state.doc.content.size, Array.from({ length: 2 }, () => ({
      type: "codeBlock", attrs: { language }, content: [{ type: "text", text: "testword" }],
    })));
    editor.commands.insertContentAt(1, "longer ");
    expect(loader).toHaveBeenCalledOnce();
    expect(editor.view.dom.querySelector(".hljs-keyword")).toBeNull();
    finish();
    await vi.waitFor(() => expect(editor.view.dom.querySelectorAll(".hljs-keyword")).toHaveLength(2));
    expect(editor.view.dom.querySelector("h1")?.textContent).toBe("longer Note");
  } finally {
    delete LOWLIGHT_LANGUAGE_LOADERS[language];
  }
});

it("does not apply a late grammar to the wrong note", async () => {
  const language = "test-switched";
  LOWLIGHT_LANGUAGE_LOADERS[language] = async () => ({
    default: () => ({ keywords: "testword", contains: [] }),
  });
  try {
    editor = new Editor({ extensions: getExtensions(), content: "<h1>Note</h1>" });
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: "codeBlock", attrs: { language }, content: [{ type: "text", text: "testword" }],
    });
    editor.commands.setContent('<h1>Other note</h1><pre><code class="language-text">testword</code></pre>');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(editor.view.dom.querySelector(".hljs-keyword")).toBeNull();
    expect(editor.view.dom.querySelector("h1")?.textContent).toBe("Other note");
  } finally {
    delete LOWLIGHT_LANGUAGE_LOADERS[language];
  }
});
