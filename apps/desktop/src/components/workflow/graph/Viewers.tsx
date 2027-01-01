import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeftRight, Copy, FileText, Maximize2, Minimize2, Pin, PinOff, SquareSplitHorizontal, X } from "lucide-react";
import { measurementRows, measurementSummary, workflowTypeKey, type ChatImage, type OpenCvMetrics, type WorkflowArtifactRef } from "@flow/shared";
import { UiCompareCanvas } from "../../ui-review/UiCompareCanvas";
import { ImageOutput, useArtifact } from "./ArtifactSession";
import { notice, report } from "../../../workbench/actions";
import { shortId, type Side, type ViewerBinding } from "./presentation";

function Report({ value }: { value: unknown }) {
  const data = value as { title: string; rows: { label: string; value: string }[] };
  return <section className="fg-report"><h4>{data.title}</h4>
    <table><tbody>{data.rows.map((row, i) => <tr key={i}>
      <td>{row.label}</td><td className={row.value === "命中" ? "ok" : row.value === "缺失" ? "warn" : ""}>{row.value}</td>
    </tr>)}</tbody></table>
  </section>;
}
function Decision({ value }: { value: unknown }) {
  const data = value as { optionId: string; note?: string; resolvedAt: string };
  return <section className="fg-report">
    <h4>{data.optionId === "accepted" ? "已接受" : "要求修改"}</h4>
    {data.note && <p>{data.note}</p>}<small>{new Date(data.resolvedAt).toLocaleString()}</small>
  </section>;
}
function Items({ value }: { value: unknown }) {
  const lines = value as string[];
  return lines.length ? <ol>{lines.map((line, i) => <li key={i}>{line}</li>)}</ol> : <small>空列表 · 0 项</small>;
}

function Metrics({ value }: { value: unknown }) {
  const m = value as OpenCvMetrics;
  return <>
    {m.status === "size_mismatch" && <p className="warn">原始尺寸不同，无法逐像素比较。未生成差异图或掩码。</p>}
    {m.status === "compared" && m.flatOverlay && <p>差异图已简化背景，像素掩码保持原始精度。</p>}
    <Report value={{ title: measurementSummary(m), rows: measurementRows(m) }}/>
  </>;
}

/** Type-specific renderers accept immutable data only. Unknown extensions fall back to escaped JSON. */
const renderers: Partial<Record<string, (props: { value: unknown; digest: string }) => ReactNode>> = {
  "flow.report@1": Report,
  "flow.visual-metrics@1": Metrics,
  "flow.items@1": Items,
  "flow.decision@1": Decision,
  "flow.image@1": ({ value, digest }) => <ImageOutput image={value as ChatImage} digest={digest}/>,
  "flow.text@1": ({ value }) => <pre>{String(value) || "（空文本）"}</pre>,
};

function Compare({ workflowId, left, right, close }: {
  workflowId: string; left: WorkflowArtifactRef; right: WorkflowArtifactRef; close: () => void;
}) {
  const a = useArtifact(workflowId, left), b = useArtifact(workflowId, right);
  return <div className="fg-view fg-compare">
    <header className="fg-tools"><strong>图片对比</strong>
      <small>{left.nodeId} {shortId(left.attemptId)}　/　{right.nodeId} {shortId(right.attemptId)}</small>
      <span className="fg-space"/><button onClick={close} title="返回双屏"><X/>返回双屏</button>
    </header>
    {a?.error || b?.error ? <p className="danger">{a?.error || b?.error}</p> :
      a && b ? <UiCompareCanvas before={a.value as ChatImage} after={b.value as ChatImage}/> : <small>正在读取归档…</small>}
  </div>;
}

export function ArtifactBody({ workflowId, artifact, tools = false }:
  { workflowId: string; artifact: WorkflowArtifactRef; tools?: boolean }) {
  const data = useArtifact(workflowId, artifact);
  const [json, setJson] = useState(false);
  if (!data) return <small>正在读取归档…</small>;
  if (data.error) return <p className="danger">{data.error}</p>;
  const Renderer = renderers[workflowTypeKey(artifact.type)];
  const raw = JSON.stringify(artifact.binary ? artifact : data.value, null, 2);
  return <>
    {tools && <div className="fg-inline fg-raw">
      <small title={artifact.digest}>{artifact.bytes.toLocaleString()} B · {artifact.digest.slice(0, 8)}</small>
      <span className="fg-space"/>
      {Renderer && <button onClick={() => setJson(v => !v)}>{json ? "预览" : artifact.binary ? "元数据" : "JSON"}</button>}
      <button title={artifact.binary ? "复制元数据" : "复制完整输出"} onClick={() => report(navigator.clipboard.writeText(typeof data.value === "string" && !json ?
        data.value : raw).then(() => notice("已复制节点输出")))}><Copy size={13}/></button>
    </div>}
    <div className="fg-result">{!json && Renderer ? <Renderer value={data.value} digest={artifact.digest}/> : <pre>{raw}</pre>}</div>
  </>;
}

interface ViewerProps {
  workflowId: string;
  bindings: (ViewerBinding | undefined)[];
  pinned: boolean[];
  compare: boolean;
  setCompare: (active: boolean) => void;
  toggle: (side: Side) => void;
  swap: () => void;
  choose: (id: string) => void;
}

export function ViewerDock({ workflowId, bindings, pinned, toggle, swap, choose, compare, setCompare }: ViewerProps) {
  const [full, setFull] = useState<Side>();
  const left = bindings[0]?.ref, right = bindings[1]?.ref;
  const images = left && right && [left, right].every(a => workflowTypeKey(a.type) === "flow.image@1");
  useEffect(() => { if (!images) setCompare(false); }, [images, setCompare]);
  if (compare && images) return <Compare workflowId={workflowId} left={left} right={right} close={() => setCompare(false)}/>;
  const same = bindings[0]?.ref && bindings[1]?.ref && bindings[0].ref.digest === bindings[1].ref.digest &&
    workflowTypeKey(bindings[0].ref.type) === workflowTypeKey(bindings[1].ref.type);
  return <div className="fg-dock">
    {([0, 1] as const).map(side => {
      if (full !== undefined && full !== side) return null;
      const b = bindings[side];
      return <section key={side} className={"fg-view side-" + side} aria-label={side === 0 ? "左屏" : "右屏"}>
        <header className="fg-tools">
          <kbd>{side + 1}</kbd>
          <button className="fg-view-label" onClick={() => b && choose(b.nodeId)} disabled={!b} title={b?.label}>
            <b>{b?.label ?? (side ? "输出预览" : "输入预览")}</b></button>
          <small title={b?.ref?.attemptId}>{b?.ref ? shortId(b.ref.attemptId) : b?.sampleImage ? "内置样图" : b?.sample !== undefined ? "输入参数" : ""}</small>
          <div className="fg-space"/>
          {side === 1 && images && <button aria-label="图片对比" title="图片对比" onClick={() => setCompare(true)}><SquareSplitHorizontal/>对比</button>}
          {side === 0 && full === undefined && <button title="交换双屏 · X" onClick={swap}><ArrowLeftRight/></button>}
          <button title={pinned[side] ? "解除固定并跟随选择" : "固定此版本"} disabled={!b?.ref && !pinned[side]}
            onClick={() => toggle(side)} className={pinned[side] ? "attention" : ""}>{pinned[side] ? <PinOff/> : <Pin/>}</button>
          <button title={full === undefined ? "单屏查看" : "双屏对比"} onClick={() => setFull(full === undefined ? side : undefined)}>
            {full === undefined ? <Maximize2/> : <Minimize2/>}
          </button>
        </header>
        <div className="fg-view-body">
          {b?.ref ? <ArtifactBody workflowId={workflowId} artifact={b.ref}/> :
            b?.sampleImage ? <div className="fg-result"><img className="fg-image" src={b.sampleImage} alt={b.label}/></div> :
            b?.sample !== undefined ? <div className="fg-result"><pre>{b.sample || "（空文本）"}</pre></div> :
            <div className="fg-placeholder"><FileText size={23}/><span>{b?.hint || "选择节点，按 " + (side + 1) + " 送入此屏"}</span></div>}
        </div>
        <footer><span>{b?.ref ? b.ref.port + " · " + workflowTypeKey(b.ref.type) : b?.sampleImage ? "内置样图 · 尚未执行" : b?.sample !== undefined ? "参数预览 · 尚未执行" : "暂无产物"}</span>
          {side === 1 && left && right && workflowTypeKey(left.type) === workflowTypeKey(right.type) &&
            <small>{same ? "内容相同" : "内容不同"}</small>}
          <small>{pinned[side] ? "已固定" : b?.sample !== undefined ? "源文本" : side ? "跟随选中" : "跟随输入"}</small></footer>
      </section>;
    })}
  </div>;
}
