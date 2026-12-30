import type { AgentSessionRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { decisionLogKey, useDecisionLog } from "./decisionLog";
import "./decisionHistory.css";

export function DecisionHistory({ session }: { session: AgentSessionRecord }) {
  const server = useFlowStore(s => s.serverUrl);
  const key = decisionLogKey(server, session);
  const { records, temporary } = useDecisionLog(key);
  if (!records.length) return null;
  return <details className="decision-history" key={key}>
    <summary>
      本机决定记录 · {records.length}　{records[0].outcome}{temporary && " · 仅本次可见"}
    </summary>
    <ol aria-label="只读决定记录" tabIndex={0}>
      {records.map(({ at, outcome, questions }, index) => <li key={at + "/" + index}>
        <strong>{questions.length ? "提问" : "工具审批"} · {outcome}</strong>
        <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time>
        {questions.map(({ text, choices, custom, omitted }, i) => <p key={i}>
          {questions.length > 1 && (i + 1) + ". "}{text || "问题内容未留存"}
          {outcome === "已回答" && <span>{[...choices, omitted && (choices.length ? "部分选项未留存" : "选项未留存"),
            custom && "自定义回答（内容未留存）"].filter(Boolean).join("、") || "选项未留存"}</span>}
        </p>)}
      </li>)}
    </ol>
  </details>;
}
