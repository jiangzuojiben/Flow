import { useMemo } from "react";
import type { AgentSessionRecord } from "@flow/shared";
import { useFlowStore } from "../store/useFlowStore";
import { decisionLogKey, useDecisionLog, type DecisionLog } from "./decisionLog";
import type { Details } from "./ToolActivity";
import "./decisionHistory.css";

function formatDecision({ at, outcome, questions }: DecisionLog["records"][number]) {
  const date = new Date(at);
  const title = (questions.length ? "提问" : "工具审批") + " · " + outcome;
  const time = date.toLocaleString();
  const lines = questions.map(({ text, choices, custom, omitted }, i) => ({
    label: (questions.length > 1 ? (i + 1) + ". " : "") + (text || "问题内容未留存"),
    answer: outcome === "已回答" ? [...choices, omitted && (choices.length ? "部分选项未留存" : "选项未留存"),
      custom && "自定义回答（内容未留存）"].filter(Boolean).join("、") || "选项未留存" : "",
  }));
  return { at, title, outcome, time, lines };
}

export type DecisionGroup = {
  rows: ReturnType<typeof formatDecision>[];
  temporary?: boolean;
  searchText: string;
};

// Keep search data separated from SessionMessageRecord, the source for handoffs,
// forks, CLI sync and agent context. A rewind must not attach a receipt to a new reply.
function groupDecisions({ records, temporary }: DecisionLog) {
  const groups = new Map<string, DecisionGroup>();
  for (const record of records) {
    const id = record.messageId ?? "";
    const group = groups.get(id) ?? { rows: [], temporary, searchText: "" };
    const row = formatDecision(record);
    group.rows.push(row);
    group.searchText += [row.title, row.time, ...row.lines.flatMap(l => [l.label, l.answer]), ""].join("\n");
    groups.set(id, group);
  }
  return groups;
}

export function useMessageDecisions(session?: AgentSessionRecord) {
  const server = useFlowStore(s => s.serverUrl);
  const key = session && decisionLogKey(server, session);
  const log = useDecisionLog(key);
  return useMemo(() => groupDecisions(log), [log]);
}

// Older or unattached requests have no trustworthy message anchor.
export function DecisionHistory({ session }: { session: AgentSessionRecord }) {
  const group = useMessageDecisions(session).get("");
  return group ? <DecisionList key={session.id} group={group}/> : null;
}

export function DecisionList({ group, details, reveal }: {
  group: DecisionGroup; details?: Details; reveal?: boolean;
}) {
  const { rows, temporary } = group;
  return <details className="decision-history" {...details?.("decisions", reveal)}>
    <summary>
      本机决定记录 · {rows.length}　{rows[0].outcome}{temporary && " · 仅本次可见"}
    </summary>
    <ol aria-label="只读决定记录" tabIndex={0}>
      {rows.map(({ at, title, time, lines }, index) => <li key={at + "/" + index}>
        <strong>{title}</strong>
        <time dateTime={new Date(at).toISOString()}>{time}</time>
        {lines.map(({ label, answer }, i) => <p key={i}>{label}{answer && <span>{answer}</span>}</p>)}
      </li>)}
    </ol>
  </details>;
}
