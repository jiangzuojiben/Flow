import { useState } from "react";
import { acceptance, mergeMethods, type DeliveryContext, type GithubAction, type GithubSnapshot, type TestBadge } from "@flow/shared";
import { Modal } from "../ui";
import { Hint } from "./parts";
import { commentLocation, short } from "./model";

export interface PendingAction {
  ctx: DeliveryContext;
  gh: GithubSnapshot;
  test?: TestBadge;
  action: GithubAction;
  done?: () => void;
}
function describe(action: GithubAction, gh: GithubSnapshot) {
  switch (action.kind) {
    case "create": return [action.draft ? "创建草稿 PR" : "创建 PR",
      "标题和说明会发送至仓库并对有访问权限的人可见，可能触发 CI。请先核对内容。", action.title + "\n\n" + action.body];
    case "push": return ["推送来源分支", "只向 origin 推送下方来源提交及其历史。不会强制推送或自动创建 PR，可能触发远端工作流。",
      "origin/" + gh.source + " · " + (gh.remoteHead ? "从 " + short(gh.remoteHead) + " 更新" : "新建远端分支")];
    case "review": return [({ COMMENT: "提交评论", REQUEST_CHANGES: "请求修改", APPROVE: "批准 PR" })[action.verdict],
      "总评和行内批注将对仓库访问者可见，可能影响合并决定。", action.body || "批准当前提交，不附加总评。"];
    case "ready": return ["转为正式评审", "将草稿标记为可评审，可能通知评审人或触发新的 CI。", gh.pr!.title];
    case "reply":
    case "resolve": {
      const item = gh.pr!.threads.find(t => t.thread?.id === action.threadId)!;
      const location = item.path + (item.line ? " · L" + item.line : "") + " · @" + item.author;
      return action.kind === "reply" ? ["回复讨论", "回复会显示在此 PR 的讨论中。", location + "\n\n" + action.body] :
        ["解决讨论", "将这条讨论标为已解决，可能解除仓库的合并限制。", location + "\n\n" + item.body];
    }
    case "rerun": return ["重跑失败任务", "请求 GitHub 重跑该工作流中失败的任务和依赖它们的任务，可能消耗 Actions 额度。",
      "GitHub Actions #" + action.runId];
    case "merge": return ["合并 PR", "在 GitHub 上" + mergeMethods[action.method] +
      "。仓库可能自动删除远端来源分支或触发发布。本地工作树和目标分支不自动更新。",
      gh.pr!.title + "\n" + gh.source + " → " + gh.base];
  }
}

export function PublishConfirm({ pending, accept, close }: {
  pending: PendingAction; accept: (pending: PendingAction) => void; close: () => void;
}) {
  const { ctx, test, gh, action } = pending;
  const [title, help, body] = describe(action, gh);
  const [checked, confirm] = useState(false);
  const warnings = action.kind === "merge" ? acceptance(ctx.tree, test, gh).filter(t => t.state === "warn") : [];
  return <Modal title={"确认" + title} width={590} close={close}>
    <div className="form-body dv-confirm">
      <p>{action.kind === "push" ? "使用本机 Git 凭据推送，读取状态的账号为 " : "使用 "}
        <strong>@{gh.viewer}</strong> · {gh.repo}{gh.pr && action.kind !== "create" ? " · #" + gh.pr.number : ""}</p>
      <div className="dv-scroll">
        <code>{gh.source} · {ctx.tree.head}</code>
        {action.kind !== "push" && <code>{gh.base} · {gh.baseHead}</code>}
        <pre>{body}</pre>
        {action.kind === "review" && action.comments?.map(note =>
          <div key={commentLocation(note)}><code>行内批注 · {commentLocation(note)}</code><pre>{note.body}</pre></div>)}
        <Hint>{help}</Hint>
        {warnings.length > 0 && <>
          {warnings.map(item => <p key={item.name}>{item.name} · {item.detail}</p>)}
          <label className="dv-checkbox"><input type="checkbox" checked={checked} onChange={e => confirm(e.target.checked)}/>
            我已核对以上未验证项，仍要合并</label>
        </>}
      </div>
      <footer>
        <button className="secondary" data-autofocus onClick={close}>取消</button>
        <button className="primary" disabled={!!warnings.length && !checked} onClick={() => accept(action.kind === "merge" ?
          { ...pending, action: { ...action, acceptWarnings: checked } } : pending)}>确认{title}</button>
      </footer>
    </div>
  </Modal>;
}
