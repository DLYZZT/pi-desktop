export type PanelTabMoveHandler = (tabId: string, targetTabId: string, after: boolean) => void;

/** Keep reordering inside the strip instead of starting an OS drag session. */
export function bindPanelTabReorder(strip: HTMLElement, onMove: PanelTabMoveHandler): () => void {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let gesture: {
    source: HTMLElement;
    button: HTMLButtonElement;
    pointerId: number;
    startX: number;
    startY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null = null;
  let target: HTMLElement | null = null;
  let frame = 0;
  let suppressClick = false;

  function clear() {
    const previous = gesture;
    gesture = null;
    target?.removeAttribute("data-drop-side");
    target = null;
    cancelAnimationFrame(frame);
    frame = 0;
    if (previous?.button.hasPointerCapture(previous.pointerId))
      previous.button.releasePointerCapture(previous.pointerId);
  }

  function updateTarget() {
    if (!gesture) return;
    if (!strip.contains(gesture.source)) return clear();
    const { source, x, y } = gesture;
    const candidate = strip.ownerDocument.elementFromPoint(x, y)?.closest<HTMLElement>("[data-panel-tab-id]");
    const next =
      candidate &&
      candidate !== source &&
      strip.contains(candidate) &&
      candidate.dataset.panelTabKind === source.dataset.panelTabKind
        ? candidate
        : null;
    if (target !== next) target?.removeAttribute("data-drop-side");
    target = next;
    if (target) {
      const rect = target.getBoundingClientRect();
      target.dataset.dropSide = x < rect.left + rect.width / 2 ? "before" : "after";
    }

    // Holding near an edge reveals off-screen tabs without moving the page.
    const bounds = strip.getBoundingClientRect();
    if (frame || y < bounds.top || y > bounds.bottom || x < bounds.left || x > bounds.right) return;
    const step = x < bounds.left + 24 ? -8 : x > bounds.right - 24 ? 8 : 0;
    if (step)
      frame = requestAnimationFrame(() => {
        frame = 0;
        const before = strip.scrollLeft;
        strip.scrollLeft += step;
        if (strip.scrollLeft !== before) updateTarget();
      });
  }

  strip.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClick = false;
      clear();
      const button =
        event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[aria-pressed]") : null;
      const source = button?.closest<HTMLElement>("[data-panel-tab-id]");
      if (!button || !source || event.pointerType === "touch") return;
      gesture = {
        source,
        button,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
      button.setPointerCapture(event.pointerId);
    },
    options,
  );

  function track(event: PointerEvent) {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (!gesture.moved && Math.hypot(gesture.x - gesture.startX, gesture.y - gesture.startY) < 5) return;
    gesture.moved = true;
    updateTarget();
  }
  strip.addEventListener("pointermove", track, options);
  strip.addEventListener(
    "pointerup",
    (event) => {
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      track(event);
      const from = gesture?.source.dataset.panelTabId;
      const to = target?.dataset.panelTabId;
      const after = target?.dataset.dropSide === "after";
      suppressClick = gesture?.moved === true;
      clear();
      if (from && to && suppressClick) onMove(from, to, after);
    },
    options,
  );
  const cancel = (event: PointerEvent) => {
    if (gesture?.pointerId === event.pointerId) clear();
  };
  strip.addEventListener("dragstart", (event) => event.preventDefault(), options);
  strip.addEventListener("pointercancel", cancel, options);
  strip.addEventListener("lostpointercapture", cancel, options);
  strip.ownerDocument.addEventListener(
    "keydown",
    (event) => {
      if (gesture && event.key === "Escape") {
        suppressClick = true;
        clear();
        event.preventDefault();
      }
    },
    options,
  );
  window.addEventListener("blur", clear, options);
  strip.addEventListener(
    "click",
    (event) => {
      if (suppressClick && event.detail !== 0) {
        event.preventDefault();
        event.stopPropagation();
      }
      suppressClick = false;
    },
    { ...options, capture: true },
  );
  return () => {
    controller.abort();
    clear();
  };
}
