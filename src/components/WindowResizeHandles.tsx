import React, { useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type ResizeDirection =
  | "East"
  | "North"
  | "NorthEast"
  | "NorthWest"
  | "South"
  | "SouthEast"
  | "SouthWest"
  | "West";

interface NativeWindowFrame {
  x: f64;
  y: f64;
  width: f64;
  height: f64;
}
type f64 = number;

interface ActiveDrag {
  direction: ResizeDirection;
  startScreenX: number;
  startScreenY: number;
  startFrame: NativeWindowFrame;
  lastFrame: NativeWindowFrame;
  pointerId: number;
  rafId: number | null;
}

const MIN_WIDTH = 320;
const MIN_HEIGHT = 400;

export function WindowResizeHandles() {
  const handlesRef = useRef<HTMLDivElement>(null);
  const activeDragRef = useRef<ActiveDrag | null>(null);
  const pendingDownRef = useRef<{ pointerId: number; released: boolean } | null>(null);

  const frameWrite = useRef<Promise<void> | null>(null);

  useEffect(() => () => {
    const drag = activeDragRef.current;
    if (drag?.rafId != null) cancelAnimationFrame(drag.rafId);
    pendingDownRef.current = null;
    activeDragRef.current = null;
  }, []);

  const computeNewFrame = useCallback(
    (direction: ResizeDirection, startFrame: NativeWindowFrame, deltaX: number, deltaY: number): NativeWindowFrame => {
      let x = startFrame.x;
      let y = startFrame.y;
      let width = startFrame.width;
      let height = startFrame.height;

      // Cocoa coordinate system:
      // (0,0) is bottom-left of primary screen.
      // Origin (x, y) is bottom-left corner of the window.
      // - Moving mouse RIGHT (+deltaX): increases width or moves left origin right.
      // - Moving mouse UP (-deltaY): increases top edge (height increases, origin y unchanged).
      // - Moving mouse DOWN (+deltaY): increases bottom edge (height increases, origin y decreases).

      switch (direction) {
        case "East": {
          width = Math.max(MIN_WIDTH, startFrame.width + deltaX);
          break;
        }
        case "West": {
          const targetW = Math.max(MIN_WIDTH, startFrame.width - deltaX);
          x = startFrame.x + (startFrame.width - targetW);
          width = targetW;
          break;
        }
        case "North": {
          // Top edge: dragging UP (deltaY < 0) expands height
          height = Math.max(MIN_HEIGHT, startFrame.height - deltaY);
          break;
        }
        case "South": {
          // Bottom edge: dragging DOWN (deltaY > 0) expands height and moves origin y downwards
          const targetH = Math.max(MIN_HEIGHT, startFrame.height + deltaY);
          y = startFrame.y + (startFrame.height - targetH);
          height = targetH;
          break;
        }
        case "NorthEast": {
          width = Math.max(MIN_WIDTH, startFrame.width + deltaX);
          height = Math.max(MIN_HEIGHT, startFrame.height - deltaY);
          break;
        }
        case "NorthWest": {
          const targetW = Math.max(MIN_WIDTH, startFrame.width - deltaX);
          x = startFrame.x + (startFrame.width - targetW);
          width = targetW;
          height = Math.max(MIN_HEIGHT, startFrame.height - deltaY);
          break;
        }
        case "SouthEast": {
          width = Math.max(MIN_WIDTH, startFrame.width + deltaX);
          const targetH = Math.max(MIN_HEIGHT, startFrame.height + deltaY);
          y = startFrame.y + (startFrame.height - targetH);
          height = targetH;
          break;
        }
        case "SouthWest": {
          const targetW = Math.max(MIN_WIDTH, startFrame.width - deltaX);
          x = startFrame.x + (startFrame.width - targetW);
          width = targetW;
          const targetH = Math.max(MIN_HEIGHT, startFrame.height + deltaY);
          y = startFrame.y + (startFrame.height - targetH);
          height = targetH;
          break;
        }
      }

      return { x, y, width, height };
    },
    []
  );

  const handlePointerDown = useCallback(
    async (direction: ResizeDirection, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || activeDragRef.current) return;
      e.preventDefault();
      e.stopPropagation();

      const el = e.currentTarget;
      const pointerId = e.pointerId;
      const pending = { pointerId, released: false };
      pendingDownRef.current = pending;
      handlesRef.current?.setAttribute("data-window-resizing", "");

      try {
        el.setPointerCapture(pointerId);
      } catch {
        // Ignored if capture fails
      }

      const startScreenX = e.screenX;
      const startScreenY = e.screenY;

      try {
        // Start from the committed position even on immediate drag reversals.
        if (frameWrite.current) await frameWrite.current;
        if (pendingDownRef.current !== pending) return;
        const startFrame = await invoke<NativeWindowFrame>("get_native_window_frame");
        // If pointer was released before native call resolved, abort (R18)
        if (
          pendingDownRef.current !== pending || pending.released
        ) {
          return;
        }

        activeDragRef.current = {
          direction,
          startScreenX,
          startScreenY,
          startFrame,
          lastFrame: startFrame,
          pointerId,
          rafId: null,
        };
      } catch {
        // A failed lookup must not revive a released or superseded drag.
        if (pendingDownRef.current !== pending || pending.released) return;
        try {
          await getCurrentWindow().startResizeDragging(direction);
        } catch {
          // Ignored
        } finally {
          if (pendingDownRef.current === pending) {
            pendingDownRef.current = null;
            handlesRef.current?.removeAttribute("data-window-resizing");
          }
        }
      }
    },
    []
  );

  // At most one IPC write can be outstanding. Slow frames skip intermediate
  // positions instead of replaying the pointer's entire path after it stops.
  const scheduleFrame = useCallback(function schedule(drag: ActiveDrag) {
    if (drag.rafId !== null || frameWrite.current) return;
    drag.rafId = requestAnimationFrame(() => {
      drag.rafId = null;
      if (activeDragRef.current !== drag) return;
      const frame = drag.lastFrame;
      const write = invoke<void>("set_native_window_frame", { ...frame, save: false })
        .catch(() => {});
      frameWrite.current = write;
      void write.then(() => {
        if (frameWrite.current === write) frameWrite.current = null;
        if (activeDragRef.current === drag && drag.lastFrame !== frame) schedule(drag);
      });
    });
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const pending = pendingDownRef.current;
    if (!pending || pending.pointerId !== e.pointerId || pending.released) return;
    pending.released = true;
    const drag = activeDragRef.current;
    if (!drag) {
      pendingDownRef.current = null;
      handlesRef.current?.removeAttribute("data-window-resizing");
      return;
    }

    activeDragRef.current = null;
    if (drag.rafId !== null) cancelAnimationFrame(drag.rafId);
    if (e.type === "pointerup") {
      drag.lastFrame = computeNewFrame(drag.direction, drag.startFrame,
        e.screenX - drag.startScreenX, e.screenY - drag.startScreenY);
    }
    // Cancellation and capture loss can report zero coordinates. In those
    // cases keep the last actual position and still finish the drag.
    const commit = () => invoke<void>("set_native_window_frame", { ...drag.lastFrame, save: true });
    const finalWrite = (frameWrite.current ? frameWrite.current.then(commit) : commit())
      .catch(() => {});
    frameWrite.current = finalWrite;
    void finalWrite.then(() => {
      if (frameWrite.current === finalWrite) frameWrite.current = null;
      if (pendingDownRef.current === pending) {
        pendingDownRef.current = null;
        handlesRef.current?.removeAttribute("data-window-resizing");
      }
    });
  }, [computeNewFrame]);

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.buttons === 0) {
      handlePointerUp(e);
      return;
    }
    const drag = activeDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.preventDefault();
    e.stopPropagation();
    drag.lastFrame = computeNewFrame(drag.direction, drag.startFrame,
      e.screenX - drag.startScreenX, e.screenY - drag.startScreenY);
    scheduleFrame(drag);
  }, [computeNewFrame, handlePointerUp, scheduleFrame]);

  return (
    <div ref={handlesRef} className="window-resize-container" aria-hidden="true"
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onLostPointerCapture={handlePointerUp}
    >
      {/* 4 Perimeter Edges (strictly 4px at the outer boundary) */}
      <div
        className="window-resize-handle edge-n"
        onPointerDown={(e) => handlePointerDown("North", e)}
      />
      <div
        className="window-resize-handle edge-s"
        onPointerDown={(e) => handlePointerDown("South", e)}
      />
      <div
        className="window-resize-handle edge-w"
        onPointerDown={(e) => handlePointerDown("West", e)}
      />
      <div
        className="window-resize-handle edge-e"
        onPointerDown={(e) => handlePointerDown("East", e)}
      />

      {/* 4 Perimeter Corners (compact 14px conforming to 28px rounded corners) */}
      <div
        className="window-resize-handle corner-nw"
        onPointerDown={(e) => handlePointerDown("NorthWest", e)}
      />
      <div
        className="window-resize-handle corner-ne"
        onPointerDown={(e) => handlePointerDown("NorthEast", e)}
      />
      <div
        className="window-resize-handle corner-sw"
        onPointerDown={(e) => handlePointerDown("SouthWest", e)}
      />
      <div
        className="window-resize-handle corner-se"
        onPointerDown={(e) => handlePointerDown("SouthEast", e)}
      />
    </div>
  );
}
