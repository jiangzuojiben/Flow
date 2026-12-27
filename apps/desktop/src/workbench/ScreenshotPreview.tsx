import { useState } from "react";
import { ChevronLeft, X } from "lucide-react";
import { chooseAgent, supportsImages } from "@flow/shared";
import { appendContext, useChatTargets } from "./ChatTarget";
import { checkLimits, imageSource } from "./attachments";
import { useBuffers, useDesk, type Attachment } from "./desk";
import { getChat, providerNames, tabName } from "./tabs";
import { IconButton } from "./ui";

type Props = {
  wtId: string; attachment: Attachment; targetId: string; text: string;
  update: (patch: { targetId?: string; text?: string }) => void;
  back: () => void; close: () => void; isCurrent: () => boolean;
};

export function ScreenshotPreview({ wtId, attachment, targetId, text, update, back, close, isCurrent }: Props) {
  const { chats, snapshot } = useChatTargets(wtId);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const preferred = useDesk(s => snapshot.agentSettings?.revision ? snapshot.agentSettings.preferred : s.prefs.preferred);
  const provider = chooseAgent(snapshot.installedAgents, preferred, "chat")?.providerId ?? "codex";
  const target = chats.find(t => t.id === targetId);
  const missing = !!targetId && !target;
  const id = target ? getChat(target, snapshot)!.providerId : provider;
  const allowed = supportsImages(id, snapshot.installedAgents.find(a => a.providerId === id));
  const existing = useBuffers(s => s.prompts[targetId]);
  let error = "";
  if (missing) error = "所选聊天已关闭或不可用，请重新选择。";
  else if (failed) error = "无法显示预览，请返回标注后重试。";
  else if (allowed) {
    try { checkLimits([...(existing?.attachments ?? []), attachment]); }
    catch (e) { error = (e as Error).message + "请改选聊天或减少原稿附件。"; }
  }
  const disabled = !!error || !loaded || !allowed && !text.trim();
  const attach = () => {
    if (disabled || !isCurrent()) return;
    if (appendContext(wtId, {
      title: "网页截图", prompt: allowed ? "" : text.trim(), attachments: allowed ? [attachment] : [],
    }, target)) close();
  };

  return <section className="screenshot-panel" aria-label="截图预览">
    <header>
      <IconButton label="返回标注" onClick={back}><ChevronLeft/></IconButton>
      <strong>截图预览</strong>
      <div className="spacer"/>
      <IconButton label="取消截图" onClick={close}><X/></IconButton>
    </header>
    <div className="screenshot-stage">
      <img alt="网页截图预览" draggable={false} src={imageSource(attachment.image!)}
        onLoad={() => setLoaded(true)} onError={() => setFailed(true)}/>
    </div>
    {error ? <div role="alert">{error}</div> : allowed ?
      <p>请检查图片中的敏感信息。仅追加到草稿，不会自动发送。</p> :
      <div className="screenshot-fallback">
        <p role="status">此聊天不支持图片。可改选聊天，或仅带入下方文字，不含截图和箭头。</p>
        <textarea aria-label="文字说明" rows={2} placeholder="输入要带入草稿的文字" value={text}
          onChange={e => update({ text: e.target.value })}/>
      </div>}
    <footer>
      <label>目标聊天
        <select autoFocus value={targetId} onChange={e => update({ targetId: e.target.value })}>
          <option value="">新聊天 · {providerNames[provider]}</option>
          {missing && <option value={targetId} disabled>聊天已关闭</option>}
          {chats.map((t, i) => <option key={t.id} value={t.id}>{i + 1} · {tabName(t, snapshot)}</option>)}
        </select>
      </label>
      <button className="primary" disabled={disabled} onClick={attach}>
        {allowed || missing ? targetId ? "追加到草稿" : "带入新聊天" : "仅带入文字"}
      </button>
    </footer>
  </section>;
}
