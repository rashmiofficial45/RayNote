import type { NoteSummary } from "../lib/db";
import { updateGlass } from "./updateGlass";
import { useEffect, useState } from "react";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "../lib/storage";
import { Editor } from "../editor/Editor";
import { Plus } from "lucide-react";
import { SwitchConflictInfo } from "./SwitchConflictModal";

import { Onboarding, WelcomeIcons } from "./Onboarding";

const welcomeKey = "raynote_welcome_completed";

interface NoteEditorProps {
  noteId: string | null;
  imageDropRef?: React.Ref<(file: File) => void>;
  hasNotes?: boolean;
  createCommand?: { enabled: boolean; hotkey: string };
  onNewNote?: () => void;
  content?: string | null;
  noteTitle?: string;
  onSetTitle?: (title: string) => void;
  onReadOnlyNoteChange?: (noteId: string | null) => void;
  onUpdate: (id: string, content: string, titleHint?: string, previewHint?: string, journal?: boolean) => Promise<string | void> | string | void;
  onRecoverOrphan?: (content: string) => void;
  onDocumentLoaded?: (summary: NoteSummary) => void;
  onSwitchFailed?: (failedId: string, error: unknown) => void;
  onSwitchConflict?: (info: SwitchConflictInfo) => void;
  onInitialDocumentSettled?: (noteId: string, loaded: boolean) => void;
  zoomLevel: number;
  showBlockControls?: boolean;
  isFullscreen?: boolean;
  isFindOpen?: boolean;
  onCloseFind?: () => void;
  onNavigateToNote?: (noteId: string) => void;
}

export function NoteEditor({
  noteId,
  imageDropRef,
  hasNotes,
  createCommand,
  onNewNote,
  content,
  noteTitle,
  onSetTitle,
  onReadOnlyNoteChange,
  onUpdate,
  onRecoverOrphan,
  onDocumentLoaded,
  onSwitchFailed,
  onSwitchConflict,
  onInitialDocumentSettled,
  zoomLevel,
  showBlockControls,
  isFullscreen,
  isFindOpen,
  onCloseFind,
  onNavigateToNote,
}: NoteEditorProps) {
  const [hasUsedNotes, setHasUsedNotes] = useState(() => safeLocalStorageGetItem(welcomeKey) === "1");

  function finishWelcome() {
    safeLocalStorageSetItem(welcomeKey, "1");
    setHasUsedNotes(true);
  }

  useEffect(() => {
    if (hasNotes && !hasUsedNotes) finishWelcome();
  }, [hasNotes, hasUsedNotes]);

  if (!noteId && hasNotes === false && !hasUsedNotes && onNewNote) {
    return <Onboarding onCreate={onNewNote} onSkip={finishWelcome} />;
  }

  if (!noteId) {
    const emptyLibrary = hasNotes === false;
    return (
      <div className="note-empty-state flex flex-1 min-h-0 min-w-0 flex-col overflow-y-auto overflow-x-hidden">
        <div className="note-empty-content flex w-full max-w-md shrink-0 flex-col items-center text-center">
          <WelcomeIcons />
          <h1 className="text-[23px] font-semibold tracking-tight text-[var(--text-primary)]">
            {emptyLibrary ? <>What’s on your <mark>mind?</mark></> : "No note open"}
          </h1>
          <p className="mt-1 text-[13px] leading-5 text-[var(--text-secondary)]">
            {emptyLibrary ? "Notes save automatically on this Mac." : "Open an existing note or create a new one."}
          </p>
          {onNewNote && (
            <button type="button" {...updateGlass} className="tour-primary note-empty-create" onClick={onNewNote}>
              <Plus aria-hidden="true" size={17} />
              New note
              {createCommand?.enabled && createCommand.hotkey && (
                <kbd className="note-empty-shortcut">{createCommand.hotkey}</kbd>
              )}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Notice: No key={noteId}! The Editor component stays permanently mounted.
  // Note switching happens in place via document replacement, eliminating unmount/remount flicker.
  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <Editor
        noteId={noteId}
        imageDropRef={imageDropRef}
        noteTitle={noteTitle}
        onSetTitle={onSetTitle}
        onReadOnlyNoteChange={onReadOnlyNoteChange}
        initialContent={content || ""}
        onUpdate={onUpdate}
        onRecoverOrphan={onRecoverOrphan}
        onDocumentLoaded={onDocumentLoaded}
        onSwitchFailed={onSwitchFailed}
        onSwitchConflict={onSwitchConflict}
        onInitialDocumentSettled={onInitialDocumentSettled}
        zoomLevel={zoomLevel}
        showBlockControls={showBlockControls}
        isFullscreen={isFullscreen}
        isFindOpen={isFindOpen}
        onCloseFind={onCloseFind}
        onNavigateToNote={onNavigateToNote}
      />
    </div>
  );
}
