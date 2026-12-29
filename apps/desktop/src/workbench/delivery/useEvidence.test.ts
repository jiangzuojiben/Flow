// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FlowCommand, GithubSnapshot } from "@flow/shared";
import { useFlowStore, type FlowUiState } from "../../store/useFlowStore";
import { useTestFeed } from "./testFeed";
import { useWatchlist } from "./useEvidence";

const repo = "flow-demo/queue";
const snapshot = (base = "main") => ({
  repo, base, fetchedAt: Date.now(), pr: { state: "OPEN", ci: { phase: "pending" } },
}) as GithubSnapshot;
const setup = (fn: (cmd: FlowCommand) => Promise<unknown>) => {
  const dispatch = vi.fn(fn);
  useFlowStore.setState({ dispatchCommand: dispatch as FlowUiState["dispatchCommand"] });
  return { dispatch, ...renderHook((paused: boolean) => useWatchlist(paused), { initialProps: false }) };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useTestFeed.setState({ items: [] });
  useFlowStore.setState(useFlowStore.getInitialState(), true);
});
const pass = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("reads only connected sources and pauses updates for hidden windows, confirmations, disconnect and unmount", async () => {
  let hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  const { dispatch, result, rerender, unmount } = setup(async () => snapshot());
  await pass(90000);
  expect(dispatch).toHaveBeenCalledTimes(0);
  await act(async () => result.current.read("one", repo, "main", "v1"));
  expect(dispatch).toHaveBeenCalledOnce();
  hidden = true;
  await pass(30000);
  expect(dispatch).toHaveBeenCalledOnce();
  hidden = false;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(dispatch).toHaveBeenCalledTimes(2);
  rerender(true);
  await pass(60000);
  expect(dispatch).toHaveBeenCalledTimes(2);
  await act(async () => rerender(false));
  expect(dispatch).toHaveBeenCalledTimes(3);
  act(() => result.current.remove("one"));
  await pass(60000);
  expect(dispatch).toHaveBeenCalledTimes(3);
  await act(async () => result.current.read("one", repo, "main", "v1"));
  unmount();
  await pass(60000);
  expect(dispatch).toHaveBeenCalledTimes(4);
});

it("never replaces a new branch target with a late result or revives a disconnected watch", async () => {
  let send!: (data: GithubSnapshot) => void;
  const { result } = setup(async cmd => {
    if (cmd.type === "delivery.github" && cmd.base === "old") return new Promise<GithubSnapshot>(done => { send = done; });
    return snapshot();
  });
  act(() => { void result.current.read("one", repo, "old", "v1"); });
  await act(async () => result.current.read("one", repo, "main", "v1"));
  await act(async () => send(snapshot("old")));
  expect(result.current.links.one.data?.base).toBe("main");
  act(() => { void result.current.read("one", repo, "old", "v1"); });
  act(() => result.current.remove("one"));
  await act(async () => send(snapshot("old")));
  expect(result.current.links.one).toBeUndefined();
});

it("keeps the previous read on a failure, suspends automatic requests and supports explicit retries", async () => {
  let failed = false;
  const { dispatch, result } = setup(async () => {
    if (failed) throw new Error("限流");
    return snapshot();
  });
  await act(async () => result.current.read("one", repo, "main", "v1"));
  failed = true;
  await pass(33000);
  expect(result.current.links.one).toMatchObject({ data: { base: "main" }, error: "限流" });
  await pass(360000);
  expect(dispatch).toHaveBeenCalledTimes(2);
  failed = false;
  await act(async () => result.current.read("one", repo, "main", "v1"));
  expect(result.current.links.one.error).toBeUndefined();
});

it("limits simultaneous batch reads, skips another repository and continues after a single failure", async () => {
  let count = 0, peak = 0;
  const { dispatch, result } = setup(async cmd => {
    if (cmd.type === "delivery.context") return {
      revision: "v1", repo: cmd.worktreeId === "foreign" ? "other/project" : repo, tree: { branch: "dev" },
    };
    if (cmd.type !== "delivery.github") throw new Error("Unexpected request");
    peak = Math.max(++count, peak);
    await Promise.resolve();
    count--;
    if (cmd.worktreeId === "bad") throw new Error("无法读取");
    return snapshot();
  });
  await act(async () => result.current.track(["one", "two", "bad", "foreign", "three"], repo, "main"));
  expect(peak).toBe(2);
  expect(result.current.links.bad.error).toBe("无法读取");
  expect(result.current.links.foreign.error).toMatch(/仓库/);
  expect(result.current.links.three.data?.base).toBe("main");
  expect(dispatch.mock.calls.map(([cmd]) => cmd.type).filter(t => t === "delivery.github")).toHaveLength(4);
});
