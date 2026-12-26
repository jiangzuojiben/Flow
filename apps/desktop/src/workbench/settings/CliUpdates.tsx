import { useEffect, useRef, useState, type ReactNode } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { agentNames, type AgentCliHealth, type AgentCliRelease } from "@flow/shared";
import { copyText, flow } from "../actions";
import { AgentIcon } from "../ui";

export function CliUpdates({ agents, enabled, children }: {
  agents: AgentCliHealth[]; enabled: boolean; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [releases, setReleases] = useState<AgentCliRelease[]>([]);
  const serial = useRef(0);
  const packages = agents.filter(a => a.installed && a.enabled !== false && a.npmPackage);
  const signature = packages.map(a => a.npmPackage + "@" + a.version).join(",");
  const check = async (manual: boolean) => {
    const request = ++serial.current;
    setBusy(true);
    try {
      const result = await flow().dispatchCommand({ type: "agents.checkUpdates", manual });
      if (request === serial.current) setReleases(result.releases);
    } catch { /* dispatchCommand reports the error. */ }
    finally { if (request === serial.current) setBusy(false); }
  };
  useEffect(() => {
    setReleases([]);
    setBusy(false);
    if (signature && enabled) void check(false);
    return () => { serial.current++; };
  }, [enabled, signature]);

  const available = releases.filter(r => r.status === "available").length;
  const failed = releases.filter(r => r.status === "unavailable").length;
  let summary = `可检查 ${packages.length} 个智能体`;
  if (!packages.length) summary = "没有可检查的 npm 安装";
  else if (busy) summary = "正在检查更新…";
  else if (available) summary = `有 ${available} 个可用更新`;
  else if (failed) summary = "有未能确认的版本";
  else if (releases.length) summary = "未发现新版本";
  return <section className="pref-section" data-setting="updates">
    <h2>智能体 CLI 更新</h2>
    <p>只向 npm 查询已启用且能确认安装来源的包名。Flow 不会自动安装或升级程序。</p>
    <div className="pref-card">
      {children}
      <div className="pref-row">
        <div aria-live="polite">
          <h3>{summary}</h3>
          <p>{packages.length ? packages.map(a => agentNames[a.providerId]).join("、") : "其他安装方式可从智能体的「…」菜单查看官方文档。"}</p>
        </div>
        <button className="secondary" disabled={busy || !packages.length} onClick={() => void check(true)}>
          <RefreshCw size={13} className={busy ? "animate-spin" : ""}/>检查更新
        </button>
      </div>
      {releases.map(item => <div className="pref-row cli-release" key={item.id}>
        <AgentIcon id={item.id} size={16}/>
        <div>
          <h3>{agentNames[item.id]}</h3>
          <p title={item.packageName}>v{item.installed}{item.status === "available" ? " → v" + item.latest :
            item.status === "current" ? " · 无需更新" : " · 暂时无法查询，请稍后重试"}</p>
        </div>
        {item.status === "available" && <button className="subtle-action" title={`npm install -g ${item.packageName}@${item.latest}`}
          onClick={() => copyText(`npm install -g ${item.packageName}@${item.latest}`)}>
          <Copy size={13}/>复制更新命令
        </button>}
      </div>)}
    </div>
  </section>;
}
