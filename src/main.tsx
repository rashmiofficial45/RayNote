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
const App = React.lazy(() => import("./App"));
const SettingsApp = React.lazy(() => import("./SettingsApp"));
const UpdatePreview = import.meta.env.DEV
  ? React.lazy(() => import("./dev/UpdatePreview"))
  : null;
const isUpdatePreview = import.meta.env.DEV &&
  new URLSearchParams(window.location.search).get("preview") === "updates";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <React.Suspense fallback={null}>
      {isUpdatePreview && UpdatePreview ? <UpdatePreview /> : isSettings ? <SettingsApp /> : <App />}
    </React.Suspense>
  </React.StrictMode>
);
