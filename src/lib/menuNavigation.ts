export function nextMenuIndex(index: number, count: number, direction: -1 | 1, repeat: boolean): number {
  if (count === 0) return index;
  const next = index < 0 ? (direction === 1 ? 0 : count - 1) : index + direction;
  if (next >= 0 && next < count) return next;
  if (repeat) return direction === 1 ? count - 1 : 0;
  return direction === 1 ? 0 : count - 1;
}

type Edge = "first" | "last" | "pointer" | "hover";
type Movement = {
  item: HTMLElement;
  offset: number;
  velocity: number;
  scrollVelocity: number;
  frame: number;
  stop: () => void;
};

const movements = new WeakMap<HTMLElement, Movement>();

export function revealMenuItem(
  list: HTMLElement, item: HTMLElement | undefined | null, inset = 0, edge?: Edge,
): void {
  const previous = movements.get(list);
  previous?.stop();
  if (!item) {
    movements.delete(list);
    return;
  }

  const motion: Movement = { item, offset: 0, velocity: 0, scrollVelocity: 0, frame: 0, stop };
  movements.set(list, motion);
  // Newly mounted pickers already start at their first row. Avoid forcing
  // layout of the entire list before the first paint.
  if (!previous && edge === "first") {
    list.scrollTop = 0;
    return;
  }

  const row = item.getBoundingClientRect();
  const top = list.getBoundingClientRect().top + list.clientTop;
  const bottom = top + list.clientHeight;
  const start = list.scrollTop;
  let target = start;
  if (edge === "first") target = 0;
  else if (edge === "last") target = list.scrollHeight - list.clientHeight;
  else if (edge !== "hover") {
    if (row.top < top) target += row.top - top - inset;
    else if (row.bottom > bottom) target += row.bottom - bottom + inset;
  }

  const distance = previous && list.contains(previous.item)
    ? previous.item.getBoundingClientRect().top - row.top : 0;
  if (!previous || edge === "pointer" || edge === "hover" || !row.height ||
      Math.abs(distance) > row.height * 3 || Math.abs(target - start) > list.clientHeight ||
      typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (target !== start) list.scrollTop = target;
    return;
  }

  motion.offset = previous.offset + distance;
  motion.velocity = previous.velocity;
  motion.scrollVelocity = previous.scrollVelocity;
  if (!motion.offset && target === start) return;
  let scroll = start;
  let last = performance.now();
  item.dataset.menuMoving = "";
  item.style.setProperty("--selection-y", motion.offset + "px");
  list.addEventListener("wheel", interrupt, { passive: true });
  list.addEventListener("pointerdown", interrupt);
  motion.frame = requestAnimationFrame(tick);

  function stop() {
    if (!motion.frame) return;
    cancelAnimationFrame(motion.frame);
    motion.frame = 0;
    delete motion.item.dataset.menuMoving;
    motion.item.style.removeProperty("--selection-y");
    list.removeEventListener("wheel", interrupt);
    list.removeEventListener("pointerdown", interrupt);
  }

  function interrupt() {
    stop();
    movements.delete(list);
  }

  function tick(now: number) {
    if (!list.isConnected || !list.contains(motion.item)) return interrupt();
    const dt = Math.max(0, now - last) / 1000;
    last = Math.max(last, now);
    const frequency = 49;
    const decay = Math.exp(-frequency * dt);
    const v = motion.velocity + frequency * motion.offset;
    motion.offset = (motion.offset + v * dt) * decay;
    motion.velocity = (motion.velocity - frequency * v * dt) * decay;
    const sv = motion.scrollVelocity + frequency * (scroll - target);
    scroll = target + (scroll - target + sv * dt) * decay;
    motion.scrollVelocity = (motion.scrollVelocity - frequency * sv * dt) * decay;
    if (Math.abs(motion.offset) < 0.15 && Math.abs(scroll - target) < 0.15 &&
        Math.abs(motion.velocity) + Math.abs(motion.scrollVelocity) < 10) {
      list.scrollTop = target;
      motion.offset = motion.velocity = motion.scrollVelocity = 0;
      stop();
      return;
    }
    list.scrollTop = scroll;
    motion.item.style.setProperty("--selection-y", motion.offset + "px");
    motion.frame = requestAnimationFrame(tick);
  }
}
