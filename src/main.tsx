import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { initFrameProbe } from "./lib/frameProbe";
import { applyGlassClarity, getStoredGlassClarity } from "./lib/theme";

applyGlassClarity(getStoredGlassClarity());

if (import.meta.env.DEV) {
  initFrameProbe();
}

const isSettings =
  window.location.search.includes("window=settings") ||
  window.location.hash.includes("settings");

// Both windows share this entry. Import only the requested window so a
// Settings webview never has to load TipTap, syntax grammars or the editor.
const isUpdatePreview = import.meta.env.DEV &&
  new URLSearchParams(window.location.search).get("preview") === "updates";
const windowModule = import.meta.env.DEV && isUpdatePreview
  ? import("./dev/UpdatePreview")
  : isSettings ? import("./SettingsApp") : import("./App");

// Resolve the entry before the first render. A lazy root with an empty
// Suspense fallback delays presentation even when the chunk is ready.
void windowModule.then(({ default: WindowContent }) => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <WindowContent />
    </React.StrictMode>
  );
});
