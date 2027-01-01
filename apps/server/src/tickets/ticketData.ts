import {
  DEFAULT_FORMAL_TICKET_KIND,
  isAgentId,
  isTicketKind,
  sanitizeBranchSlug,
  TICKET_COMMENT_KINDS,
  validateBranchSlug,
  type TeamTicketRecord,
  type TicketAgentSpec,
  type TicketChecklistItem,
  type TicketCommentKind,
  type TicketCommentRecord,
  type TicketGitDeliveryRecord,
  type TicketKind,
  type TicketPriority,
  type TicketSplitDraftItem,
  type TicketSplitProposal,
  type TicketUiVerifySlot,
} from "@flow/shared";
import { metadata } from "./attachments.js";
import type { TicketData } from "./ticketRepository.js";

const useCaseLimit = 200;
const descriptionLimit = 8000;
const commentBodyLimit = 4000;
const maxComments = 200;
const maxTags = 20;
const tagLimit = 32;
const personLimit = 80;

export function required(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`请填写${label}`);
  return value.trim();
}

export function strings(values: unknown): string[] {
  if (!Array.isArray(values)) throw new Error("请检查单子列表格式");
  return [...new Set(values.map(value => required(value, "列表内容")))];
}

function checklist(items: TicketChecklistItem[]): TicketChecklistItem[] {
  if (!Array.isArray(items) || new Set(items.map(i => i.id)).size !== items.length) {
    throw new Error("请检查验收项编号");
  }
  return items.map(({ id, text, checked }) => {
    if (typeof checked !== "boolean") throw new Error("请检查验收状态");
    return { id: required(id, "验收项编号"), text: required(text, "验收项"), checked };
  });
}

export function priority(value: TicketPriority) {
  if (!["P0", "P1", "P2", "P3"].includes(value)) throw new Error("无效的优先级");
  return value;
}

export function ticketKind(value: unknown, fallback: TicketKind = DEFAULT_FORMAL_TICKET_KIND): TicketKind {
  if (value === undefined) return fallback;
  if (!isTicketKind(value)) throw new Error("无效的单子类别");
  return value;
}

export function optionalPerson(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`无效的${label}`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > personLimit || /[\x00-\x1f]/.test(trimmed)) {
    throw new Error(`${label}长度不能超过 ${personLimit} 字且不能包含控制字符`);
  }
  return trimmed;
}

export function requiredPerson(value: unknown, label: string): string {
  const cleaned = optionalPerson(value, label);
  if (!cleaned) throw new Error(`请填写${label}`);
  return cleaned;
}

export function ticketTags(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("标签格式无效");
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const tag = required(item, "标签");
    if (Array.from(tag).length > tagLimit || /[\x00-\x1f]/.test(tag)) {
      throw new Error(`标签长度不能超过 ${tagLimit} 字且不能包含控制字符`);
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      result.push(tag);
    }
  }
  if (result.length > maxTags) throw new Error(`标签数量不能超过 ${maxTags} 个`);
  return result.length ? result : undefined;
}

export function ticketDescription(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("正文描述格式无效");
  if (value.includes("\0")) throw new Error("正文描述包含非法字符");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > descriptionLimit || value.length > descriptionLimit * 4) {
    throw new Error(`正文描述请控制在 ${descriptionLimit} 字以内`);
  }
  return trimmed;
}

export function ticketCommentKind(value: unknown): TicketCommentKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(TICKET_COMMENT_KINDS as readonly string[]).includes(value)) {
    throw new Error("无效的评论类型");
  }
  return value as TicketCommentKind;
}

export function ticketCommentBody(value: unknown): string {
  if (typeof value !== "string") throw new Error("请填写评论内容");
  if (value.includes("\0")) throw new Error("评论内容包含非法字符");
  const trimmed = value.trim();
  if (!trimmed) throw new Error("请填写评论内容");
  if (Array.from(trimmed).length > commentBodyLimit || value.length > commentBodyLimit * 4) {
    throw new Error(`评论内容请控制在 ${commentBodyLimit} 字以内`);
  }
  return trimmed;
}

export function ticketComments(value: unknown): TicketCommentRecord[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("评论列表格式无效");
  if (value.length > maxComments) throw new Error(`单子评论数量不能超过 ${maxComments} 条`);
  const ids = new Set<string>();
  const result = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("评论格式无效");
    const rec = item as Partial<TicketCommentRecord>;
    if (typeof rec.id !== "string" || !/^[\w-]{1,128}$/.test(rec.id) || ids.has(rec.id)) {
      throw new Error("评论编号重复或无效");
    }
    ids.add(rec.id);
    const author = requiredPerson(rec.author, "评论人");
    const body = ticketCommentBody(rec.body);
    const kind = ticketCommentKind(rec.kind);
    if (typeof rec.createdAt !== "string" || !rec.createdAt.trim() || !Number.isFinite(Date.parse(rec.createdAt))) {
      throw new Error("无效的评论时间");
    }
    return {
      id: rec.id,
      author,
      body,
      ...(kind ? { kind } : {}),
      createdAt: rec.createdAt,
    };
  });
  return result.length ? result : undefined;
}

function uiSlot(slot?: TicketUiVerifySlot): TicketUiVerifySlot | undefined {
  if (!slot) return;
  if (!["none", "split_preview", "diff_panel"].includes(slot.mode)) throw new Error("无效的面板对比方式");
  const targetUrl = slot.targetUrl?.trim() || undefined;
  if (targetUrl) {
    const url = URL.parse(targetUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("请填写不含账号密码的 HTTP 或 HTTPS 预览地址");
    }
  }
  return { mode: slot.mode, targetUrl, baselineNote: slot.baselineNote?.trim() || undefined };
}

export function cleanAgentSpec(spec?: TicketAgentSpec | null): TicketAgentSpec | undefined {
  if (!spec || typeof spec !== "object") return undefined;
  const rawProvider = typeof spec.providerId === "string" ? spec.providerId.trim().toLowerCase() : "";
  if (!isAgentId(rawProvider)) return undefined;
  const rawModel = typeof spec.model === "string" ? spec.model.trim() : "";
  const model = rawModel && rawModel.length <= 256 && !/^-|[\x00-\x1f]/.test(rawModel) ? rawModel : undefined;
  const rawEffort = typeof spec.effort === "string" ? spec.effort.trim() : "";
  const effort = rawEffort && /^[\w-]{1,48}$/.test(rawEffort) ? rawEffort : undefined;
  const rawBotId = typeof spec.botId === "string" ? spec.botId.trim() : "";
  const botId = rawBotId && /^[\w.-]{1,128}$/.test(rawBotId) ? rawBotId : undefined;
  const fast = rawProvider === "codex" && spec.fast === true;
  return {
    providerId: rawProvider,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(fast ? { fast: true } : {}),
    ...(botId ? { botId } : {}),
  };
}

function ticketFields(item: TicketSplitDraftItem | TeamTicketRecord) {
  const useCase = required(item.useCase, "用例");
  if (Array.from(useCase).length > useCaseLimit) throw new Error("用例描述请控制在 200 字以内");
  const agentSpec = cleanAgentSpec(item.agentSpec);
  const kind = ticketKind(item.kind, DEFAULT_FORMAL_TICKET_KIND);
  const branchSlug = validateBranchSlug(item.branchSlug, "分支别名");
  const reporter = optionalPerson(item.reporter, "提单人");
  const reviewer = optionalPerson(item.reviewer, "验收人");
  const tags = ticketTags(item.tags);
  const description = ticketDescription(item.description);
  return {
    title: required(item.title, "子单标题"),
    kind,
    ...(branchSlug ? { branchSlug } : {}),
    assignee: item.assignee?.trim() || undefined,
    ...(reporter ? { reporter } : {}),
    ...(reviewer ? { reviewer } : {}),
    ...(agentSpec ? { agentSpec } : {}),
    useCase,
    ...(description ? { description } : {}),
    ...(tags ? { tags } : {}),
    priority: priority(item.priority),
    dependsOn: strings(item.dependsOn),
    verifyCommand: item.verifyCommand?.trim() || undefined,
    uiVerify: uiSlot(item.uiVerify),
    targetPaths: item.targetPaths && strings(item.targetPaths),
  };
}

export function validateDependencies(items: { id: string; dependsOn: string[] }[]) {
  const byId = new Map(items.map(item => [item.id, item]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error(`${id} 存在循环依赖`);
    const item = byId.get(id);
    if (!item) throw new Error(`找不到同母单的前置单 ${id}`);
    visiting.add(id);
    item.dependsOn.forEach(visit);
    visiting.delete(id);
    done.add(id);
  }
  items.forEach(item => visit(item.id));
}

export function normalizeProposal(input: TicketSplitProposal): TicketSplitProposal {
  if (!Array.isArray(input.tickets) || !input.tickets.length) throw new Error("请至少添加一张子单");
  const keys = new Set<string>();
  const tickets = input.tickets.map(item => {
    const tempKey = required(item.tempKey, "子单编号");
    if (keys.has(tempKey) || !/^T[1-9]\d*$/.test(tempKey)) throw new Error(`子单编号重复或无效 · ${tempKey}`);
    keys.add(tempKey);
    return { tempKey, ...ticketFields(item), acceptance: strings(item.acceptance) };
  });
  validateDependencies(tickets.map(t => ({ ...t, id: t.tempKey })));
  const branchSlug = validateBranchSlug(input.branchSlug, "母单分支别名");
  return {
    epicTitle: required(input.epicTitle, "母单标题"),
    epicSummary: required(input.epicSummary, "母单目标"),
    ...(branchSlug ? { branchSlug } : {}),
    tickets,
  };
}

function cleanGitDelivery(delivery?: TicketGitDeliveryRecord): TicketGitDeliveryRecord | undefined {
  if (delivery === undefined) return undefined;
  if (!delivery || typeof delivery !== "object") throw new Error("无效的 Git 上传回执");
  const remote = required(delivery.remote, "远端名称");
  const branch = required(delivery.branch, "推送分支");
  const commitSha = required(delivery.commitSha, "提交哈希");
  if (!/^[0-9a-f]{7,64}$/i.test(commitSha)) throw new Error("无效的提交哈希");
  const pushedAt = required(delivery.pushedAt, "推送时间");
  const pushedBy = required(delivery.pushedBy, "推送人");
  const compareUrl = delivery.compareUrl?.trim() || undefined;
  if (compareUrl) {
    const url = URL.parse(compareUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("请填写不含账号密码的 HTTP 或 HTTPS 对比地址");
    }
  }
  return {
    remote,
    branch,
    commitSha,
    pushedAt,
    pushedBy,
    ...(compareUrl ? { compareUrl } : {}),
  };
}

function optionalLinkedText(
  value: unknown,
  label: string,
  maxLength: number,
  allowNewlines = false,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`无效的${label}`);
  if (value.includes("\0") || (!allowNewlines && /[\x00-\x1f]/.test(value))) {
    throw new Error(`${label}包含非法字符`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > maxLength || value.length > maxLength * 4) {
    throw new Error(`${label}请控制在 ${maxLength} 字以内`);
  }
  return trimmed;
}

export function validateTicket(ticket: TeamTicketRecord) {
  if (!["open", "in_progress", "in_review", "done"].includes(ticket.status)) throw new Error("无效的单子状态");
  const ref = ticket.linkedTempRef;
  const originKey = ref?.originKey === undefined ? undefined : required(ref.originKey, "Demo 单指纹");
  if (originKey && originKey.length > 64) throw new Error("Demo 单指纹过长");
  if (ref && !/^(?:DEMO|TMP)-\d+$/.test(ref.tempId)) throw new Error("无效的来源 Demo 单");
  const demoBranch = ref ? optionalLinkedText(ref.branch, "关联 Demo 分支", 256, false) : undefined;
  const demoPushedRemote = ref ? optionalLinkedText(ref.pushedRemote, "关联 Demo 远端", 128, false) : undefined;
  const demoPushedBranch = ref ? optionalLinkedText(ref.pushedBranch, "关联 Demo 远端分支", 256, false) : undefined;
  const demoPushedCommit = ref ? optionalLinkedText(ref.pushedCommit, "关联 Demo 提交哈希", 64, false) : undefined;
  if (demoPushedCommit && !/^[0-9a-f]{7,64}$/i.test(demoPushedCommit)) {
    throw new Error("无效的关联 Demo 提交哈希");
  }
  const demoPushedAt = ref ? optionalLinkedText(ref.pushedAt, "关联 Demo 推送时间", 64, false) : undefined;
  if (demoPushedAt && !Number.isFinite(Date.parse(demoPushedAt))) {
    throw new Error("无效的关联 Demo 推送时间");
  }
  const demoTitle = ref ? optionalLinkedText(ref.title, "关联 Demo 标题", 200, false) : undefined;
  const demoSummary = ref ? optionalLinkedText(ref.summary, "关联 Demo 说明", descriptionLimit, true) : undefined;
  const gitDelivery = cleanGitDelivery(ticket.gitDelivery);
  const { id, epicId, projectId, status, worktreeId, branch, sessionId, createdAt, updatedAt } = ticket;
  const comments = ticketComments(ticket.comments);
  return {
    id, epicId, projectId, status, worktreeId, branch, sessionId, createdAt, updatedAt,
    ...ticketFields(ticket), acceptance: checklist(ticket.acceptance),
    ...(comments ? { comments } : {}),
    attachments: ticket.attachments && metadata(ticket.attachments),
    linkedTempRef: ref && {
      tempId: ref.tempId,
      reporter: required(ref.reporter, "发起人"),
      ...(originKey ? { originKey } : {}),
      ...(demoBranch ? { branch: demoBranch } : {}),
      ...(demoPushedRemote ? { pushedRemote: demoPushedRemote } : {}),
      ...(demoPushedBranch ? { pushedBranch: demoPushedBranch } : {}),
      ...(demoPushedCommit ? { pushedCommit: demoPushedCommit } : {}),
      ...(demoPushedAt ? { pushedAt: demoPushedAt } : {}),
      ...(demoTitle ? { title: demoTitle } : {}),
      ...(demoSummary ? { summary: demoSummary } : {}),
    },
    ...(gitDelivery ? { gitDelivery } : {}),
  };
}

export function validateTicketData(data: TicketData, projectId: string) {
  // Project IDs belong to a local Flow database and differ across clones.
  const groups = new Map<string, TeamTicketRecord[]>();
  const epics = data.epics.map(epic => {
    if (!/^E-\d+$/.test(epic.id) || !Number.isSafeInteger(Number(epic.id.slice(2)))) throw new Error("无效的母单编号");
    required(epic.title, "母单标题");
    required(epic.summary, "母单目标");
    if (epic.nextTicketNumber !== undefined && (!Number.isSafeInteger(epic.nextTicketNumber) || epic.nextTicketNumber < 1)) {
      throw new Error("无效的子单序号");
    }
    if (groups.has(epic.id)) throw new Error("母单编号重复");
    groups.set(epic.id, []);
    const branchSlug = validateBranchSlug(epic.branchSlug, "母单分支别名");
    const { id, title, summary, sourceSessionId, createdBy, createdAt, updatedAt, nextTicketNumber } = epic;
    return {
      id,
      projectId,
      title,
      summary,
      ...(branchSlug ? { branchSlug } : {}),
      sourceSessionId,
      createdBy,
      createdAt,
      updatedAt,
      nextTicketNumber,
    };
  });
  const ids = new Set<string>();
  const tickets = data.tickets.map(t => {
    const group = groups.get(t.epicId);
    if (!group || !t.id.startsWith(t.epicId + "-T")) throw new Error(`${t.id} 的母单无效`);
    if (!/^E-\d+-T\d+$/.test(t.id) || ids.has(t.id) || !Number.isSafeInteger(Number(t.id.split("-T")[1]))) {
      throw new Error("子单编号重复或无效");
    }
    ids.add(t.id);
    if (t.branch !== undefined) required(t.branch, "工作分支");
    const ticket = validateTicket({ ...t, projectId });
    group.push(ticket);
    return ticket;
  });
  groups.forEach(validateDependencies);
  return { epics, tickets, revision: data.revision };
}

export function parseProposal(output: string) {
  // Accept a fenced JSON object or an object surrounded by a short explanation.
  const body = output.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? output;
  const proposal = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1)) as TicketSplitProposal;
  proposal.branchSlug = sanitizeBranchSlug(proposal.branchSlug);
  proposal.tickets.forEach((item, index) => {
    item.tempKey ||= `T${index + 1}`;
    if (typeof item.kind === "string") {
      const cleaned = item.kind.trim().toLowerCase();
      item.kind = (cleaned || undefined) as TicketKind | undefined;
    }
    item.branchSlug = sanitizeBranchSlug(item.branchSlug);
    item.priority ||= "P1";
    item.dependsOn ??= [];
    item.useCase = Array.from(required(item.useCase, "用例")).slice(0, useCaseLimit).join("");
    if (!Array.isArray(item.acceptance) || item.acceptance.length < 2) throw new Error("验收项不足");
    item.acceptance = item.acceptance.slice(0, 4);
  });
  return normalizeProposal(proposal);
}

export function exampleProposal(request: string): TicketSplitProposal {
  const topic = request.trim().split(/\r?\n/)[0].slice(0, 40) || "当前需求";
  return {
    epicTitle: topic,
    epicSummary: `完成「${topic}」的核心流程与界面反馈。`,
    tickets: [
      {
        tempKey: "T1", title: "实现核心流程", kind: "feature", priority: "P0", dependsOn: [],
        useCase: `用户发起「${topic}」时，校验输入并返回处理结果。`,
        acceptance: ["有效输入得到预期结果", "无效输入返回明确原因"],
      },
      {
        tempKey: "T2", title: "展示结果与异常反馈", kind: "polish", priority: "P1", dependsOn: ["T1"],
        useCase: "操作完成后展示最新结果，失败时保留输入并提示重试。",
        acceptance: ["成功后界面立即更新", "失败后可重试且输入保留"],
        uiVerify: { mode: "split_preview", baselineNote: "对比操作前后结果区和错误提示的位置" },
      },
    ],
  };
}
