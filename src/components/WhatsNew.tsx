import { useEffect, useRef } from "react";
import { Sparkles } from "lucide-react";
import { whatsNew } from "../lib/whatsNew";

export function WhatsNewList() {
  return (
    <ul className="whats-new-list">
      {whatsNew.items.map(item => (
        <li key={item.title}>
          <strong>{item.title}</strong>
          <span>{item.description}</span>
        </li>
      ))}
    </ul>
  );
}

export function WhatsNewDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal?.();
    dialog?.querySelector("button")?.focus();
    return () => dialog?.close?.();
  }, []);

  return (
    <dialog ref={dialogRef} className="trash-dialog whats-new-dialog" aria-labelledby="whats-new-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}>
      <header className="trash-header">
        <h2 id="whats-new-title"><Sparkles size={18} aria-hidden="true" />What’s New in RayNote {whatsNew.version}</h2>
      </header>
      <WhatsNewList />
      <div className="trash-actions">
        <button type="button" onClick={onClose}>Continue</button>
      </div>
    </dialog>
  );
}
