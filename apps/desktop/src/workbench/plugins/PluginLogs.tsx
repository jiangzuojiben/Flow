import { useEffect, useState } from "react";
import { History, RefreshCw } from "lucide-react";
import type { PluginInfo, PluginLog } from "@flow/shared";
import { flow } from "../actions";

export function PluginLogs({ plugin, active, track }: { plugin: PluginInfo; active: boolean; track(id: string): void }) {
  const canTrack = active && plugin.id === "meshy" && plugin.tools.some(t => t.name === "get_task") &&
    !plugin.blockedTools.includes("get_task");
  const [logs, setLogs] = useState<PluginLog[]>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void flow().dispatchCommand({ type: "plugin.logs", id: plugin.id }).then(({ logs }) => {
      if (live) { setLogs(logs); setError(""); }
    }, err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [plugin.id, revision]);
  return <div className="plugin-logs">
    <div className="plugin-actions">
      <p>最近 100 次调用，省略提示词、文件内容与密钥。</p>
      <button className="secondary" onClick={() => refresh(revision + 1)}><RefreshCw size={13}/>刷新记录</button>
    </div>
    {error && <p className="plugin-error" role="alert">{error}</p>}
    {logs?.length === 0 && <div className="plugin-empty"><History size={20}/>还没有调用记录</div>}
    {logs?.map((log, index) => <div className="plugin-log" key={log.createdAt + index}>
      <span className="plugin-state" data-online={log.status === "ok"}>
        {{ ok: "完成", failed: "失败", denied: "已拒绝" }[log.status]}</span>
      <div><code>{log.tool}</code>
        {log.taskId && <p>任务 ID　{log.taskId}</p>}
        {log.requestId && <p>请求 ID　{log.requestId}</p>}
        <p>{log.provider ?? (log.sessionId ? "智能体" : "工具台或 CLI")}
          {log.region && (log.region === "cn" ? " · 中国站" : " · 国际站")} · {log.durationMs} ms</p>
        {canTrack && log.region === plugin.region && log.taskId &&
          <button className="plugin-track" onClick={() => track(log.taskId!)}>查询进度</button>}
      </div>
      <time dateTime={log.createdAt}>{new Date(log.createdAt).toLocaleString()}</time>
    </div>)}
  </div>;
}
