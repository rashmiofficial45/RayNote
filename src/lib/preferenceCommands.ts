import { invoke } from "@tauri-apps/api/core";
import { broadcastSync } from "./settingsSync";
import { safeLocalStorageGetItem, safeLocalStorageSetItem } from "./storage";

// Keep palette actions and user-assigned keyboard shortcuts on the same path.
export function togglePreference(id: "toggle-esc-loses-focus" | "toggle-menu-bar" | "toggle-smooth-caret") {
  if (id === "toggle-esc-loses-focus") {
    const value = safeLocalStorageGetItem("notefast_esc_loses_focus") !== "true";
    safeLocalStorageSetItem("notefast_esc_loses_focus", String(value));
    broadcastSync({ type: "esc_loses_focus", value });
    return value ? "Escape key will now drop focus" : "Escape key will now hide Notes window";
  }
  if (id === "toggle-menu-bar") {
    const value = safeLocalStorageGetItem("notefast_show_menubar") === "false";
    safeLocalStorageSetItem("notefast_show_menubar", String(value));
    broadcastSync({ type: "menu_bar", value });
    invoke("set_menu_bar_visible", { visible: value }).catch(console.error);
    return value ? "Menu bar toggle button enabled" : "Menu bar toggle button disabled";
  }
  const enabled = safeLocalStorageGetItem("notefast_smooth_caret") === "false";
  safeLocalStorageSetItem("notefast_smooth_caret", String(enabled));
  document.documentElement.dataset.smoothCaret = String(enabled);
  window.dispatchEvent(new CustomEvent("notefast_toggle_smooth_caret", { detail: { enabled } }));
  return enabled ? "Smooth Caret Animation Enabled" : "Smooth Caret Animation Disabled";
}
