import { useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Columns2, MessageSquarePlus, Rows2 } from "lucide-react";
import { reviewLocation, type InlineComment, type ReviewNote, type ReviewSource } from "@flow/shared";
import { parsePatch, type PatchLine, type Side } from "../patchRows";
import { IconButton, Modal } from "../ui";
import { flow, show } from "../actions";
import { canDraft, draftReview } from "../review";
import { useNoticeEditor } from "../notifications";
import { messageOf } from "./shared";

export type Diff = { patch: string; truncated: boolean };
export type PullNotes = { comments: InlineComment[]; cite: (line: ReviewSource) => void; annotate: (line: ReviewSource) => void };
export type NoteTarget = { id: string; notes: ReviewNote[]; update: (notes: ReviewNote[]) => void };

function NewNote({ owner, source, close }: { owner: NoteTarget; source: ReviewSource; close: () => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [id] = useState(() => crypto.randomUUID());
  useNoticeEditor(text ? "评审批注" : undefined, busy);
  return <Modal title="添加评审批注" width={560} close={() => { if (!busy) close(); }}>
    <form className="form-body" onSubmit={async e => {
      e.preventDefault();
      if (busy || !text.trim()) return;
      setBusy(true);
      try {
        const { notes } = await flow().dispatchCommand({ type: "review.notes", worktreeId: owner.id,
          operation: { action: "add", id, source, text } });
        owner.update(notes);
        close();
      } catch (e) { setError(messageOf(e)); setBusy(false); }
    }}>
      <span className="modal-sub">{reviewLocation(source)}</span>
      <pre className="mi-excerpt">{source.excerpt}</pre>
      <label>评审意见<textarea rows={4} data-autofocus value={text} maxLength={5000}
        placeholder="描述这里可能出现的问题和建议的改动" onChange={e => setText(e.target.value)}/></label>
      <p className="modal-sub">保存到来源工作树。可以稍后将批注连同代码片段带入聊天草稿。</p>
      {error && <p className="error-text" role="alert">{error}</p>}
      <footer>
        <button type="button" className="secondary" onClick={close} disabled={busy}>取消</button>
        <button className="primary" disabled={busy || !text.trim()}>保存批注</button>
      </footer>
    </form>
  </Modal>;
}

export function BranchNotes({ owner }: { owner: NoteTarget }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!owner.notes.length) return <div className="mi-empty">在来源变更的行号旁点 ＋ 添加评审批注。</div>;
  const ready = owner.notes.filter(canDraft);
  return <div className="mi-notes">
    <div className="mi-row"><span className="mi-muted">来源工作树的全部批注 · {ready.length} 条可带入</span>
      <div className="spacer"/>
      <button className="secondary" disabled={busy || !ready.length} onClick={() => {
        show(null);
        flow().setActiveNav("workspace");
        flow().selectWorktree(owner.id);
        draftReview(owner.id, undefined, undefined, owner.notes);
      }}>带入聊天草稿</button>
    </div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {owner.notes.map(note => <section key={note.id}>
      <div className="mi-row"><b>{reviewLocation(note)}</b><div className="spacer"/>
        {canDraft(note) ? <button className="mi-link" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            const { notes } = await flow().dispatchCommand({ type: "review.notes", worktreeId: owner.id,
              operation: { action: "remove", id: note.id, revision: note.revision } });
            owner.update(notes);
          } catch (e) { setError(messageOf(e)); }
          finally { setBusy(false); }
        }}>标为已处理</button> : <span className="mi-muted">已交给会话</span>}
      </div>
      <pre className="mi-excerpt">{note.excerpt}</pre>
      <p>{note.text}</p>
    </section>)}
  </div>;
}

export function ReviewPatch({ path, diff, owner, pull }: {
  path: string; diff: Diff; owner?: NoteTarget; pull?: PullNotes;
}) {
  const [parallel, setParallel] = useState(false);
  const [source, setSource] = useState<ReviewSource>();
  const ref = useRef<HTMLDivElement>(null);
  const { rows, truncated } = useMemo(() => parsePatch(diff.patch, parallel), [diff.patch, parallel]);
  const noted = new Set(owner?.notes.filter(n => n.path === path).map(n => (n.side || "after") + n.from));
  for (const c of pull?.comments ?? []) if (c.path === path) noted.add(c.side + c.line);
  const jump = (dir: number) => {
    const scroller = ref.current;
    if (!scroller) return;
    const positions = [...scroller.querySelectorAll<HTMLElement>(".mi-hunk")].map(h => h.offsetTop);
    scroller.scrollTop = dir > 0 ? positions.find(y => y > scroller.scrollTop + 2) ?? 0 :
      positions.reverse().find(y => y < scroller.scrollTop - 2) ?? positions[0] ?? 0;
  };
  const cell = (line?: PatchLine, side: Side = "after") => {
    if (!line) return <div className="mi-code-blank"/>;
    const n = line[side]!;
    const commented = noted.has(side + n);
    const cite = pull && line.kind === "context";
    const pick = pull ? cite ? pull.cite : pull.annotate : setSource;
    return <div className={"mi-code-line " + line.kind}>
      {(owner || pull) && <button className={commented ? "mi-comment noted" : "mi-comment"}
        aria-label={(cite ? "引用" : "批注") + (side === "before" ? "修改前" : "修改后") + "第 " + n + " 行"}
        title={cite ? "在 PR 评审草稿中引用路径和行号" : pull ? commented ? "编辑行内批注" : "添加行内批注或引用至总评" :
          commented ? "该行已有批注，继续添加" : "添加评审批注"}
        onClick={() => pick({ path, side, from: n, to: n, excerpt: line.text.slice(0, 4000) })}>
        {commented ? <MessageSquarePlus size={12}/> : "+"}
      </button>}
      {(!parallel || side === "before") && <span className="mi-line-number">{line.before}</span>}
      {(!parallel || side === "after") && <span className="mi-line-number">{line.after}</span>}
      <span className="mi-sign">{line.kind === "removed" ? "−" : line.kind === "added" ? "+" : " "}</span>
      <code>{line.text || " "}</code>
    </div>;
  };
  const hunks = rows.filter(row => "header" in row).length;
  return <div className="mi-patch">
    <div className="mi-patch-tools">
      <strong className="truncate" title={path}>{path}</strong>
      <div className="spacer"/>
      {hunks > 1 && <><span>{hunks} 处</span>
        <IconButton label="上一处变更" onClick={() => jump(-1)}><ArrowUp/></IconButton>
        <IconButton label="下一处变更" onClick={() => jump(1)}><ArrowDown/></IconButton></>}
      {!!hunks && <IconButton label={parallel ? "改为统一视图" : "并排对照"} onClick={() => setParallel(v => !v)}>
        {parallel ? <Rows2/> : <Columns2/>}</IconButton>}
    </div>
    {(truncated || diff.truncated) && <div className="mi-banner warn">仅展示部分差异，请在终端核对完整文件。</div>}
    <div className={"mi-code" + (parallel ? " split" : "")} ref={ref}>
      {rows.length ? rows.map((row, i) => "header" in row ?
        <div className="mi-hunk" key={i}>{row.header}</div> :
        <div className="mi-code-row" key={i}>{parallel ? <>{cell(row.left, "before")}{cell(row.right)}</> :
          row.right ? cell(row.right) : cell(row.left, "before")}</div>) :
        <pre>{diff.patch || "此文件没有可显示的文本差异，请在工作树或终端中核对。"}</pre>}
    </div>
    {owner && source && <NewNote source={source} owner={owner} close={() => setSource(undefined)}/>}
  </div>;
}
