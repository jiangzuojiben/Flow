import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { TimelineLayout, type ReadingPosition } from "./timelineLayout";
import { hitElement, hitRange, type TimelineHit } from "./timelineSearch";

export type TimelineMemory = {
  expanded: Set<string>;
  imageHeights: Map<string, number>;
  position?: ReadingPosition & { bodyOffset?: number };
  seen?: string;
  search?: { query: string; hit?: TimelineHit };
};

// Only keep inactive tabs in this bounded, in-memory cache. CLI previews are
// independent and queries never enter persisted layouts.
const positions = new Map<string, TimelineMemory>();

export function useTimelineMemory(key?: string) {
  const memory = useMemo<TimelineMemory>(() => (key && positions.get(key)) ||
    { expanded: new Set(), imageHeights: new Map() }, [key]);
  useLayoutEffect(() => {
    if (!key) return;
    positions.delete(key);
    return () => {
      if (memory.position || memory.search || memory.expanded.size) positions.set(key, memory);
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    };
  }, [key, memory]);
  return memory;
}

export function hasTimelineSelection(view: HTMLElement) {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed &&
    (view.contains(selection.anchorNode) || view.contains(selection.focusNode));
}

type Hit = TimelineHit & { query: string };
type Rows = { id: string }[];
const atEnd = (view: HTMLElement) => view.scrollHeight - view.clientHeight - view.scrollTop < 2;

export function useTimelineWindow(ref: RefObject<HTMLDivElement | null>, rows: Rows, memory: TimelineMemory,
  find: boolean, hit: Hit | undefined, navigation: object | undefined = hit) {
  const [layout] = useState(() => new TimelineLayout(rows));
  const [windowRange, setRange] = useState(() => layout.window(memory.position ? layout.offset(memory.position) : layout.height - 800, 800));
  const range = layout.retain(rows, windowRange);
  const [jump, setJump] = useState(!!memory.position);
  const intent = useRef(0);
  const restored = useRef(memory.search && navigation);
  const landing = useRef<number | undefined>(undefined);
  const reveal = useRef<{ top?: number } | undefined>(undefined);
  const mark = useRef<Range | undefined>(undefined);
  const padding = useRef(0);
  const resize = useRef<ResizeObserver | undefined>(undefined);
  const changes = useRef<MutationObserver | undefined>(undefined);
  // A send receipt can arrive after its message is already on screen.
  const latest = useRef(rows.at(-1)?.id);

  function draw(y: number, height: number) {
    const next = layout.window(y, height);
    setRange(old => old.first === next.first && old.end === next.end &&
      old.before === next.before && old.after === next.after ? old : next);
  }

  function save(position?: ReadingPosition) {
    memory.position = position;
    if (!position) memory.seen = latest.current;
    const view = ref.current;
    // A live status or tool above the text can change height *within* a tall
    // reply. Retain the offset into the body as well as the virtual row.
    if (position && view && position.offset > 0) {
      const row = Array.from(view.querySelectorAll<HTMLElement>(".conversation > [data-message]"))
        .find(el => el.dataset.message === position.id);
      const body = row?.querySelector(":scope > .message-body:not(.work-progress)")?.getBoundingClientRect();
      if (body) {
        const bodyOffset = view.getBoundingClientRect().top - body.top;
        if (bodyOffset >= 0 && bodyOffset < body.height) memory.position = { ...position, bodyOffset };
      }
    }
    setJump(!!position && (!view || !atEnd(view)));
  }

  // Record the actual (possibly clamped or rounded) landing synchronously. A delayed
  // scroll event from our own measurement must never turn reading into following.
  function move(view: HTMLDivElement, top: number) {
    view.scrollTop = top;
    landing.current = view.scrollTop;
    if (!memory.position || range.end === rows.length && atEnd(view)) memory.seen = latest.current;
    setJump(!!memory.position && !atEnd(view));
    draw(view.scrollTop - padding.current, view.clientHeight);
  }

  function read(view: HTMLDivElement | null) {
    if (!view?.clientHeight || landing.current === undefined || view.scrollTop === landing.current) return;
    const bottom = atEnd(view);
    // A shorter layout can clamp scrollTop before observers run. This is not
    // a request to abandon a search or resume following the conversation.
    if (bottom && view.scrollTop < landing.current) return;
    intent.current++;
    landing.current = view.scrollTop;
    reveal.current = undefined;
    const y = view.scrollTop - padding.current;
    save(bottom ? undefined : layout.anchor(y));
    draw(y, view.clientHeight);
  }

  function scrollToEnd() {
    reveal.current = undefined;
    save();
    if (ref.current?.clientHeight) move(ref.current, ref.current.scrollHeight);
  }

  // Capture intent at submission, then follow only on local, successful
  // delivery. A later selection, search or scroll wins over a slow receipt.
  function beginSend() {
    const started = intent.current;
    return () => {
      read(ref.current);
      if (ref.current && started === intent.current) scrollToEnd();
    };
  }

  function inspectActivity() {
    // Expanding a historical tool is a reading gesture. Don't keep centering
    // the search hit below it or let a tall output move its summary offscreen.
    intent.current++;
    reveal.current = undefined;
    const view = ref.current;
    if (!view) return;
    if (!memory.position) save(layout.anchor(view.scrollTop - padding.current));
  }

  // The Highlight registry is shared between split panes. Remove only this
  // timeline's range, leaving the selection and the other pane untouched.
  function highlight(match?: Range) {
    if (!globalThis.CSS?.highlights || typeof Highlight === "undefined") return;
    if (mark.current) CSS.highlights.get("chat-hit")?.delete(mark.current);
    mark.current = match;
    if (match) {
      if (!CSS.highlights.has("chat-hit")) CSS.highlights.set("chat-hit", new Highlight());
      CSS.highlights.get("chat-hit")!.add(match);
    }
  }

  function align() {
    const view = ref.current;
    if (!view?.clientHeight) return;
    // The user can move the scrollbar between render and delivery of onScroll.
    read(view);
    const list = view.firstElementChild!;
    padding.current = parseFloat(getComputedStyle(list).paddingTop) || 0;
    if (!memory.position && hasTimelineSelection(view)) inspectActivity();
    const elements = Array.from(list.querySelectorAll<HTMLElement>(":scope > [data-message]"));
    layout.measure(range.first, elements.map(el => el.getBoundingClientRect().height));
    const row = hit && elements.find(el => el.dataset.message === hit.id);
    const target = reveal.current;
    const body = row && hit && hitElement(row, hit);
    if (target && body && hit?.part !== "body") {
      // A user may have closed the native details since the previous Enter.
      const earlier = body.closest<HTMLDetailsElement>(".earlier-tools, .work-log");
      const tool = (hit?.part === "output" || hit?.part === "decision") && body.closest("details");
      if (earlier && !earlier.open) earlier.open = true;
      if (tool && !tool.open) tool.open = true;
    }
    const match = body && hit ? hitRange(body, hit.query, hit.occurrence) : undefined;
    if (hit) highlight(match);
    if (target && hit) {
      if (!row) {
        const index = rows.findIndex(r => r.id === hit.id);
        if (index >= 0) {
          draw(layout.offset({ id: hit.id, index, offset: 0 }) - view.clientHeight / 2, view.clientHeight);
          return;
        }
        reveal.current = undefined;
      } else {
        // A query can include Markdown syntax omitted by the renderer.
        const rect = (match ?? body ?? row).getBoundingClientRect();
        const scroller = match?.startContainer.parentElement?.closest("pre, table");
        if (scroller && scroller.scrollWidth > scroller.clientWidth) {
          const bounds = scroller.getBoundingClientRect();
          if (rect.left < bounds.left || rect.right > bounds.right)
            scroller.scrollLeft += rect.left - bounds.left - 24;
        }
        // Center once. Queue rows disappearing below us change clientHeight,
        // but the reader's line should keep its original pixel position.
        const y = view.scrollTop + rect.top - view.getBoundingClientRect().top;
        const top = target.top ?? (view.clientHeight - Math.min(rect.height, 80)) / 2;
        move(view, y - Math.min(top, view.clientHeight - 32));
        // A result at either edge might not fit at the requested center.
        target.top = y - view.scrollTop;
        save(layout.anchor(view.scrollTop - padding.current));
        return;
      }
    }
    const position = memory.position;
    if (position?.bodyOffset !== undefined) {
      const anchor = elements.find(el => el.dataset.message === position.id);
      const body = anchor?.querySelector(":scope > .message-body:not(.work-progress)");
      if (anchor && body) position.offset = body.getBoundingClientRect().top - anchor.getBoundingClientRect().top + position.bodyOffset;
    }
    move(view, position ? padding.current + layout.offset(position) : view.scrollHeight);
  }

  function observe() {
    resize.current?.disconnect();
    changes.current?.disconnect();
    align();
    const view = ref.current;
    if (!view) return;
    const observer = new ResizeObserver(align);
    observer.observe(view);
    view.querySelectorAll(".conversation > [data-message]").forEach(row => observer.observe(row));
    resize.current = observer;
    // Suspense and same-height streaming replacements need a fresh DOM Range
    // even when ResizeObserver has nothing to report.
    const row = hit && view.querySelector<HTMLElement>(".conversation > .found");
    if (row && hit) {
      const observer = new MutationObserver(align);
      const root = hit.part === "body" ? hitElement(row, hit) ?? row : row;
      observer.observe(root, { childList: true, characterData: true, subtree: true });
      changes.current = observer;
    }
  }
  useLayoutEffect(() => {
    intent.current++;
    // A stream can add/remove a match while the user is reading elsewhere.
    // Only a navigation request can re-arm scrolling after a manual gesture.
    const restoring = find && navigation && restored.current === navigation;
    if (!restoring) restored.current = undefined;
    reveal.current = find && hit && !restoring ? {} : undefined;
    if (find && !restoring && !memory.position && ref.current && landing.current !== undefined)
      save(layout.anchor(ref.current.scrollTop - padding.current));
    if (!find && ref.current?.clientHeight && landing.current !== undefined && atEnd(ref.current) && !hasTimelineSelection(ref.current)) save();
  }, [navigation, find]);
  useLayoutEffect(() => {
    const selection = () => {
      const view = ref.current;
      if (!view?.clientHeight) return;
      if (hasTimelineSelection(view)) inspectActivity();
      else if (!find && atEnd(view)) save();
    };
    document.addEventListener("selectionchange", selection);
    return () => document.removeEventListener("selectionchange", selection);
  }, [find]);
  useLayoutEffect(() => {
    // Keep observers attached on stream deltas. A pinned chat needs its new
    // landing in this commit, even when resize delivery is throttled.
    read(ref.current);
    latest.current = rows.at(-1)?.id;
    if (layout.sync(rows)) observe();
    else if (!memory.position) align();
  }, [rows]);
  useLayoutEffect(() => {
    observe();
    return () => {
      resize.current?.disconnect();
      changes.current?.disconnect();
      highlight();
    };
  }, [range, hit, find]);

  const seen = jump && memory.seen && memory.seen !== rows.at(-1)?.id ? rows.findLastIndex(row => row.id === memory.seen) : -1;
  const unreadCount = seen < 0 ? 0 : rows.length - seen - 1;
  return { ...range, jump, unread: unreadCount > 0, unreadCount, beginSend, scrollToEnd, inspectActivity, onScroll: () => read(ref.current) };
}
