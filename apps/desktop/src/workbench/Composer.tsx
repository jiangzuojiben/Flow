import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  ArrowUp, AtSign, ChevronDown, CircleHelp, File, FilePlus, Folder,
  ListPlus, LockKeyhole, Mic, Plus, Server, Slash, Sparkles, Square, SquareTerminal, X,
} from "lucide-react";
import {
  agentAttachmentCapabilities, agentPermissions, botAllowsPolicy, canLaunch, canSampleCodex, chooseBotAgent, DEFAULT_AGENTS, formatReply,
  isBotVisibleInProject, permissionLabels, type AgentSessionRecord, type SendNow, type WorktreeRecord,
} from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { useBuffers, useDesk, blankPrompt, markReading, markSending, queueRequest, reserveQueueRequest, updatePrompt, useSending, type Attachment } from "./desk";
import { inputMethodActive } from "./inputMethod";
import { DraftWarning } from "./DraftWarning";
import { useDraftStatus } from "./promptDrafts";
import { DraftAttachments } from "./DraftAttachment";
import {
  attachmentCapabilitySummary,
  attachmentText,
  checkLimits,
  extractLocationMentions,
  readAttachments,
  type LocationMention,
  type StageAttachmentFn,
} from "./attachments";
import { LocationChip } from "./AttachmentChips";
import {
  changeChat, copyText, desk, fail, flow, materialize, newChat, newTerminal,
  notice, report, show, splitFromChat,
} from "./actions";
import { providerNames, type DraftTab } from "./tabs";
import { SurfaceSwitch } from "./SurfaceSwitch";
import { Action, IconButton, Popup } from "./ui";
import { ModelPicker, PermissionPicker } from "./ModelPicker";
import { BranchPicker } from "./BranchPicker";
import { AccountWarning, ContextUsage } from "./ContextUsage";
import { quotaFor } from "./accountQuota";
import { PromptDock } from "./PromptDock";
import { useNoticeTarget } from "./notifications";
import { currentApproval } from "./sessionRequests";
import { PromptQueue } from "./PromptQueue";
import { SendNowButton } from "./SendNowButton";
import { useReviews } from "./review";
import { reviewsForSend } from "./reviewDraft";
import { ComposerInput } from "./ComposerInput";
import { QuotePreview } from "./SelectionReply";
import { useComposerField } from "./useComposerField";
import { usePromptPrediction } from "./usePromptPrediction";
import { agentDeclares, choiceGroup, completionToken, mentionQuery, mentionText, slashChoices, type ComposerChoice } from "./composerChoices";
import { useComposerCatalog } from "./useComposerCatalog";
import { useFileMatches } from "./useFiles";
import { fileLocation } from "./fileSearch";

type Props = {
  wt: WorktreeRecord; chat: AgentSessionRecord | DraftTab; focused: boolean;
  beginSend?: () => (() => void) | undefined;
};
const retryHint = "未收到发送结果，草稿已保留。直接重试会核对同一条消息。";

export function Composer({ wt, chat, focused, beginSend }: Props) {
  const snapshot = useFlowStore(s => s.snapshot);
  const connected = useFlowStore(s => s.connected);
  const prompt = useBuffers(s => s.prompts[chat.id] ?? blankPrompt);
  const sendWithMod = useDesk(s => s.prefs.sendWithMod);
  const showPredictions = useDesk(s => s.prefs.showPromptSuggestions);
  const messages = useFlowStore(s => s.messagesBySession[chat.id]);
  const switching = useFlowStore(s => s.switchingSessionId === chat.id);
  const sending = useSending(s => s.ids.has(chat.id)) || switching;
  const submitting = useRef(false);
  const reading = useSending(s => s.reading[chat.id] ?? 0);
  const [index, setIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [host, setHost] = useState("本机");
  const upload = useRef<HTMLInputElement>(null);
  const pickFiles = (accept = "") => {
    if (!upload.current) return;
    upload.current.accept = accept;
    upload.current.click();
  };
  const suggestions = useRef<HTMLDivElement>(null);
  const draft = "kind" in chat;
  const recoveryOnly = draft && chat.recoveryOnly;
  const tab = draft ? chat : { kind: "session" as const, id: chat.id };
  const running = !draft && chat.status === "running";
  const queued = running || !draft && !!chat.queue?.items.length;
  const hasContent = !!prompt.text.trim() || !!prompt.attachments.length;
  const bot = snapshot.roleBots.find(b => b.id === chat.botId && isBotVisibleInProject(b, wt.projectId));
  const revoked = !!chat.botId && !bot;
  const local = draft && bot && botAllowsPolicy(bot, chat.policy)
    ? chooseBotAgent(snapshot.installedAgents, snapshot.agentSettings?.preferred ?? DEFAULT_AGENTS.preferred,
      chat.providerId, chat.policy, "chat") : undefined;
  const agent = local ?? snapshot.installedAgents.find(a => a.providerId === chat.providerId);
  const autoRefreshQuotas = useDesk(s => s.prefs.autoRefreshQuotas);
  const quota = connected && autoRefreshQuotas ? quotaFor(agent, snapshot.agentQuotas) : undefined;
  const unavailable = agent ? !canLaunch(agent, "chat") : draft && !!bot;
  const providerId = local?.providerId ?? chat.providerId;
  const capabilities = useMemo(() => agentAttachmentCapabilities(providerId, agent), [providerId, agent]);
  const allowImages = recoveryOnly || capabilities.inlineImages;
  const capabilityHint = useMemo(
    () => attachmentCapabilitySummary(providerNames[providerId], capabilities),
    [providerId, capabilities],
  );
  const permissions = agentPermissions(providerId, "chat").filter(p => !bot || botAllowsPolicy(bot, p));
  const unsupportedPolicy = !permissions.includes(chat.policy);
  const target = useNoticeTarget(s => s.target && "sessionId" in s.target && s.target.sessionId === chat.id ? s.target : undefined);
  const approval = currentApproval(snapshot, chat.id, target);
  const unsupported = !allowImages && prompt.attachments.some(a => a.image);
  const previewOnly = prompt.attachments.some(a => a.media && !a.text && !a.stagedPath);
  const incomplete = prompt.attachments.some(a => a.unavailable);
  const isolated = useDraftStatus(s => s.readError) || recoveryOnly;
  const disabled = isolated || !connected || revoked || unavailable || unsupportedPolicy || !hasContent || sending || reading > 0 || unsupported || incomplete || previewOnly || prompt.pasteMissing;
  const project = snapshot.projects.find(p => p.id === wt.projectId);
  const text = prompt.text;
  const locationMentions = useMemo(() => extractLocationMentions(text), [text]);
  const update = (next: Partial<typeof prompt>) => updatePrompt(chat.id, next);
  const change = (config: Parameters<typeof changeChat>[2]) => changeChat(wt.id, tab, config);

  const { fieldProps, input, insert, composing, setCursor, hide, prefix } = useComposerField(text,
    (text, pastes) => update({ text, pastes }), prompt.pastes);
  const token = completionToken(prefix);
  const mention = !recoveryOnly && token.startsWith("@");
  const files = useFileMatches(mention ? wt.id : undefined, mentionQuery(token), "mention");
  const location = files.target;
  const tentative = mention && !token.startsWith('@"') && token.includes(" ");
  const split = /^\/split(?:\s|$)/i.test(text.trimStart());
  const catalog = useComposerCatalog(!recoveryOnly && (token.startsWith("/") || split) && connected && !unavailable && !revoked, wt,
    providerId, draft ? undefined : chat.id, snapshot.agentSettings?.revision);
  const choices: ComposerChoice[] = mention
    ? files.paths.map(path => ({ kind: "file", token: path, source: fileLocation(path, location?.line, location?.column) }))
    : slashChoices(token, permissions, catalog.entries);
  const showHints = Boolean(token) && (!tentative || !!choices.length || files.loading);
  const selected = choices[index] ? index : 0;
  const eligible = showPredictions && focused && connected && !draft && chat.status === "idle" &&
    !queued && !approval && !sending && !reading && !isolated && !revoked && !unavailable && !unsupportedPolicy &&
    !text && !prompt.attachments.length && !prompt.quotes?.length && !prompt.pasteMissing &&
    !composing && !showHints && !bot && messages?.at(-1)?.sessionId === chat.id;
  const { prediction, accept, dismissPrediction } = usePromptPrediction(messages, chat.policy, eligible,
    project?.isGitRepo ? wt : undefined);
  const acceptPrediction = () => {
    if (!prediction || (useBuffers.getState().prompts[chat.id] ?? blankPrompt) !== prompt ||
        useFlowStore.getState().messagesBySession[chat.id]?.at(-1) !== messages?.at(-1)) return;
    insert(prediction);
    accept();
  };

  useEffect(() => {
    if (window.flowDesktop?.getHostname) void window.flowDesktop.getHostname().then(setHost).catch(() => {});
  }, []);
  useEffect(() => {
    if (!focused || input.current?.closest(".chat")?.querySelector(".inline-find") || document.querySelector("dialog[open], .popup")) return;
    const dock = input.current?.closest(".composer-wrap");
    const prompt = dock?.querySelector<HTMLElement>(".agent-approval");
    if (prompt?.contains(document.activeElement)) return;
    (prompt && dock?.hasAttribute("data-compact") ? prompt : input.current)?.focus({ preventScroll: true });
  }, [focused, chat.id]);
  useEffect(() => { setIndex(0); }, [token, wt.id, chat.id, chat.providerId]);
  useEffect(() => {
    suggestions.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, token]);

  const stageFiles: StageAttachmentFn | undefined = connected
    ? async filesToStage => {
      const result = await flow().dispatchCommand({
        type: "session.attachments.stage",
        sessionId: chat.id,
        files: filesToStage,
      });
      return result.files;
    }
    : undefined;

  const removeLocationMention = (mention: LocationMention) => {
    const current = useBuffers.getState().prompts[chat.id]?.text ?? "";
    if (current.slice(mention.start, mention.end) !== mention.raw) return;
    const before = current.slice(0, mention.start);
    const after = current.slice(mention.end);
    const nextText = before.endsWith(" ") && after.startsWith(" ")
      ? before + after.slice(1)
      : !before && after.startsWith(" ")
        ? after.slice(1)
        : before + after;
    update({ text: nextText });
    input.current?.focus();
  };

  const attach = async (list: FileList, replace?: Attachment) => {
    if (useFlowStore.getState().switchingSessionId === chat.id) return;
    markReading(chat.id, true);
    try {
      const current = useBuffers.getState().prompts[chat.id]?.attachments ?? [];
      if (replace && !current.includes(replace)) return;
      const existing = replace ? current.filter(file => file !== replace) : current;
      const next = await readAttachments([...list], {
        capabilities,
        workspace: wt.path,
        existing,
        stage: stageFiles,
      });
      const latest = useBuffers.getState().prompts[chat.id]?.attachments ?? [];
      if (replace && !latest.includes(replace)) return;
      const attachments = replace ? latest.map(file => file === replace ? next[0] : file) : [...latest, ...next];
      checkLimits(attachments, capabilities);
      update({ attachments });
      const compressedCount = next.filter(a => a.delivery === "compressed").length;
      const stagedCount = next.filter(a => a.delivery === "staged_ref").length;
      if (compressedCount > 0) {
        notice(`已自动压缩 ${compressedCount} 张图片以适配 ${providerNames[chat.providerId]} 限额`);
      } else if (stagedCount > 0) {
        notice(`已暂存 ${stagedCount} 个工作区外文件并通过安全路径引用`);
      }
      input.current?.focus();
    } finally { markReading(chat.id, false); }
  };

  const choose = (choice: ComposerChoice) => {
    if (choice.kind === "file") {
      insert(mentionText(choice.token, location?.line, location?.column), token);
      if (!choice.token.endsWith("/")) hide();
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
    if (!sendNow && split && !declared) return splitFromChat(wt, chat);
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
        .map(attachmentText)].filter(Boolean).join("\n\n");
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
      const follow = !queued || sendNow ? beginSend?.() : undefined;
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
        if (!result.deliveryError && !result.duplicate) follow?.();
      } else {
        await flow().dispatchCommand({
          type: "session.send", sessionId: id, prompt: content, images, reviewRefs,
          ...(providerId === "codex" && { nativeQuestions: true }),
          ...(showPredictions && desk().prefs.sampleCodexSuggestions && providerId === "codex" &&
            !bot && canSampleCodex(content, chat.policy) && { sampleSuggestion: true }),
        });
        follow?.();
      }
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
    if (showHints && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(); return; }
    if ((mention ? files.loading : catalog.loading) && !e.shiftKey && (e.key === "Enter" || e.key === "Tab")) { e.preventDefault(); return; }
    if (showHints && choices.length && !e.shiftKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && choices[selected]) {
        e.preventDefault();
        if (!e.repeat) choose(choices[selected]);
        return;
      }
    }
    if (mention && !e.shiftKey && e.key === "Enter" && (files.error || token.endsWith("/"))) {
      e.preventDefault();
      return;
    }
    if (prediction && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
        (e.key === "Tab" || e.key === "ArrowRight" || e.key === "Escape")) {
      e.preventDefault();
      if (!e.repeat) {
        if (e.key === "Escape") { e.stopPropagation(); dismissPrediction(); }
        else acceptPrediction();
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && (!sendWithMod || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (e.repeat) return;
      if (!isolated && !draft && chat.queue?.paused && !hasContent && !prompt.pasteMissing && (e.ctrlKey || e.metaKey)) {
        if (connected && !revoked && !unavailable && !unsupportedPolicy && !chat.turn?.sendingId && !chat.queue.items.some(q => q.unconfirmed))
          report(flow().dispatchCommand({ type: "session.queue", sessionId: chat.id, operation: { action: "resume" } }));
        return;
      }
      void send();
    }
    if (e.key === "Escape" && !e.repeat) stop();
  };

  const attachments = prompt.attachments.length > 0 && <DraftAttachments files={prompt.attachments} worktreeId={wt.id}
    replace={(files, file) => report(attach(files, file))}
    remove={i => update({ attachments: prompt.attachments.filter((_, n) => n !== i) })}/>;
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
  return <PromptDock request={approval} provider={chat.providerId} session={draft ? undefined : chat}
    input={input} focused={focused} hasDraft={hasContent || !!prompt.quotes?.length}>
    {!draft && <PromptQueue key={chat.id} session={chat} connected={connected} canSend={!revoked && !unavailable && !unsupportedPolicy}
      allowImages={allowImages} beginSend={beginSend}/>}
    <DraftWarning id={chat.id}/>
    {revoked && <div className="composer-alert">当前项目已无法使用这个 Bot，请新建聊天。</div>}
    {providerId !== chat.providerId && <div className="composer-alert" role="status">
      {providerNames[chat.providerId]} 不可用或与当前权限不兼容，发送时将回退到本机 {providerNames[providerId]}，保留 Bot 的角色和权限。
    </div>}
    {previewOnly && <div className="composer-alert" role="status">工作区外的媒体仅供本次预览。请移除后发送，或选择工作区内的文件以发送路径。</div>}
    {incomplete && <div className="composer-alert" role="status">
      {prompt.attachments.some(a => a.unavailable === "missing") ? "草稿附件缺失，请补回或移除后再发送。" : "正在恢复草稿附件…"}
    </div>}
    {unsupported && <div className="composer-alert">请切换到支持图片的智能体，或移除图片。</div>}
    {unsupportedPolicy && <div className="composer-alert">
      {providerNames[chat.providerId]} 不支持“{permissionLabels[chat.policy]}”。请更换智能体或在下方选择权限。
    </div>}
    {unavailable && <div className="composer-alert">{providerNames[chat.providerId]} {agent?.enabled === false ? "已停用" : "当前不可用"}。
      <button className="underline" onClick={() => show({ type: "settings", agent: chat.providerId })}>检查智能体设置</button></div>}
    <div className={"composer" + (dragging ? " dropping" : "")}
      onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={e => { e.preventDefault(); setDragging(false); if (e.dataTransfer.files.length) report(attach(e.dataTransfer.files)); }}>
      {showHints && <div role="listbox" aria-label={mention ? "引用工作区文件" : "快捷命令"}
        className={"completion-list" + (mention ? "" : " slash-list")} ref={suggestions}>
        <div className="menu-title">{mention ? "引用工作区文件" : "快捷命令"}
          {!mention && <span role="status">{catalog.note}</span>}
          {mention && files.truncated && <span role="status">　仅显示部分匹配，请细化文件路径</span>}
        </div>
        {choices.map((choice, i) => {
          const origin = choice.kind === "builtin" ? "Flow 内置" :
            providerNames[chat.providerId] + (choice.kind === "skill" ? " 技能" : " 命令");
          const group = choiceGroup(choice);
          return <Fragment key={choice.kind + ":" + choice.token}>
            {group && (!i || choiceGroup(choices[i - 1]) !== group) && <div className="menu-title">{group}</div>}
            <button role="option" className="menu-row"
              title={mention ? choice.source : [choice.token, origin, choice.description, choice.source].filter(Boolean).join(" · ")}
              aria-selected={i === selected} onMouseDown={e => e.preventDefault()} onClick={() => choose(choice)}>
              {mention ? choice.token.endsWith("/") ? <Folder/> : <File/> : choice.kind === "skill" ? <Sparkles/> : <Slash/>}
              <span className="truncate">{mention ? choice.source : choice.token}</span>
              {mention && choice.token.endsWith("/") && <small>进入目录</small>}
              {!mention && <><small className="truncate">{choice.description || choice.source}</small><small className="choice-origin">{origin}</small></>}
            </button>
          </Fragment>;
        })}
        {!choices.length && (mention || !catalog.loading) && <div className="empty-note" role="status">{mention
          ? files.loading ? "正在查找文件…" : files.error || "未找到匹配的文件" : "未找到匹配的命令或技能"}</div>}
      </div>}
      <QuotePreview id={chat.id} quotes={prompt.quotes} input={input}/>
      {attachments}
      {locationMentions.length > 0 && (
        <div className="composer-location-strip" aria-label="已引用代码位置">
          {locationMentions.map((item, idx) => (
            <LocationChip
              key={`${item.path}:${item.rangeLabel}:${idx}`}
              mention={item}
              worktreeId={wt.id}
              onRemove={() => removeLocationMention(item)}
            />
          ))}
        </div>
      )}
      {(prompt.attachments.length > 0 || locationMentions.length > 0) && (
        <div className="composer-cap-hint" title={capabilityHint}>{capabilityHint}</div>
      )}
      <div className="composer-field">
        <ComposerInput aria-label="聊天输入框" {...fieldProps} readOnly={sending} placeholder={prediction ? "" : "有问题尽管问，@ 或 /"}
          clearMissing={prompt.pasteMissing ? () => update({ pasteMissing: undefined }) : undefined}
          onFiles={files => report(attach(files))}
          onKeyDown={keyDown}/>
        {prediction && <PredictionHint text={prediction} style={fieldProps.style} accept={acceptPrediction} dismiss={dismissPrediction}/>}
      </div>
      <div className="composer-tools">
        <input hidden multiple type="file" ref={upload} aria-label="选择附件" onChange={e => {
          if (e.target.files?.length) report(attach(e.target.files));
          e.target.value = "";
        }}/>
        <Popup label="附加文件" trigger={<Plus/>} above>
          <div className="menu-title composer-cap-menu-title" title={capabilityHint}>{capabilityHint}</div>
          <Action icon={<FilePlus/>} onClick={() => pickFiles()}>{allowImages ? "添加图片、媒体或代码文件" : "添加文件（自动转为路径引用）"}</Action>
          <Action icon={<File/>} onClick={() => pickFiles(".fbx,.obj,.glb,.gltf,.stl,.ply,.tga,.hdr,.exr,.mp4,.webm,.mov,.m4v,.ogv,.mp3,.wav,.m4a,.flac,.ogg,.html,.htm,.pdf")}>引用 3D / 贴图 / 音视频 / HTML / PDF</Action>
          <Action icon={<AtSign/>} hint="@" onClick={() => insert("@")}>引用工作区文件或行号</Action>
          <Action icon={<Slash/>} hint="/" onClick={() => insert("/")}>快捷命令</Action>
        </Popup>
        <PermissionPicker config={chat} options={permissions} change={change} busy={running || sending}/>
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
      {quota && <AccountWarning key={chat.providerId} quota={quota}/>}
      <Popup label="当前智能体" align="end" above className="context-provider"
        trigger={<><SquareTerminal/><span>{providerNames[chat.providerId]} Chat</span><ChevronDown/></>}>
        <div className="menu-title">本机 · {permissionLabels[chat.policy]}</div>
        <SurfaceSwitch chat={chat} wtId={wt.id} menu/>
        <Action icon={<LockKeyhole/>} onClick={() => show({ type: "settings", agent: chat.providerId })}>智能体设置</Action>
        <Action icon={<CircleHelp/>} shortcut="help" onClick={() => show({ type: "shortcuts" })}>快捷键</Action>
      </Popup>
    </div>
  </PromptDock>;
}

function PredictionHint({ text, style, accept, dismiss }: {
  text: string; style: CSSProperties; accept: () => void; dismiss: () => void;
}) {
  const hint = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = hint.current!;
    // Keep Tab next to the last word. Reserve a column for the controls
    // only when the inline version would overflow the two empty lines.
    const measure = () => {
      el.removeAttribute("data-clamp");
      if (el.scrollHeight > el.clientHeight + 1) el.setAttribute("data-clamp", "");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el.parentElement!);
    return () => observer.disconnect();
  }, [text, style.fontFamily, style.fontSize]);
  return <div ref={hint} className="prompt-suggestion" style={style}>
    <span className="prediction-text" role="status" dir="auto">{text}</span>
    <span className="prediction-actions">
      <button type="button" tabIndex={-1} title={text + " · Tab 或 → 填入，Esc 忽略"}
        aria-label={"接受预测消息 " + text} aria-keyshortcuts="Tab ArrowRight"
        onMouseDown={e => e.preventDefault()} onClick={accept}>Tab</button>
      <button type="button" tabIndex={-1} className="prediction-dismiss" title="忽略预测消息 · Esc"
        aria-label="忽略预测消息" aria-keyshortcuts="Escape"
        onMouseDown={e => e.preventDefault()} onClick={dismiss}><X size={13}/></button>
    </span>
  </div>;
}
