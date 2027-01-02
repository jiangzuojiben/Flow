import { useEffect, useState } from "react";
import type { FlowCommandResultMap, WorktreeGroup } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { flow, openFile } from "./actions";
import { Modal } from "./ui";

type Page = FlowCommandResultMap["files.search"];

function RootResults({ id, groupId, query, close }: {
  id: string; groupId: string; query: string; close: () => void;
}) {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState<string>();
  const tree = useFlowStore(s => s.snapshot.worktrees.find(t => t.id === id));
  const project = useFlowStore(s => s.snapshot.projects.find(p => p.id === tree?.projectId));
  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    void flow().dispatchCommand({ type: "files.search", worktreeId: id, query, cursor }, abort.signal)
      .then(result => {
        if (!abort.signal.aborted) setPage(prev => prev && cursor
          ? { ...result, matches: prev.matches.concat(result.matches) } : result);
      }, e => { if (!abort.signal.aborted) setError(e.message); })
      .finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => abort.abort();
  }, [id, query, cursor]);
  return <fieldset><legend>{project?.name} · {tree?.branch || "文件夹"} · {page?.matches.length ?? 0}</legend>
    {error && <p className="error-text">{error}</p>}
    {page?.matches.map((m, i) => <button type="button" className="composition-choice" key={i} onClick={() => {
      openFile(id, m.path, m.line, undefined, groupId);
      close();
    }}><b>{m.path} · {m.line}</b><small className="truncate">{m.preview}</small></button>)}
    {busy ? <p>搜索中…</p> : !error && page?.nextCursor ?
      <button type="button" className="secondary" onClick={() => setCursor(page.nextCursor)}>更多结果</button> :
      page?.truncated && <p>仅显示部分结果，请缩小搜索范围。</p>}
  </fieldset>;
}

export function GroupSearch({ group, close }: { group: WorktreeGroup; close: () => void }) {
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const valid = useFlowStore(s => s.snapshot.flowProjects?.some(p => p.groups.some(g => g.id === group.id &&
    g.bindings.length === group.bindings.length && g.bindings.every((b, i) => b.worktreeId === group.bindings[i].worktreeId))));
  return <Modal title={"搜索组合 · " + group.name} width={620} close={close}>
    <form className="form-body composition-form" onSubmit={e => { e.preventDefault(); setTerm(query.trim()); }}>
      <div className="row"><input data-autofocus placeholder="在所有成员中搜索文本" value={query}
        onChange={e => setQuery(e.target.value)}/><button className="primary" disabled={!valid || !query.trim()}>搜索</button></div>
      {!valid ? <p>组合已变化，请重新打开搜索。</p> : term && group.bindings.map(b =>
        <RootResults key={b.worktreeId + ":" + term} id={b.worktreeId} groupId={group.id} query={term} close={close}/>)}
    </form>
  </Modal>;
}
