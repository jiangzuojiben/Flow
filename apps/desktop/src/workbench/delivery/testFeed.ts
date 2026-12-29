import { useEffect } from "react";
import { create } from "zustand";
import { testActive, testPhaseNames, type TestBadge } from "@flow/shared";
import { flow, notice, useOverlay } from "../actions";

// This feed never contains commands or logs. Only the detail view fetches
// a tested checkout's output. Idle windows do not keep a polling interval.
export const useTestFeed = create<{ items: TestBadge[] }>(() => ({ items: [] }));
let generation = 0;
export async function refreshTests() {
  const request = ++generation;
  try {
    const items = await flow().dispatchCommand({ type: "delivery.activity" });
    if (request !== generation) return;
    const previous = useTestFeed.getState().items;
    const done = items.filter(t => !testActive(t.phase) && previous.some(p => p.id === t.id && testActive(p.phase)));
    useTestFeed.setState({ items });
    if (done.length && useOverlay.getState().overlay?.type !== "delivery")
      notice(done.length === 1 ? done[0].branch + (done[0].whitespaceOnly ? " · 空白检查" : " · 测试") + testPhaseNames[done[0].phase] :
        done.length + " 组检查已结束，" + done.filter(r => r.phase === "passed").length + " 组通过");
  } catch { /* Retry after reconnect. The detail view reports its own errors. */ }
}

export function useTestActivity(connected: boolean) {
  const items = useTestFeed(s => s.items);
  const active = items.filter(t => testActive(t.phase));
  const running = !!active.length;
  useEffect(() => {
    if (!connected) return;
    void refreshTests();
    const onFocus = () => void refreshTests();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connected]);
  useEffect(() => {
    if (!running || !connected) return;
    const timer = window.setInterval(() => void refreshTests(), 1400);
    return () => clearInterval(timer);
  }, [running, connected]);
  return active;
}
