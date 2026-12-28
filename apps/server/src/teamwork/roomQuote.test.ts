import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createFlowServer } from "../server.js";

it("uses the original room speaker and ignores quoted mentions, system notes and other rooms", async () => {
  const dir = mkdtempSync(join(tmpdir(), "flow-room-quote-"));
  const server = await createFlowServer({ port: 0, dataDir: join(dir, "runtime") });
  try {
    const run = server.executeCommand;
    const repoPath = join(dir, "project");
    mkdirSync(repoPath);
    const { mainWorktree, project } = await run({ type: "project.import", repoPath });
    const create = (name: string) => run({
      type: "team.room.create", name, topic: "离线引用测试", worktreeId: mainWorktree.id, projectId: project.id,
      moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"], deliverableKind: "report",
    });
    const { room } = await create("评审");
    const { room: other } = await create("另一群聊");
    const text = "请 @qa 核对";
    server.store.insertTeamRoomMessage({
      id: "source", roomId: room.id, senderType: "bot", senderBotId: "bot-reviewer", senderName: "原名",
      content: "前文 **" + text + "** 后文", round: 1, mentionedBotIds: [], createdAt: new Date().toISOString(),
    });
    const send = (roomId: string, messageId: string, selected = text) => run({
      type: "team.room.send", roomId, triggerRounds: false, message: "@reviewer 继续",
      quote: { messageId, text: selected },
    });
    const note = server.store.listTeamRoomMessages(room.id)[0];
    await expect(send(other.id, "source")).rejects.toThrow(/引用/);
    await expect(send(room.id, note.id)).rejects.toThrow(/引用/);
    await expect(send(room.id, "source", "  ")).rejects.toThrow(/引用/);
    expect(server.store.listTeamRoomMessages(other.id)).toHaveLength(1);
    const { messages } = await send(room.id, "source");
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)).toMatchObject({
      content: "> 引用 原名\n> 请 @qa 核对\n\n@reviewer 继续", mentionedBotIds: ["bot-reviewer"],
    });
    const handoff = await run({
      type: "team.room.send", roomId: room.id, triggerRounds: false,
      message: "> 引用 main / 项目\n> 请 @qa 核对\n\n@reviewer 继续",
    });
    expect(handoff.messages.at(-1)?.mentionedBotIds).toEqual(["bot-reviewer"]);
    await expect(run({ type: "team.room.send", roomId: room.id, message: "n/a", singleRound: 1 as never }))
      .rejects.toThrow("无效的讨论模式");
    expect(server.store.listTeamRoomMessages(room.id)).toHaveLength(4);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
