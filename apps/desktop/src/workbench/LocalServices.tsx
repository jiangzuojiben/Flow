import { useEffect, useState } from "react";
import { ArrowUpRight, CircleHelp, Server } from "lucide-react";
import type { LocalService, LocalServiceScan } from "@flow/shared";
import { localRuntime, serviceAddress } from "../previewAddress";
import { useFlowStore } from "../store/useFlowStore";
import { desk, flow } from "./actions";
import { useDesk } from "./desk";
import { sameListener, tracked, usePreviews, verifiedAddress } from "./previews";
import { worktreeName } from "./tabs";
import "./localServices.css";

function openPreview(service: LocalService, url: string) {
  const wtId = service.worktreeId;
  const previews = usePreviews.getState();
  const existing = desk().layouts[wtId]?.groups.flatMap(g => g.tabs).find(tab => {
    const prior = previews[tab.id];
    return tab.kind === "browser" && prior?.url === url && prior.service && sameListener(prior.service, service);
  });
  const id = existing?.id ?? "browser:" + crypto.randomUUID();
  if (!existing) usePreviews.setState({ [id]: { url, title: new URL(url).host, service } });
  flow().selectWorktree(wtId);
  desk().open(wtId, { kind: "browser", id });
  if (innerWidth < 980) desk().configure({ rightOpen: false });
}

type Props = { wtId: string; refresh?: number; openHere?: (url: string, service: LocalService) => void };

export function LocalServices({ wtId, refresh, openHere }: Props) {
  const snapshot = useFlowStore(s => s.snapshot);
  const serverUrl = useFlowStore(s => s.serverUrl);
  const connected = useFlowStore(s => s.connected);
  const panelOpen = useDesk(s => s.prefs.rightOpen && s.prefs.panel === "services");
  const supported = Boolean(window.flowDesktop?.onPreviewShortcut);
  const local = localRuntime(serverUrl);
  const inline = Boolean(openHere);
  const enabled = connected && local && (!inline || !panelOpen && snapshot.terminals.some(t => t.status === "running"));
  const [scan, setScan] = useState<LocalServiceScan>();
  const [checking, setChecking] = useState<LocalService>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!enabled) {
      setScan(undefined);
      setChecking(undefined);
      return;
    }
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      try {
        const next = await flow().dispatchCommand({ type: "services.list", fresh: !!checking });
        if (stale) return;
        setScan(next);
        setError("");
        if (checking) {
          // A stopped listener may have been replaced since the last poll.
          const url = verifiedAddress(checking, next, flow(), location.href);
          if (!url) {
            setNotice("服务已停止或归属已变更，请重新选择。");
          } else if (openHere && checking.worktreeId === wtId) openHere(url, checking);
          else openPreview(checking, url);
        }
      } catch {
        if (stale) return;
        setScan(undefined);
        setError("无法读取本机监听端口或确认归属。请检查本地运行时及系统权限后刷新。");
      } finally {
        if (!stale && checking) setChecking(undefined);
        else if (!stale) timer = setTimeout(poll, 4000);
      }
    };
    const poll = () => {
      if (!document.hidden) void update();
      else timer = setTimeout(poll, 4000);
    };
    void update();
    return () => { stale = true; clearTimeout(timer); };
  }, [enabled, serverUrl, wtId, refresh, checking]);

  if (inline && panelOpen) return null;
  const problem = !local ? "仅本地运行时支持查看本机服务。" : !connected ? "正在等待本地运行时连接…" : error;
  const groups = snapshot.worktrees.filter(w => !inline || w.id === wtId)
    .sort((a, b) => Number(b.id === wtId) - Number(a.id === wtId)).map(wt => {
      const services = scan?.services.filter(s => s.worktreeId === wt.id && tracked(s, snapshot) &&
        serviceAddress(s, serverUrl, location.href)) ?? [];
      const project = snapshot.projects.find(p => p.id === wt.projectId);
      const name = !project || project.isGitRepo ? [project?.name, worktreeName(wt)].filter(Boolean).join(" · ") : project.name;
      return { wt, services, name };
    });
  return <div className={inline ? "local-services inline-services" : "local-services inspector-scroll"}>
    {inline && <button className="services-link" onClick={() => desk().showPanel("services", false)}>
      <Server size={14}/>查看本地服务<ArrowUpRight size={13}/>
    </button>}
    {notice && <div role="status" className="services-note">{notice}</div>}
    {problem || !scan ? !inline && <div className="services-note">{problem || "正在读取本地服务…"}</div> :
      groups.map(({ wt, services, name }) => {
        if (!services.length && (inline || wt.id !== wtId)) return null;
        return <section key={wt.id} aria-label={name}>
          {!inline && <h3><span className="truncate" title={name}>{name}</span>{wt.id === wtId && <small>当前工作区</small>}</h3>}
          {!services.length && <div className="services-note">未发现本地服务。请在此工作区的 Flow 终端中启动开发服务。</div>}
          {services.slice(0, inline ? 4 : undefined).map(service => {
            const address = service.host + ":" + service.port;
            return <button key={address} className="service-row" disabled={!supported || !!checking}
              aria-label={"预览 " + name + " " + address}
              title={supported ? "在所属工作区预览 " + address : "请使用 Flow 桌面窗口预览"}
              onClick={() => { setNotice(""); setChecking(service); }}>
              <span className="service-status"/><code>{address}</code>
              <span>{checking && sameListener(checking, service) ? "核对中…" : "预览"}</span><ArrowUpRight size={14}/>
            </button>;
          })}
        </section>;
      })}
    {!inline && scan && !supported && <div className="services-note">请使用 Flow 桌面窗口预览本地服务。</div>}
    {!inline && !!scan?.unassignedPorts && <div className="services-note services-unknown">
      <CircleHelp size={14}/>另有 {scan.unassignedPorts} 个本机端口无法确认工作区归属，不提供一键预览。
    </div>}
  </div>;
}
