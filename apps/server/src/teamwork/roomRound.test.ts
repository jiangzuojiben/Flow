import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createFlowServer } from "../server.js";

it("stops after one whole room round and resumes without losing the previous discussion", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-one-round-"));
  const server = await createFlowServer({ port: 0, dataDir: join(root, "runtime") });
  try {
    const run = server.executeCommand;
    const repoPath = join(root, "project");
    mkdirSync(repoPath);
    const { mainWorktree, project } = await run({ type: "project.import", repoPath });
    const { room } = await run({
      type: "team.room.create", name: "评审", topic: "核对", worktreeId: mainWorktree.id, projectId: project.id,
      moderatorBotId: "bot-coordinator", memberBotIds: ["bot-reviewer", "bot-qa"], deliverableKind: "report", maxRounds: 2,
    });
    const send = { type: "team.room.send", roomId: room.id, message: "请列出风险", singleRound: true } as const;
    const first = await run(send);
    expect(first.room).toMatchObject({ currentRound: 1, status: "idle" });
    expect(first.room.deliverableSummary).toBeUndefined();
    expect(first.messages.filter(m => m.senderType === "bot").map(m => m.senderBotId)).toEqual(["bot-reviewer", "bot-qa"]);
    expect(server.store.getSnapshot().recentEvents[0]).toMatchObject({ entityId: room.id, type: "team.room.round.completed" });
    const note = await run({ ...send, triggerRounds: false, message: "只做备注" });
    expect(note.room.currentRound).toBe(1);
    expect(note.messages.length).toBe(first.messages.length + 1);
    const last = await run({ ...send, message: "按照修订后的范围再评审" });
    expect(last.room).toMatchObject({ currentRound: 2, status: "converged" });
    expect(last.room.deliverableSummary).toBeTruthy();
    expect(last.messages.slice(0, first.messages.length)).toEqual(first.messages);
    expect(last.messages.at(-1)?.senderBotId).toBe("bot-coordinator");
    const again = await run(send);
    expect(again.room).toMatchObject({ currentRound: 1, status: "idle" });
    expect(again.room.deliverableSummary).toBeUndefined();
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 25_000);
