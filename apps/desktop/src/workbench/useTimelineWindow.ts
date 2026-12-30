import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { TimelineLayout, type ReadingPosition } from "./timelineLayout";

export type TimelineMemory = { expanded: Set<string>; imageHeights: Map<string, number> };

// Only regular chats and rooms provide a cache key. The CLI preview is independent.
const positions = new Map<string, { position: ReadingPosition; memory: TimelineMemory }>();

function remember(key: string | undefined, memory: TimelineMemory, position?: ReadingPosition) {
  if (!key) return;
  positions.delete(key);
  if (position) positions.set(key, { position, memory });
  if (positions.size > 100) positions.delete(positions.keys().next().value!);
}

// Read the rendered location without changing the user's selection or scrolling
// ancestor panes. In a multi-screen reply the hit can be far from the row center.
function hitRange(row: HTMLElement, query: string, occurrence = 0) {
  const body = row.querySelector(".message-body") ?? row;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const needle = query.toLowerCase();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const value = text.nodeValue!.toLowerCase();
    let at = value.indexOf(needle);
    while (at >= 0 && occurrence > 0) {
      occurrence--;
      at = value.indexOf(needle, at + needle.length);
    }
    if (at < 0) continue;
    const range = document.createRange();
    // Lowercasing can expand a Unicode character into several code units.
    range.setStart(text, Math.min(at, text.nodeValue!.length));
    range.setEnd(text, Math.min(at + needle.length, text.nodeValue!.length));
    return range;
  }
}

type Hit = { id: string; query: string; occurrence?: number };
type Rows = { id: string }[];
const atEnd = (view: HTMLElement) => view.scrollHeight - view.clientHeight - view.scrollTop < 2;

export function useTimelineWindow(ref: RefObject<HTMLDivElement | null>, rows: Rows, key: string | undefined,
  find: boolean, hit: Hit | undefined) {
  const [layout] = useState(() => new TimelineLayout(rows));
  const saved = key ? positions.get(key) : undefined;
  const [memory] = useState<TimelineMemory>(() => saved?.memory ?? { expanded: new Set(), imageHeights: new Map() });
  const reader = useRef(saved?.position);
  const [range, setRange] = useState(() => layout.window(reader.current ? layout.offset(reader.current) : layout.height - 800, 800));
  const [jump, setJump] = useState(!!reader.current);
  const landing = useRef<number | undefined>(undefined);
  const reveal = useRef<Hit | undefined>(undefined);
  const mark = useRef<Range | undefined>(undefined);
  const padding = useRef(0);
  const resize = useRef<ResizeObserver | undefined>(undefined);

  function draw(y: number, height: number) {
    const next = layout.window(y, height);
    setRange(old => old.first === next.first && old.end === next.end &&
      old.before === next.before && old.after === next.after ? old : next);
  }

  function save(position?: ReadingPosition) {
    reader.current = position;
    remember(key, memory, position);
    const view = ref.current;
    setJump(!!position && (!view || !atEnd(view)));
  }

  // Record the actual (possibly clamped or rounded) landing synchronously. A delayed
  // scroll event from our own measurement must never turn reading into following.
  function move(view: HTMLDivElement, top: number) {
    view.scrollTop = top;
    landing.current = view.scrollTop;
    setJump(!!reader.current && !atEnd(view));
    draw(view.scrollTop - padding.current, view.clientHeight);
  }

  function read(view: HTMLDivElement | null) {
    if (!view?.clientHeight || landing.current === undefined || view.scrollTop === landing.current) return;
    const bottom = atEnd(view);
    // A shorter layout can clamp scrollTop before observers run. This is not
    // a request to abandon a search or resume following the conversation.
    if (bottom && view.scrollTop < landing.current) return;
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

  function inspectActivity() {
    // Expanding a historical tool is a reading gesture. Don't keep centering
    // the search hit below it or let a tall output move its summary offscreen.
    reveal.current = undefined;
    const view = ref.current;
    if (!view) return;
    if (!reader.current) save(layout.anchor(view.scrollTop - padding.current));
  }

  // The Highlight registry is shared between split panes. Remove only this
  // timeline's range, leaving the selection and the other pane untouched.
  function highlight(match?: Range) {
    if (!CSS.highlights) return;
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
    padding.current = parseFloat(getComputedStyle(list).paddingTop);
    const elements = Array.from(list.querySelectorAll<HTMLElement>(":scope > [data-message]"));
    layout.measure(range.first, elements.map(el => el.getBoundingClientRect().height));
    const row = hit && elements.find(el => el.dataset.message === hit.id);
    const match = row && hit ? hitRange(row, hit.query, hit.occurrence) : undefined;
    if (hit) highlight(match);
    const target = reveal.current;
    if (target) {
      if (!row) {
        const index = rows.findIndex(r => r.id === target.id);
        if (index >= 0) {
          draw(layout.offset({ ...target, index, offset: 0 }) - view.clientHeight / 2, view.clientHeight);
          return;
        }
        reveal.current = undefined;
      } else {
        // A query can include Markdown syntax omitted by the renderer.
        const rect = (match ?? row.querySelector(".message-body") ?? row).getBoundingClientRect();
        const center = rect.top + (match ? rect.height / 2 : Math.min(rect.height / 2, 40));
        move(view, view.scrollTop + center - view.getBoundingClientRect().top - view.clientHeight / 2);
        save(layout.anchor(view.scrollTop - padding.current));
        return;
      }
    }
    if (reader.current) move(view, padding.current + layout.offset(reader.current));
    else if (!find) move(view, view.scrollHeight);
    else draw(view.scrollTop - padding.current, view.clientHeight);
  }

  function observe() {
    resize.current?.disconnect();
    align();
    const view = ref.current;
    if (!view) return;
    const observer = new ResizeObserver(align);
    observer.observe(view);
    view.querySelectorAll(".conversation > [data-message]").forEach(row => observer.observe(row));
    resize.current = observer;
  }
  useLayoutEffect(() => {
    reveal.current = hit;
  }, [hit]);
  useLayoutEffect(() => {
    // Keep observers attached on stream deltas. A pinned chat needs its new
    // landing in this commit, even when resize delivery is throttled.
    if (layout.sync(rows)) observe();
    else if (!reader.current) align();
  }, [rows]);
  useLayoutEffect(() => {
    observe();
    return () => {
      resize.current?.disconnect();
      highlight();
    };
  }, [range, hit, find]);

  return { ...range, jump, memory, scrollToEnd, inspectActivity, onScroll: () => read(ref.current) };
}
