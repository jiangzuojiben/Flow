import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { type PluginConsent, meshyActions } from "@flow/shared";
import { sendWsFrame, useFlowStore } from "../../store/useFlowStore";
import { Modal } from "../ui";
import { MeshyImage } from "./MeshyImage";
import "./plugins.css";

function Confirmation({ request }: { request: PluginConsent }) {
  const [sent, setSent] = useState(false);
  const answer = (allow: boolean) => {
    if (!sent && sendWsFrame({ kind: "plugin.answer", id: request.id, allow })) setSent(true);
  };
  const title = request.risk === "credits" ? "确认使用 Meshy 积分" : request.risk === "upload" ? "确认上传文件" :
    request.risk === "download" ? "确认下载模型" : "确认调用第三方工具";
  const action = request.pluginId === "meshy" ? meshyActions[request.tool as keyof typeof meshyActions] : undefined;
  return <Modal title={title} close={() => answer(false)} width={550} backdropClose="click">
    <div className="form-body plugin-consent">
      <div><strong>{request.name} · {action ?? request.tool}</strong>
        <p>{request.agent ?? "Flow 工具台或 CLI"} · {request.endpoint}</p>
        {request.worktree && <p>工作区　{request.worktree}</p>}</div>
      <p className="plugin-cost"><ShieldCheck size={16}/><span>{request.cost}</span></p>
      {request.image && <div>
        <MeshyImage image={request.image}/>
        <p>参考图任务　{request.image.taskId}</p>
      </div>}
      <div><code>{request.tool}</code><pre>{request.detail}</pre></div>
      <footer>
        <button type="button" className="secondary" data-autofocus disabled={sent} onClick={() => answer(false)}>拒绝</button>
        <button type="button" className="primary" disabled={sent} onClick={() => answer(true)}>仅允许这一次</button>
      </footer>
    </div>
  </Modal>;
}

export function PluginConfirmation() {
  const pending = useFlowStore(s => s.pluginConfirmations[0]);
  return pending ? <Confirmation key={pending.id} request={pending}/> : null;
}
