import { useRef, useState, type ChangeEvent } from "react";
import { FolderOpen, Image as ImageIcon } from "lucide-react";
import { embedAttachments, type PreparedImport } from "../editor/importDocument";

export function ImportAttachmentsDialog({ prepared, onSave, onClose }: {
  prepared: PreparedImport;
  onSave: (prepared: PreparedImport) => Promise<void>;
  onClose: () => void;
}) {
  const images = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const select = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!files.length || saving) return;
    setSaving(true);
    setError("");
    try {
      await embedAttachments(prepared, files);
      await onSave(prepared);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not import this note. Try again.");
      setSaving(false);
    }
  };

  return (
    <div className="command-overlay" onClick={() => !saving && onClose()}>
      <div className="drop-prompt-modal" role="dialog" aria-modal="true" aria-labelledby="attachment-title"
        style={{ maxHeight: "92vh", overflowY: "auto" }}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === "Escape" && !saving) onClose();
          if (event.key === "Tab") {
            const buttons = event.currentTarget.querySelectorAll("button");
            const last = buttons[buttons.length - 1];
            if (event.shiftKey && event.target === buttons[0]) { event.preventDefault(); last.focus(); }
            if (!event.shiftKey && event.target === last) { event.preventDefault(); buttons[0].focus(); }
          }
        }}>
        <div className="drop-prompt-header">
          <div className="drop-prompt-icon"><ImageIcon size={22} /></div>
          <h3 className="drop-prompt-title" id="attachment-title">Include linked images</h3>
        </div>
        <p className="drop-prompt-desc">
          Select these images or their folder to import the note with the originals. Only the files listed here will be embedded.
        </p>
        <div className="drop-prompt-desc" style={{ maxHeight: "20vh", overflowY: "auto", overflowWrap: "anywhere" }}>
          {Array.from(prepared.images.keys(), path => <div key={path}>{path}</div>)}
        </div>
        {error && <p role="alert" className="drop-prompt-desc" style={{ overflowWrap: "anywhere" }}>{error}</p>}
        <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: "" }} onChange={select} />
        <input ref={images} type="file" hidden multiple accept="image/*" onChange={select} />
        <div className="drop-prompt-actions">
          <button autoFocus className="drop-prompt-btn upload-btn" disabled={saving} onClick={() => folder.current?.click()}>
            <FolderOpen size={16} /><span className="btn-main-label">Choose folder</span>
          </button>
          <button className="drop-prompt-btn view-btn" disabled={saving} onClick={() => images.current?.click()}>
            <ImageIcon size={16} /><span className="btn-main-label">Choose images</span>
          </button>
        </div>
        <div className="drop-prompt-footer">
          <button className="drop-prompt-cancel" disabled={saving} onClick={onClose}>{saving ? "Importing…" : "Cancel"}</button>
        </div>
      </div>
    </div>
  );
}
