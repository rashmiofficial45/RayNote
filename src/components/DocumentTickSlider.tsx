import React, { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { edgeFeedback } from "../lib/haptics";

interface DocumentTickSliderProps {
  scrollContainerRef: React.RefObject<HTMLElement | null>;
  className?: string;
}

export function DocumentTickSlider({
  scrollContainerRef,
  className = "",
}: DocumentTickSliderProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [isScrollable, setIsScrollable] = useState(false);
  const [isCompact, setIsCompact] = useState(() => {
    return typeof window !== "undefined" ? window.innerWidth < 180 || window.innerHeight < 140 : false;
  });
  const [isDragging, setIsDragging] = useState(false);
  const [trackHeight, setTrackHeight] = useState(300);

  const tickCount = Math.min(36, Math.max(16, Math.floor(trackHeight / 14)));
  const trackRef = useRef<HTMLDivElement>(null);
  const maxScrollRef = useRef(0);
  const activeIndexRef = useRef(0);
  const rafId = useRef<number | null>(null);
  const dragRafId = useRef<number | null>(null);
  const activeDrag = useRef<{
    pointerId: number;
    clientY: number;
    feedback?: (ratio: number) => void;
  } | null>(null);

  // Responsive: only hide on microscopic window size (< 180px width or < 140px height)
  useEffect(() => {
    const handleResize = () => {
      setIsCompact(window.innerWidth < 180 || window.innerHeight < 140);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const updateTrackHeight = useCallback(() => {
    if (trackRef.current) {
      const h = trackRef.current.clientHeight;
      if (h > 0) {
        setTrackHeight((prev) => (Math.abs(h - prev) > 4 ? h : prev));
      }
    }
  }, []);

  const updateScrollProgress = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const maxScroll = maxScrollRef.current;
    const progress = maxScroll > 0 ? Math.max(0, Math.min(1, container.scrollTop / maxScroll)) : 0;
    const index = Math.round(progress * (tickCount - 1));
    if (index !== activeIndexRef.current) {
      activeIndexRef.current = index;
      setActiveIndex(index);
    }
  }, [scrollContainerRef, tickCount]);

  const measureScrollRange = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const maxScroll = container.scrollHeight - container.clientHeight;
    if (maxScroll !== maxScrollRef.current) {
      const wasScrollable = maxScrollRef.current > 20;
      maxScrollRef.current = maxScroll;
      const scrollable = maxScroll > 20;
      if (scrollable !== wasScrollable) setIsScrollable(scrollable);
    }
    updateScrollProgress();
  }, [scrollContainerRef, updateScrollProgress]);

  // Track element observer
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const observer = new ResizeObserver(() => {
      updateTrackHeight();
    });
    observer.observe(track);
    updateTrackHeight();
    return () => observer.disconnect();
  }, [updateTrackHeight]);

  // Attach scroll & resize observers with mounting retry to ensure immediate startup presence
  useEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;
    let mutationObserver: MutationObserver | null = null;
    let activeContainer: HTMLElement | null = null;

    const onScroll = () => {
      if (rafId.current !== null) return;
      rafId.current = requestAnimationFrame(() => {
        rafId.current = null;
        updateScrollProgress();
      });
    };

    const attach = () => {
      if (cancelled) return;
      const container = scrollContainerRef.current;
      if (!container) {
        requestAnimationFrame(attach);
        return;
      }
      activeContainer = container;
      container.addEventListener("scroll", onScroll, { passive: true });

      observer = new ResizeObserver(() => {
        updateTrackHeight();
        measureScrollRange();
      });
      observer.observe(container);
      if (container.firstElementChild) {
        observer.observe(container.firstElementChild);
      }

      mutationObserver = new MutationObserver(() => {
        if (container.firstElementChild && observer) {
          try {
            observer.observe(container.firstElementChild);
          } catch {}
        }
        updateTrackHeight();
        measureScrollRange();
      });
      mutationObserver.observe(container, { childList: true, subtree: false });

      updateTrackHeight();
      measureScrollRange();
    };

    attach();

    const handleVisibilityOrHide = () => {
      if (document.hidden) {
        if (rafId.current) {
          cancelAnimationFrame(rafId.current);
          rafId.current = null;
        }
        if (dragRafId.current !== null) {
          cancelAnimationFrame(dragRafId.current);
          dragRafId.current = null;
        }
      } else {
        updateTrackHeight();
        measureScrollRange();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityOrHide);
    window.addEventListener("panel-will-hide" as any, handleVisibilityOrHide);
    window.addEventListener("panel-did-show" as any, handleVisibilityOrHide);

    return () => {
      cancelled = true;
      if (rafId.current) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      if (dragRafId.current !== null) {
        cancelAnimationFrame(dragRafId.current);
        dragRafId.current = null;
      }
      if (activeContainer) {
        activeContainer.removeEventListener("scroll", onScroll);
      }
      if (observer) {
        observer.disconnect();
      }
      if (mutationObserver) {
        mutationObserver.disconnect();
      }
      document.removeEventListener("visibilitychange", handleVisibilityOrHide);
      window.removeEventListener("panel-will-hide" as any, handleVisibilityOrHide);
      window.removeEventListener("panel-did-show" as any, handleVisibilityOrHide);
    };
  }, [scrollContainerRef, updateTrackHeight, updateScrollProgress, measureScrollRange]);

  // Generate discrete tick marks representing sections / parts of the document with big and small bars
  const ticks = useMemo(() => {
    return Array.from({ length: tickCount }, (_, id) => {
      // Big and small bar pattern matching the document spine in screenshot
      const isBig = id === 0 || id === 2 || (id > 2 && (id % 7 === 0 || id % 11 === 0));
      return { id, isBig };
    });
  }, [tickCount]);

  // Smoothly scroll to a specific tick part or ratio
  const scrollToRatio = useCallback(
    (ratio: number, smooth: boolean = false) => {
      const container = scrollContainerRef.current;
      if (!container) return;

      const clampedRatio = Math.max(0, Math.min(1, ratio));
      const maxScroll = container.scrollHeight - container.clientHeight;
      const targetY = clampedRatio * maxScroll;

      if (smooth) {
        container.scrollTo({
          top: targetY,
          behavior: "smooth",
        });
      } else {
        if (maxScroll > 20) activeDrag.current?.feedback?.(clampedRatio);
        container.scrollTop = targetY;
      }
    },
    [scrollContainerRef]
  );

  const getRatioFromClientY = useCallback((clientY: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return 0;
    const relativeY = clientY - rect.top;
    return Math.max(0, Math.min(1, relativeY / rect.height));
  }, []);

  // Pointer drag directly on the right bars
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || activeDrag.current) return;
    e.preventDefault();
    e.stopPropagation();
    const container = scrollContainerRef.current;
    const range = container ? container.scrollHeight - container.clientHeight : 0;
    activeDrag.current = {
      pointerId: e.pointerId,
      clientY: e.clientY,
      feedback: container && range > 20 ? edgeFeedback(container.scrollTop / range, 0, 1) : undefined,
    };
    setIsDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);

    scrollToRatio(getRatioFromClientY(e.clientY));
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = activeDrag.current;
    if (drag?.pointerId !== e.pointerId) return;
    e.preventDefault();

    drag.clientY = e.clientY;
    if (dragRafId.current !== null) return;
    dragRafId.current = requestAnimationFrame(() => {
      dragRafId.current = null;
      scrollToRatio(getRatioFromClientY(drag.clientY));
    });
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeDrag.current?.pointerId !== e.pointerId) return;
    setIsDragging(false);
    if (dragRafId.current !== null) {
      cancelAnimationFrame(dragRafId.current);
      dragRafId.current = null;
    }
    // Pointerup can arrive before the queued movement reaches its next frame.
    if (e.type === "pointerup") {
      scrollToRatio(getRatioFromClientY(e.clientY));
    }
    activeDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  // Clicking an individual bar smoothly scrolls to that part
  const handleTickClick = (index: number, e: React.MouseEvent) => {
    e.stopPropagation();
    if (ticks.length <= 1) return;
    const ratio = index / (ticks.length - 1);
    scrollToRatio(ratio, true);
  };

  // Only hide on microscopic window size where UI cannot fit
  if (isCompact) {
    return null;
  }

  return (
    <div
      className={`doc-tick-slider-wrapper ${isDragging ? "is-dragging" : ""} ${isScrollable ? "is-scrollable" : "is-static"} ${className}`}
      title="Document parts indicator (drag or click bars to scroll)"
    >
      <div
        ref={trackRef}
        className="doc-tick-slider-track"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
      >
        <div className="doc-tick-column">
          {ticks.map((tick, index) => {
            const isActive = index === activeIndex;
            const isCrossed = index <= activeIndex;

            return (
              <div
                key={tick.id}
                onClick={(e) => handleTickClick(index, e)}
                className={`doc-tick-item ${tick.isBig ? "is-big" : "is-small"} ${
                  isActive ? "is-active" : ""
                } ${isCrossed ? "is-crossed" : ""}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
