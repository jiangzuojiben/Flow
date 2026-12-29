/// <reference lib="dom.asynciterable" />
// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionToolEvent } from "@flow/shared";
import { createFlowServer, type FlowServerHandle } from "../../../server/src/server";
import { useFlowStore } from "../store/useFlowStore";
import { useTicketReview } from "../components/teamwork/TicketReview";
import { activityState, extractToolImages, ToolActivity } from "./ToolActivity";

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a+QAAAAASUVORK5CYII=";
const webpBase64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

describe("ToolActivity visual filmstrip", () => {
  let root: string;
  let server: FlowServerHandle;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "flow-tool-visual-"));
    server = await createFlowServer({ dataDir: join(root, "data"), port: 0 });
  });

  afterEach(async () => {
    cleanup();
    useFlowStore.setState(useFlowStore.getInitialState(), true);
    useTicketReview.setState({}, true);
    await server?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  it("extracts deduplicated workspace image paths and ignores deleted or external files", () => {
    const tools: SessionToolEvent[] = [
      {
        id: "t1", name: "Read", summary: "读取截图", status: "done",
        files: [
          { path: "shots/01-before.png", action: "read" },
          { path: "shots/deleted.png", action: "delete" },
          { path: "../outside.png", action: "read" },
          { path: "src/app.ts", action: "read" },
        ],
      },
      {
        id: "t2", name: "Bash", summary: "render shots/02-after.webp", status: "done",
        outputPreview: "saved shots/02-after.webp and updated shots/01-before.png",
        files: [{ path: "shots/02-after.webp", action: "add" }],
      },
    ];
    const detected = extractToolImages(tools, "C:/repo");
    expect(detected).toEqual([
      {
        path: "shots/01-before.png",
        name: "01-before.png",
        label: "01-before",
        viewed: true,
        produced: true,
        explicit: true,
        status: "done",
      },
      {
        path: "shots/02-after.webp",
        name: "02-after.webp",
        label: "02-after",
        viewed: false,
        produced: true,
        explicit: true,
        status: "done",
      },
    ]);
  });

  it("renders viewed/produced image strip, previews in lightbox, and captures into ticket visual review", async () => {
    const repoPath = mkdtempSync(join(root, "repo-"));
    mkdirSync(join(repoPath, "shots"), { recursive: true });
    writeFileSync(join(repoPath, "shots", "01-before.png"), Buffer.from(pngBase64, "base64"));
    writeFileSync(join(repoPath, "shots", "02-after.webp"), Buffer.from(webpBase64, "base64"));

    const { mainWorktree: wt, project } = await server.executeCommand({
      type: "project.import", repoPath,
    });
    const { ticket } = await server.executeCommand({
      type: "ticket.create",
      projectId: project.id,
      title: "视觉证据联调",
      priority: "P1",
      useCase: "聊天工具流直达视觉验收",
      acceptance: ["显示胶片条并可加入视觉验收"],
    });
    useTicketReview.setState({ target: { wtId: wt.id, ticketId: ticket.id } });

    const dispatchCommand = vi.fn(server.executeCommand);
    useFlowStore.setState({
      snapshot: server.store.getSnapshot(),
      connected: true,
      selectedWorktreeId: wt.id,
      activeNav: "workspace",
      dispatchCommand,
    });
    server.store.subscribe((_, snapshot) => useFlowStore.setState({ snapshot }));

    const tools: SessionToolEvent[] = [
      {
        id: "tool-read", name: "Read", summary: "查看基线图", status: "done",
        files: [{ path: "shots/01-before.png", action: "read" }],
      },
      {
        id: "tool-write", name: "Bash", summary: "导出新渲染图", status: "done",
        outputPreview: "rendered shots/02-after.webp",
      },
    ];

    render(createElement(ToolActivity, {
      tools,
      wt: { id: wt.id, path: wt.path, projectId: wt.projectId },
      details: activityState(new Set(), "msg-1"),
    }));

    expect(screen.getByText("已查看/产出 2 张图像")).toBeTruthy();
    expect(screen.getByText(ticket.id)).toBeTruthy();

    // Wait for both thumbnails to load via uiReview.artifact.read
    await waitFor(() => {
      const thumbs = within(screen.getByRole("list", { name: "本轮工作区图像缩略图" })).getAllByRole("img");
      expect(thumbs).toHaveLength(2);
    });

    // Click first thumbnail to open lightbox and switch to second image
    fireEvent.click(screen.getByRole("listitem", { name: "预览图像 01-before.png" }));
    const lightbox = within(screen.getByRole("dialog", { name: /图像预览/ }));
    expect(lightbox.getByText("1 / 2")).toBeTruthy();
    fireEvent.click(lightbox.getByRole("button", { name: "下一帧" }));
    expect(lightbox.getByText("2 / 2")).toBeTruthy();
    fireEvent.click(lightbox.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // One-click add all detected images to visual acceptance
    fireEvent.click(screen.getByRole("button", { name: "加入视觉验收" }));
    await waitFor(() => expect(screen.getByText("已加入视觉验收")).toBeTruthy());

    const captured = useFlowStore.getState().snapshot.uiReviewItems;
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      projectId: project.id,
      ticketId: ticket.id,
      kind: "gallery",
      frames: [
        { label: "01-before", sourcePath: "shots/01-before.png" },
        { label: "02-after", sourcePath: "shots/02-after.webp" },
      ],
    });

    // Clicking "查看评审" navigates to teamwork UI review targeting the captured item
    fireEvent.click(screen.getByRole("button", { name: "查看评审" }));
    expect(useFlowStore.getState().activeNav).toBe("teamwork");
    expect(useTicketReview.getState().uiTarget).toEqual({
      projectId: project.id,
      ticketId: ticket.id,
      itemId: captured[0].id,
      create: false,
    });
  });

  it("ignores directory listing previews and preserves quoted image paths with spaces", () => {
    const tools: SessionToolEvent[] = [
      {
        id: "t-list", name: "list_workspace", summary: "读取了 4 个文件或目录", status: "done",
        outputPreview: "README.md, 正常 余额.png, 剩余.png, 耗尽.png",
      },
      {
        id: "t-search", name: "search", summary: "搜索截图", status: "done",
        outputPreview: "shots/match.png",
      },
      {
        id: "t-bash", name: "Bash", summary: "export screenshot", status: "done",
        outputPreview: 'saved "shots/正常 余额.png" and `shots/after view.webp`',
      },
    ];

    expect(extractToolImages(tools, "C:/repo")).toEqual([
      {
        path: "shots/正常 余额.png",
        name: "正常 余额.png",
        label: "正常 余额",
        viewed: false,
        produced: true,
        explicit: false,
        status: "done",
      },
      {
        path: "shots/after view.webp",
        name: "after view.webp",
        label: "after view",
        viewed: false,
        produced: true,
        explicit: false,
        status: "done",
      },
    ]);
  });

  it("does not raise global lastError when speculative uiReview.artifact.read probes miss", async () => {
    const repoPath = mkdtempSync(join(root, "repo-probe-"));
    const { mainWorktree: wt } = await server.executeCommand({
      type: "project.import", repoPath,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const cmd = JSON.parse(String(init?.body ?? "{}"));
      try {
        const result = await server.executeCommand(cmd);
        return new Response(JSON.stringify({ ok: true, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
    });
    try {
      const realDispatch = useFlowStore.getState().dispatchCommand;
      const dispatchSpy = vi.fn(realDispatch);
      useFlowStore.setState({
        serverUrl: `http://${server.host}:${server.port}`,
        snapshot: server.store.getSnapshot(),
        connected: true,
        selectedWorktreeId: wt.id,
        activeNav: "workspace",
        lastError: null,
        dispatchCommand: dispatchSpy,
      });

      const tools: SessionToolEvent[] = [
        {
          id: "tool-missing", name: "Bash", summary: "check screenshot", status: "done",
          outputPreview: "missing 余额.png",
        },
      ];

      render(createElement(ToolActivity, {
        tools,
        wt: { id: wt.id, path: wt.path, projectId: wt.projectId },
        details: activityState(new Set(), "msg-probe"),
      }));

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalled();
        expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
          type: "uiReview.artifact.read",
          source: { relativePath: "余额.png" },
        }));
      });
      await waitFor(() => {
        expect(screen.queryByRole("list", { name: "本轮工作区图像缩略图" })).toBeNull();
      });
      expect(useFlowStore.getState().lastError).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
