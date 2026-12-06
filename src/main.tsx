import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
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

const SettingsApp = React.lazy(() => import("./SettingsApp"));
const UpdatePreview = import.meta.env.DEV
  ? React.lazy(() => import("./dev/UpdatePreview"))
  : null;
const isUpdatePreview = import.meta.env.DEV &&
  new URLSearchParams(window.location.search).get("preview") === "updates";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isUpdatePreview && UpdatePreview ? (
      <React.Suspense fallback={null}>
        <UpdatePreview />
      </React.Suspense>
    ) : isSettings ? (
      <React.Suspense fallback={null}>
        <SettingsApp />
      </React.Suspense>
    ) : <App />}
  </React.StrictMode>
);
