import { useEffect, useState } from "react";
import { inlineLimits, reviewLocation, type GitComparison, type GithubSnapshot, type InlineComment, type PullRequest, type ReviewSource } from "@flow/shared";
import { flow } from "../actions";
import { ReviewFiles } from "../integration/ReviewFiles";
import { useRead } from "../integration/shared";
import { useNoticeEditor } from "../notifications";
import { Modal } from "../ui";
import { short } from "./model";
import { External, Hint } from "./parts";
import "../integration/integration.css";

interface Props {
  worktreeId: string;
  gh: GithubSnapshot;
  pr: PullRequest;
  close: () => void;
  cite: (line: ReviewSource) => void;
  comments: InlineComment[];
  update: (comments: InlineComment[]) => void;
  reviewOpen: (open: boolean) => void;
}

function EditLine({ line, comments, update, cite, close }: Pick<Props, "comments" | "update" | "cite" | "close"> & { line: ReviewSource }) {
  const current = comments.find(c => c.path === line.path && c.line === line.from && c.side === line.side);
  const [body, set] = useState(current?.body ?? "");
  const full = !current && comments.length >= inlineLimits.count;
  useNoticeEditor(body !== (current?.body ?? "") ? "行内批注" : undefined);
  return <Modal title={current ? "编辑行内批注" : "添加行内批注"} width={580} close={close}>
    <div className="form-body dv-confirm">
      <code>{reviewLocation(line)}</code>
      <pre className="mi-excerpt">{line.excerpt || "（空行）"}</pre>
      <label>批注正文<textarea rows={4} data-autofocus value={body} maxLength={inlineLimits.body}
        aria-label="行内批注正文" placeholder="描述这一行的风险，或建议如何改动…" onChange={e => set(e.target.value)}/></label>
      {full ? <Hint>已达 20 条上限。可以引用行号到总评。</Hint> :
        <small>先保存到本次评审草稿，提交评审时才发布到 GitHub。不会附带上方代码。</small>}
      <footer>
        <button className="dv-link" disabled={!!body} title="只将路径和行号写入总评" onClick={() => cite(line)}>引用至总评</button>
        <span className="spacer"/>
        <button className="secondary" onClick={close}>取消</button>
        <button className="primary" disabled={full || !body.trim()} onClick={() => {
          const note: InlineComment = { path: line.path, side: line.side ?? "after", line: line.from, body: body.trim() };
          update(current ? comments.map(c => c === current ? note : c) : [...comments, note]);
          close();
        }}>{current ? "保存修改" : "加入评审"}</button>
      </footer>
    </div>
  </Modal>;
}

export function PullFiles({ worktreeId, gh, pr, close, cite, comments, update, reviewOpen }: Props) {
  const [line, annotate] = useState<ReviewSource>();
  useEffect(() => {
    reviewOpen(true);
    return () => reviewOpen(false);
  }, [reviewOpen]);
  const scope: GitComparison = { kind: "branch", baseRef: "refs/heads/" + gh.base,
    expected: { head: pr.head, target: pr.baseHead } };
  const revision = JSON.stringify([gh.viewer, pr.id, pr.head, pr.baseHead]);
  const { data, error } = useRead(revision, () => flow().dispatchCommand({ type: "worktree.historyDiff", worktreeId, scope }));
  return <Modal title={"评审改动 · PR #" + pr.number} width={1140} close={close}>
    <div className="mi-desk dv-files">
      <div className="dv-row dv-wrap">
        <b>{gh.source} · {short(pr.head)}</b> → {gh.base} · {short(pr.baseHead)}
        <span className="spacer"/>
        <External href={pr.url + "/files"}>GitHub 差异</External>
      </div>
      {error ? <div className="dv-empty"><Hint>{error}</Hint></div> :
        data ? <ReviewFiles key={revision} worktreeId={worktreeId} range="incoming" files={data.changedFiles}
          preview={{ revision, source: gh.source, overlaps: [], conflicts: [] }}
          pull={{ headCommit: data.headCommit, baseCommit: data.baseCommit, scope, cite, annotate, comments }}/> :
          <div className="dv-empty" role="status">正在核对本地提交和 PR 版本…</div>}
      <div className="dv-row dv-wrap">
        <span>从共同祖先{data?.baseCommit && " " + short(data.baseCommit)}比较改动。已阅标记与草稿仅在本窗口保留。</span>
        <span className="spacer"/>
        {!!comments.length && <b role="status">{comments.length} 条待提交批注</b>}
        <button className="secondary" onClick={close}>返回评审</button>
      </div>
    </div>
    {line && <EditLine {...{ line, comments, update, cite }} close={() => annotate(undefined)}/>}
  </Modal>;
}
