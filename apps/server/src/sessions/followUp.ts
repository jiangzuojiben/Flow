import { randomUUID } from "node:crypto";
import { supportsImages, type AgentSessionRecord, type ChatImage, type SessionMessageRecord } from "@flow/shared";
import type { AgentAdapterRegistry } from "../adapters/cliAdapters.js";
import type { Steer } from "../adapters/types.js";
import { allowSelected, changeQueue, claimPrompt, nextPrompt, type QueueOperation } from "../db/promptQueue.js";
import { linkReviews } from "../db/reviewNotes.js";
import type { FlowSqliteStore } from "../db/sqliteStore.js";
import { imageValidationForProvider, validateImages } from "./chatImages.js";

export interface RunningTurn {
  id: string;
  controller: AbortController;
  settingsRevision: number;
  input?: "interrupt" | Steer;
  sendingId?: string;
  queueEdit?: { id: string; token: string; connectionId: string; sessionVersion: string };
  steering?: Promise<{ deliveryError?: string }>;
  done?: Promise<void>;
  partial: () => Pick<SessionMessageRecord, "content" | "thinking" | "replyParts" | "toolEvents" | "progress" | "streamRevision">;
}

export function liveTurn(adapters: AgentAdapterRegistry, sessionId: string, turn?: RunningTurn): AgentSessionRecord["turn"] {
  if (!turn) return;
  const blocked = turn.controller.signal.aborted || turn.sendingId ||
    turn.settingsRevision !== adapters.settings.settings.revision ||
    adapters.approvals.list().some(request => request.sessionId === sessionId);
  const action = typeof turn.input === "function" ? "steer" : turn.input;
  return { id: turn.id, action: blocked ? undefined : action, sendingId: turn.sendingId };
}

export function validatePrompt(adapters: AgentAdapterRegistry, session: AgentSessionRecord, prompt: string, images: ChatImage[]) {
  const agent = adapters.settings.assertAvailable(session.providerId, "chat", session.policy);
  if (images.length && !supportsImages(session.providerId, agent)) throw new Error("当前智能体不支持图片附件。");
  validateImages(images, 0, imageValidationForProvider(session.providerId, agent));
  if (typeof prompt !== "string" || !prompt.trim() && !images.length) throw new Error("消息不能为空。");
  return prompt.trim() ? prompt : "请查看附图。";
}

export function userInput(sessionId: string, content: string, images: ChatImage[], steeredTo?: string): SessionMessageRecord {
  return {
    id: randomUUID(), sessionId, role: "user", source: "chat", content, steeredTo,
    imageCount: images.length || undefined, toolEvents: [], status: "completed", createdAt: new Date().toISOString(),
  };
}

export type ImmediateOperation = Extract<QueueOperation, { action: "add" | "sendNow" }>;

// Check the exact live turn, content version and launch policy before any
// destructive action. A composer input goes through the same durable queue.
export function prepareImmediate(
  store: FlowSqliteStore, adapters: AgentAdapterRegistry, session: AgentSessionRecord,
  operation: ImmediateOperation, turn?: RunningTurn,
) {
  const target = operation.sendNow;
  const live = liveTurn(adapters, session.id, turn);
  if (!target || !["send", "steer", "interrupt"].includes(target.kind)) throw new Error("无效的发送方式。");
  if (target.kind === "send" ? turn || !["idle", "error"].includes(session.status)
    : session.status !== "running" || !turn?.done || !live || target.turnId !== live.id || target.kind !== live.action)
    throw new Error("当前回合或发送方式已变更，请重新确认。");
  if (target.kind === "interrupt" && target.confirmed !== true) throw new Error("请先确认停止当前回合。");
  if (session.botId && !store.getRoleBot(session.botId)) throw new Error("这个 Bot 已被移除，请新建聊天。");
  if (operation.action === "add" && !operation.requestId) throw new Error("缺少消息标识。");
  return store.runInTx(() => {
    const id = operation.action === "add" ? changeQueue(store, session.id, operation, !!turn).queuedId : operation.id;
    if (!id || typeof id !== "string") throw new Error("无效的待发消息。");
    const item = nextPrompt(store.db, session.id, id);
    if (!item || operation.action === "sendNow" && operation.revision !== item.revision)
      throw new Error("待发消息已变更或已发送，请重新确认。");
    const prompt = validatePrompt(adapters, session, item.prompt, item.images);
    const selection = claimPrompt(store, session.id, item, target.kind === "steer");
    if (turn) turn.sendingId = id;
    return { ...item, ...selection, prompt };
  });
}

export async function steerPrompt(
  store: FlowSqliteStore, sessionId: string, turn: RunningTurn, steer: Steer,
  item: ReturnType<typeof prepareImmediate>,
): Promise<{ deliveryError?: string }> {
  try {
    const response = await steer(item);
    if (response === "rejected") {
      turn.input = undefined;
      store.runInTx(() => {
        changeQueue(store, sessionId, { action: "pause" }, false, "failed");
        changeQueue(store, sessionId, { action: "requeue", id: item.id, revision: item.revision, confirmed: true }, false);
      });
      return { deliveryError: "智能体未接受补充指令。消息已保留，队列已暂停。" };
    }
    if (response !== "accepted") throw new Error("未收到回执");
    store.runInTx(() => {
      allowSelected(store.db, sessionId, item);
      store.insertSessionMessage(userInput(sessionId, item.prompt, item.images, turn.id), item.images, item.id);
      if (item.reviewRefs?.length) linkReviews(store.db, sessionId, item.prompt, item.reviewRefs, { replyId: turn.id });
      // Publishing the new message must not erase deltas already on screen.
      store.updateSessionMessage(turn.id, turn.partial());
      store.appendEvent("session.queue.changed", sessionId, { action: "steer" });
    });
    return {};
  } catch {
    turn.input = undefined;
    changeQueue(store, sessionId, { action: "pause" }, false, "failed");
    return { deliveryError: "无法确认补充指令的回执。消息已保留，请先核对聊天记录和执行结果，避免重复发送。" };
  }
}
