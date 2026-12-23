import { invoke } from "@tauri-apps/api/core";

// Native code coalesces feedback from both windows and the window manager.
// A missing device or a window closing mid-command must never interrupt an edit.
export async function performHaptic(kind: "alignment" | "levelChange"): Promise<void> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  try {
    await invoke("perform_haptic", { kind });
  } catch {
    // Haptics are optional.
  }
}

// A fast drag can skip the midpoint. Pulse on arrival or crossing, never on
// departure. Call only from user input, outside the shared settings sync path.
export function sliderHaptic(previous: number, next: number, min: number, max: number) {
  if (previous === next) return;
  const middle = (min + max) / 2;
  if (next === min || next === max ||
      (previous < middle && next >= middle) || (previous > middle && next <= middle)) {
    void performHaptic("alignment");
  }
}

// One latch per pointer gesture. A small movement back from a limit shouldn't
// trigger another tap when the pointer wobbles or sends its final position.
export function edgeFeedback(initial: number, min: number, max: number) {
  const edge = (value: number) => value <= min ? -1 : value >= max ? 1 : 0;
  let held = edge(initial);
  const release = Math.min(5, (max - min) * 0.02);
  return (value: number) => {
    if (max <= min) return;
    const next = edge(value);
    if (next && next !== held) void performHaptic("alignment");
    if (next || (held === -1 && value > min + release) || (held === 1 && value < max - release)) {
      held = next;
    }
  };
}
