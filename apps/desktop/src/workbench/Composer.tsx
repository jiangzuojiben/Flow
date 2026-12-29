import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp, AtSign, ChevronDown, CircleHelp, File, FilePlus, Folder,
  ListPlus, LockKeyhole, Mic, Plus, Server, Slash, Sparkles, Square, SquareTerminal,
} from "lucide-react";
import { agentPermissions, canLaunch, formatReply, permissionLabels, supportsImages, type AgentSessionRecord, type SendNow, type WorktreeRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useBuffers, useDesk, blankPrompt, markReading, markSending, queueRequest, reserveQueueRequest, updatePrompt, useSending, type Attachment } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { DraftWarning } from "./DraftWarning";
import { useDraftStatus } from "./promptDrafts";
import { DraftAttachment } from "./DraftAttachment";
import { checkLimits, readAttachments } from "./attachments";
import {
  changeChat, copyText, desk, fail, flow, materialize, newChat, newTerminal,
  notice, report, show, splitFromChat,
} from "./actions";
import { providerNames, type DraftTab } from "./tabs";
import { SurfaceSwitch } from "./SurfaceSwitch";
import { Action, IconButton, Popup } from "./ui";
import { ModelPicker, PermissionPicker } from "./ModelPicker";
import { BranchPicker } from "./BranchPicker";
import { ContextUsage } from "./ContextUsage";
import { AgentPrompt } from "./AgentPrompt";
import { useNoticeTarget } from "./notifications";
import { PromptQueue } from "./PromptQueue";
import { SendNowButton } from "./SendNowButton";
import { useReviews } from "./review";
import { reviewsForSend } from "./reviewDraft";
import { ComposerInput } from "./ComposerInput";
import { QuotePreview } from "./SelectionReply";
import { useComposerField } from "./useComposerField";
import { agentDeclares, choiceGroup, completionToken, slashChoices, type ComposerChoice } from "./composerChoices";
import { useComposerCatalog } from "./useComposerCatalog";
import { matchingFiles, useFiles } from "./useFiles";

type Props = { wt: WorktreeRecord; chat: AgentSessionRecord | DraftTab; focused: boolean };
const retryHint = "未收到发送结果，草稿已保留。直接重试会核对同一条消息。";

export function Composer({ wt, chat, focused }: Props) {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const prompt = useBuffers(s => s.prompts[chat.id] ?? blankPrompt);
  const sendWithMod = useDesk(s => s.prefs.sendWithMod);
  const switching = useFlowStore(s => s.switchingSessionId === chat.id);
  const sending = useSending(s => s.ids.has(chat.id)) || switching;
  const submitting = useRef(false);
  const reading = useSending(s => s.reading[chat.id] ?? 0);
  const [index, setIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [host, setHost] = useState("本机");
  const upload = useRef<HTMLInputElement>(null);
  const suggestions = useRef<HTMLDivElement>(null);
  const draft = "kind" in chat;
  const recoveryOnly = draft && chat.recoveryOnly;
  const tab = draft ? chat : { kind: "session" as const, id: chat.id };
  const running = !draft && chat.status === "running";
  const queued = running || !draft && !!chat.queue?.items.length;
  const hasContent = !!prompt.text.trim() || !!prompt.attachments.length;
  const agent = snapshot.installedAgents.find(a => a.providerId === chat.providerId);
  const unavailable = agent && !canLaunch(agent, "chat");
  const allowImages = recoveryOnly || supportsImages(chat.providerId, agent);
  const permissions = agentPermissions(chat.providerId, "chat");
  const unsupportedPolicy = !permissions.includes(chat.policy);
  const target = useNoticeTarget(s => s.target && "sessionId" in s.target && s.target.sessionId === chat.id ? s.target : undefined);
  const approval = (target && snapshot.agentApprovals?.find(item => item.sessionId === chat.id && item.id === target.id))
    ?? snapshot.agentApprovals?.find(item => item.sessionId === chat.id);
  const unsupported = !allowImages && prompt.attachments.some(a => a.image);
  const incomplete = prompt.attachments.some(a => a.unavailable);
  const isolated = useDraftStatus(s => s.readError) || recoveryOnly;
  const disabled = isolated || !connected || unavailable || unsupportedPolicy || !hasContent || sending || reading > 0 || unsupported || incomplete || prompt.pasteMissing;
  const project = snapshot.projects.find(p => p.id === wt.projectId);
  const text = prompt.text;
  const update = (next: Partial<typeof prompt>) => updatePrompt(chat.id, next);
  const change = (config: Parameters<typeof changeChat>[2]) => changeChat(wt.id, tab, config);

  const { fieldProps, input, insert, composing, setCursor, hide, prefix } = useComposerField(text,
    (text, pastes) => update({ text, pastes }), prompt.pastes);
  const token = completionToken(prefix);
  const mention = !recoveryOnly && token.startsWith("@");
  const files = useFiles(mention ? wt.id : undefined);
  const split = /^\/split(?:\s|$)/i.test(text.trimStart());
  const catalog = useComposerCatalog(!recoveryOnly && (token.startsWith("/") || split) && connected && !unavailable, wt,
    chat.providerId, draft ? undefined : chat.id, snapshot.agentSettings?.revision);
  const choices: ComposerChoice[] = mention
    ? matchingFiles(files.paths, token.slice(1), 10).map(token => ({ kind: "file", token, source: "" }))
    : slashChoices(token, permissions, catalog.entries);
  const showHints = Boolean(token);
  const selected = choices[index] ? index : 0;

  useEffect(() => {
    if (window.flowDesktop?.getHostname) void window.flowDesktop.getHostname().then(setHost).catch(() => {});
  }, []);
  useEffect(() => {
    if (focused && !document.querySelector("dialog[open], .popup")) input.current?.focus({ preventScroll: true });
  }, [focused, chat.id]);
  useEffect(() => {
    if (!focused || !target || approval?.id !== target.id) return;
    // Focus the prompt itself, never an action that Enter could approve.
    const frame = requestAnimationFrame(() => {
      input.current?.closest(".composer-wrap")?.querySelector<HTMLElement>(".agent-approval")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, target, approval?.id]);
  useEffect(() => { setIndex(0); }, [token, wt.id, chat.id, chat.providerId]);
  useEffect(() => {
    suggestions.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, token]);

  const attach = async (list: FileList, replace?: Attachment) => {
    if (useFlowStore.getState().switchingSessionId === chat.id) return;
    markReading(chat.id, true);
    try {
      const next = await readAttachments([...list], allowImages);
      const current = useBuffers.getState().prompts[chat.id]?.attachments ?? [];
      if (replace && !current.includes(replace)) return;
      const attachments = replace ? current.map(file => file === replace ? next[0] : file) : [...current, ...next];
      checkLimits(attachments);
      update({ attachments });
      input.current?.focus();
    } finally { markReading(chat.id, false); }
  };

  const choose = (choice: ComposerChoice) => {
    if (choice.kind === "file") {
      insert((/\s/.test(choice.token) ? '@"' + choice.token + '"' : "@" + choice.token) + " ", token);
      return;
    }
    if (choice.kind !== "builtin") {
      insert(choice.token + " ", token);
      return;
    }
    insert("", token);
    switch (choice.token) {
      case "/terminal": report(newTerminal()); break;
      case "/new": newChat(chat.providerId); break;
      case "/diff": desk().showPanel("diff", false); break;
      case "/files": desk().showPanel("files", false); break;
      case "/help": show({ type: "shortcuts" }); break;
      case "/plan": change({ policy: "plan_readonly" }); break;
      case "/split": splitFromChat(wt, chat); break;
      case "/write": change({ policy: "worktree_write" }); break;
    }
  };
  const send = async (sendNow?: SendNow) => {
    if (catalog.loading && (split || token === text)) return;
    const declared = agentDeclares(text, catalog.entries);
    if (!sendNow && split && !declared) {
      update({ text: text.trim().replace(/^\/split\s*/i, "") });
      return splitFromChat(wt, chat);
    }
    if (disabled || submitting.current) return;
    const builtin = choices.find(choice => choice.kind === "builtin" && choice.token === token && token === text);
    if (builtin && !declared) return choose(builtin);
    input.current?.focus({ preventScroll: true });
    submitting.current = true;
    markSending(chat.id, true);
    let id = chat.id;
    try {
      const images = prompt.attachments.flatMap(a => a.image ? [a.image] : []);
      const reviewRefs = reviewsForSend(prompt, useReviews.getState().notes);
      const body = prompt.pastes?.length ? text : text.trim();
      const content = [formatReply(body, prompt.quotes), ...prompt.attachments.filter(a => !a.image)
        .map(a => "附件 " + a.name + "\n" + a.text)].filter(Boolean).join("\n\n");
      if (draft) {
        id = await materialize(wt.id, chat, "chat");
        markSending(id, true);
      }
      if (useBuffers.getState().prompts[id] !== prompt) {
        if (sendNow?.kind === "interrupt") throw new Error("草稿已更新，请检查后再发送。");
        notice("草稿已更新，请检查后再发送。");
        return;
      }
      const previous = queueRequest(prompt);
      if (queued || previous) {
        const requestId = previous ?? reserveQueueRequest(prompt);
        const result = await flow().dispatchCommand({
          type: "session.queue", sessionId: id, operation: {
            action: "add", requestId, prompt: content, images, reviewRefs,
            sendNow: sendNow ?? (queued ? undefined : { kind: "send" }),
          },
        });
        if (previous && flow().lastError === retryHint) flow().clearError();
        if (result.deliveryError) fail(result.deliveryError);
        if (result.duplicate) notice("这条消息已提交，请查看聊天记录或待发队列。");
      } else await flow().dispatchCommand({ type: "session.send", sessionId: id, prompt: content, images, reviewRefs });
      if (useBuffers.getState().prompts[id] === prompt) {
        useBuffers.getState().setPrompt(id, blankPrompt);
        setCursor(0);
      }
    } catch (error) {
      const failure = queueRequest(prompt) && (error instanceof TypeError || error instanceof SyntaxError)
        ? new Error(retryHint) : error;
      if (sendNow?.kind === "interrupt") throw failure;
      fail(failure);
    } finally {
      submitting.current = false;
      markSending(chat.id, false);
      if (id !== chat.id) markSending(id, false);
    }
  };
  const stop = () => {
    if (running && connected)
      report(flow().dispatchCommand({ type: "session.abort", sessionId: chat.id, turnId: chat.turn?.id }));
  };
  const keyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (composing || inputMethodActive(e.nativeEvent)) return;
    if (useFlowStore.getState().switchingSessionId === chat.id) return;
    if (e.key === "Escape" && document.querySelector(".usage-details:popover-open")) return;
    if (showHints && e.key === "Escape") { e.preventDefault(); hide(); return; }
    if (catalog.loading && !mention && !e.shiftKey && (e.key === "Enter" || e.key === "Tab")) { e.preventDefault(); return; }
    if (showHints && choices.length && !e.shiftKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && choices[selected]) {
        e.preventDefault();
        choose(choices[selected]);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && (!sendWithMod || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (e.repeat) return;
      if (!isolated && !draft && chat.queue?.paused && !hasContent && !prompt.pasteMissing && (e.ctrlKey || e.metaKey)) {
        report(flow().dispatchCommand({ type: "session.queue", sessionId: chat.id, operation: { action: "resume" } }));
        return;
      }
      void send();
    }
    if (e.key === "Escape" && !e.repeat) stop();
  };

  const attachments = prompt.attachments.length > 0 && <div className="attachment-list">{prompt.attachments.map((file, i) =>
    <DraftAttachment key={i} file={file} replace={files => report(attach(files, file))}
      remove={() => update({ attachments: prompt.attachments.filter((_, n) => n !== i) })}/>)}</div>;
  if (recoveryOnly) return <div className="composer-wrap">
    <DraftWarning id={chat.id}/>
    <div className="composer">
      {attachments}
      <ComposerInput aria-label="恢复期间的输入" {...fieldProps} readOnly={false} placeholder=""
        clearMissing={prompt.pasteMissing ? () => update({ pasteMissing: undefined }) : undefined}
        onKeyDown={() => {}}/>
      <button className="underline" disabled={!text} onClick={() => copyText(text)}>复制正文</button>
    </div>
  </div>;
  return <div className="composer-wrap">
    {approval && <AgentPrompt key={approval.id} request={approval}/>}
    {!draft && <PromptQueue session={chat} connected={connected} canSend={!unavailable && !unsupportedPolicy} allowImages={allowImages}/>}
    <DraftWarning id={chat.id}/>
    {incomplete && <div className="composer-alert" role="status">
      {prompt.attachments.some(a => a.unavailable === "missing") ? "草稿附件缺失，请补回或移除后再发送。" : "正在恢复草稿附件…"}
    </div>}
    {unsupported && <div className="composer-alert">请切换到支持图片的智能体，或移除图片。</div>}
    {unsupportedPolicy && <div className="composer-alert">
      {providerNames[chat.providerId]} 不支持“{permissionLabels[chat.policy]}”。请更换智能体或在下方选择权限。
    </div>}
    {unavailable && <div className="composer-alert">{providerNames[chat.providerId]} {agent.enabled === false ? "已停用" : "当前不可用"}。
      <button className="underline" onClick={() => show({ type: "settings", agent: chat.providerId })}>检查智能体设置</button></div>}
    <div className={"composer" + (dragging ? " dropping" : "")}
      onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={e => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files.length) report(attach(e.dataTransfer.files)); }}>
      {showHints && <div role="listbox" aria-label={mention ? "引用工作区文件" : "快捷命令"}
        className={"completion-list" + (mention ? "" : " slash-list")} ref={suggestions}>
        <div className="menu-title">{mention ? "引用工作区文件" : "快捷命令"}
          {!mention && <span role="status">{catalog.note}</span>}
        </div>
        {choices.map((choice, i) => {
          const origin = choice.kind === "builtin" ? "Flow 内置" :
            providerNames[chat.providerId] + (choice.kind === "skill" ? " 技能" : " 命令");
          const group = choiceGroup(choice);
          return <Fragment key={choice.kind + ":" + choice.token}>
            {group && (!i || choiceGroup(choices[i - 1]) !== group) && <div className="menu-title">{group}</div>}
            <button role="option" className="menu-row"
              title={mention ? choice.token : [choice.token, origin, choice.description, choice.source].filter(Boolean).join(" · ")}
              aria-selected={i === selected} onMouseDown={e => e.preventDefault()} onClick={() => choose(choice)}>
              {mention ? <File/> : choice.kind === "skill" ? <Sparkles/> : <Slash/>}
              <span className="truncate">{choice.token}</span>
              {!mention && <><small className="truncate">{choice.description || choice.source}</small><small className="choice-origin">{origin}</small></>}
            </button>
          </Fragment>;
        })}
        {!choices.length && !catalog.loading && <div className="empty-note">{mention
          ? files.loading ? "正在查找文件…" : files.error || "未找到匹配的文件" : "未找到匹配的命令或技能"}</div>}
      </div>}
      <QuotePreview id={chat.id} quotes={prompt.quotes} input={input}/>
      {attachments}
      <ComposerInput aria-label="聊天输入框" {...fieldProps} readOnly={sending} placeholder="有问题尽管问，@ 或 /"
        clearMissing={prompt.pasteMissing ? () => update({ pasteMissing: undefined }) : undefined}
        onFiles={files => report(attach(files))}
        onKeyDown={keyDown}/>
      <div className="composer-tools">
        <input hidden multiple type="file" ref={upload} aria-label="选择附件" onChange={e => {
          if (e.target.files?.length) report(attach(e.target.files));
          e.target.value = "";
        }}/>
        <Popup label="附加文件" trigger={<Plus/>} above>
          <Action icon={<FilePlus/>} onClick={() => upload.current?.click()}>{allowImages ? "添加图片或文本文件" : "添加文本或代码文件"}</Action>
          <Action icon={<AtSign/>} hint="@" onClick={() => insert("@")}>引用工作区文件</Action>
          <Action icon={<Slash/>} hint="/" onClick={() => insert("/")}>快捷命令</Action>
        </Popup>
        <PermissionPicker config={chat} change={change} busy={running || sending}/>
        <div className="spacer"/>
        <ModelPicker key={chat.id} config={chat} change={change} busy={running || sending} draft={draft}/>
        <IconButton className="dictate" label="系统听写" onClick={() => {
          input.current?.focus();
          notice(window.flowDesktop?.platform === "win32" ? "按 Win + H 开始系统听写" : "使用系统听写快捷键开始语音输入");
        }}><Mic/></IconButton>
        {!draft && queued && hasContent && <SendNowButton session={chat} disabled={!!disabled} send={send}/>}
        {running && !hasContent
          ? <IconButton className="send-button" label="停止 (Esc)" disabled={!connected}
              onClick={event => { if (event.detail <= 1) stop(); }}>
              <Square size={12} fill="currentColor"/>
            </IconButton>
          : <IconButton className="send-button" label={queued ? "加入待发队列" : "发送"}
              title={queued ? "加入待发队列 · Esc 停止当前回合" : sendWithMod ? "Ctrl+Enter 发送" : "Enter 发送 · Shift+Enter 换行"}
              disabled={disabled} onClick={() => void send()}>{queued ? <ListPlus/> : <ArrowUp/>}</IconButton>}
      </div>
    </div>
    <div className="context-bar">
      <button className="host-label" title="复制主机名" onClick={() => copyText(host)}><Server/><span>{host}</span></button>
      <button title={"复制路径 · " + wt.path} onClick={() => copyText(wt.path)}><Folder/><span>{project?.name || wt.name}</span></button>
      {project?.isGitRepo && <BranchPicker wt={wt}/>}
      <div className="spacer"/>
      {connected && !draft && <ContextUsage session={chat}/>}
      <Popup label="当前智能体" align="end" above className="context-provider"
        trigger={<><SquareTerminal/><span>{providerNames[chat.providerId]} Chat</span><ChevronDown/></>}>
        <div className="menu-title">本机 · {permissionLabels[chat.policy]}</div>
        <SurfaceSwitch chat={chat} wtId={wt.id} menu/>
        <Action icon={<LockKeyhole/>} onClick={() => show({ type: "settings", agent: chat.providerId })}>智能体设置</Action>
        <Action icon={<CircleHelp/>} shortcut="help" onClick={() => show({ type: "shortcuts" })}>快捷键</Action>
      </Popup>
    </div>
  </div>;
}
