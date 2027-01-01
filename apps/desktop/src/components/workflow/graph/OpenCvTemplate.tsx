import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowRight, CheckCheck, FileText, Images, ScanSearch, X } from "lucide-react";
import { createOpenCvGraph, DEFAULT_SCREENSHOT_PATHS, type WorkflowGraph } from "@flow/shared";
import { useFileMatches, useFiles } from "../../../workbench/useFiles";

const samples = new Map([
  ["search-before.png", new URL("../../../../../server/assets/ui-review/search-before.png", import.meta.url).href],
  ["search-after.png", new URL("../../../../../server/assets/ui-review/search-after.png", import.meta.url).href],
]);
export function sampleUrl(frame: unknown) {
  return typeof frame === "string" ? samples.get(frame) : undefined;
}

const supported = /\.(png|jpe?g|webp)$/i;
function normalize(path: string) { return path.trim().replaceAll("\\", "/").replace(/^\.\//, ""); }
function validPath(path: string) {
  return supported.test(path) && !/[:\x00-\x1F]/.test(path) && path.split("/").every(p => p && p !== "." && p !== "..");
}

function ImagePath({ title, value, placeholder, images, searchTree, set }: {
  title: string; value: string; placeholder: string; images: string[]; set: (path: string) => void;
  searchTree?: string;
}) {
  const id = useId();
  const [open, show] = useState(false);
  const [index, highlight] = useState(-1);
  const query = normalize(value).toLowerCase();
  const local = open ? images.filter(p => p !== value && p.toLowerCase().includes(query)).slice(0, 5) : [];
  // A large checkout only sends its first page. Preserve the current keyboard selection as hits arrive.
  const indexed = useFileMatches(open && query && local.length < 5 ? searchTree : undefined, query);
  const matches = [...new Set([...local, ...indexed.paths.filter(p => p !== value && supported.test(p))])].slice(0, 5);
  function choose(path: string) { set(path); show(false); highlight(-1); }
  return <div className="fg-image-path">
    <label>{title}<input value={value} required maxLength={480} role="combobox" aria-expanded={!!matches.length}
      aria-autocomplete="list" aria-controls={id} aria-activedescendant={matches[index] && id + index} placeholder={placeholder}
      onFocus={() => show(true)} onBlur={() => { show(false); highlight(-1); }}
      onChange={e => { set(e.target.value); show(true); highlight(-1); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          show(true);
          highlight(e.key === "ArrowDown" ? Math.min(index + 1, matches.length - 1) : Math.max(-1, index - 1));
        } else if (e.key === "Escape" && matches.length) {
          e.preventDefault(); show(false); highlight(-1);
        } else if (e.key === "Enter" && matches[index]) {
          e.preventDefault(); choose(matches[index]);
        }
      }}/></label>
    <div id={id} role="listbox" aria-label={title + "建议"} hidden={!matches.length}>
      {matches.map((p, i) => <button key={p} role="option" aria-selected={index === i} id={id + i} type="button"
        title={p} tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={() => choose(p)}>
        <Images/><span>{p}</span>
      </button>)}
    </div>
  </div>;
}

interface Props {
  worktreeId: string;
  create: (graph: WorkflowGraph, name: string) => Promise<void>;
  close: () => void;
}
export function OpenCvTemplate({ worktreeId, create, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [workspace, setWorkspace] = useState(false);
  const [name, setName] = useState("OpenCV 自动验收");
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const [limit, setLimit] = useState("0.1");
  const [delta, setDelta] = useState("12");
  const [manualReview, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { paths: files, truncated } = useFiles(workspace ? worktreeId : undefined);
  const images = useMemo(() => files.filter(p => supported.test(p)), [files]);
  const searchTree = truncated ? worktreeId : undefined;
  const baseline = normalize(before), candidate = normalize(after);
  const invalid = workspace && ((before && !validPath(baseline)) || (after && !validPath(candidate)));
  const identical = workspace && baseline && baseline === candidate;
  useEffect(() => {
    const current = dialog.current!;
    current.showModal();
    return () => current.close();
  }, []);
  async function submit() {
    if (busy || invalid || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      await create(createOpenCvGraph({
        paths: workspace ? { baseline, candidate } : undefined, tolerance: Number(delta),
        maxChangedPercent: Number(limit), manualReview,
      }), name.trim());
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return <dialog ref={dialog} className="fg-template" aria-labelledby={id} onKeyDown={e => e.stopPropagation()}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <form className="fg-studio" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <header className="fg-tools">
        <ScanSearch/><h2 id={id}>OpenCV 自动验收</h2>
        <span className="fg-space"/><button type="button" disabled={busy} aria-label="关闭模板" onClick={close}><X/></button>
      </header>
      <fieldset className="fg-template-body" disabled={busy}>
        <div className="fg-template-chain">
          <span><Images/>两张截图</span><ArrowRight/><span><ScanSearch/>像素测量</span>
          <ArrowRight/><span><CheckCheck/>规则判定</span><ArrowRight/><span><FileText/>验收报告</span>
        </div>
        <label>工作流名称<input value={name} maxLength={120} required onChange={e => setName(e.target.value)}/></label>
        <div className="fg-template-source" role="group" aria-label="截图来源">
          <button type="button" aria-pressed={!workspace} onClick={() => setWorkspace(false)}>内置样图</button>
          <button type="button" aria-pressed={workspace} onClick={() => setWorkspace(true)}>工作区截图</button>
        </div>
        {workspace ? <div className="fg-template-files">
          <ImagePath title="基准截图" value={before} placeholder={DEFAULT_SCREENSHOT_PATHS.baseline} images={images} searchTree={searchTree} set={setBefore}/>
          <ImagePath title="候选截图" value={after} placeholder={DEFAULT_SCREENSHOT_PATHS.candidate} images={images} searchTree={searchTree} set={setAfter}/>
          {invalid ? <p className="danger">请填写工作区内的相对路径，支持 PNG、JPEG 和 WebP。</p> :
            identical ? <p className="warn">路径相同，将对比同一张图。请确认是否用于验证零差异。</p> :
            <small>输入{truncated || images.length ? "或选择" : ""}工作区相对路径。单张 ≤ 6 MiB，执行时读取并归档。</small>}
        </div> : <div>
          <div className="fg-template-pair">
            {Array.from(samples, ([frame, url], i) => <figure key={frame}>
              <img alt={frame} src={url}/><figcaption>{i ? "候选" : "基准"}</figcaption>
            </figure>)}
          </div>
          <small>样图含约 1.60% 的变化，默认规则将判为未达标。可用它练习定位差异和复判。</small>
        </div>}
        <div className="fg-template-pair">
          <label>变化占比上限（%）<input type="number" required min={0} max={100} step="any"
            value={limit} onChange={e => setLimit(e.target.value)}/></label>
          <label>单像素通道容差<input type="number" required min={0} max={254} step={1}
            value={delta} onChange={e => setDelta(e.target.value)}/></label>
        </div>
        <small>任一通道差超过容差就计为变化。尺寸不同直接判为未达标。可在节点中设置忽略区域和像素数上限。</small>
        <label className="fg-checkline"><input type="checkbox" checked={manualReview}
          onChange={e => setReview(e.target.checked)}/>报告后追加人工复核</label>
        {error && <p role="alert" className="danger">{error}</p>}
      </fieldset>
      <footer className="fg-tools">
        <small>创建后手动运行 · 本机 Python + OpenCV · 无模型调用</small><span className="fg-space"/>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="fg-primary" disabled={busy || !name.trim() || !!invalid} type="submit">
          {busy ? "创建中…" : "创建节点图"}
        </button>
      </footer>
    </form>
  </dialog>;
}
