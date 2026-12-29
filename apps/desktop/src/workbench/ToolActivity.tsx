import { Check, CircleAlert, FileCode, GitCompare, ListChecks, Terminal, Wrench } from "lucide-react";
import type { ToggleEvent } from "react";
import type { SessionToolEvent, WorktreeRecord } from "@flow/shared";
import { openFileAt, showChange } from "./actions";
import { fileLocation } from "./fileSearch";
import { fileLink } from "./fileLink";
import { IconButton } from "./ui";

const actionNames = { read: "读取", update: "修改", add: "新增", delete: "删除" };
const names: Record<string, string> = {
  shell: "运行命令", file_change: "更改文件", write_file: "写入文件", list_workspace: "浏览工作区",
  todo_list: "任务进度", web_search: "网页搜索", mcp_tool_call: "MCP 工具",
  webSearch: "网页搜索", mcpToolCall: "MCP 工具", dynamicToolCall: "调用工具", collabAgentToolCall: "智能体协作",
  read: "读取文件", edit: "编辑文件", execute: "运行命令", search: "搜索", fetch: "获取内容",
  Read: "读取", Write: "写入", Edit: "编辑", MultiEdit: "编辑", Bash: "运行命令",
};
type Checkout = Pick<WorktreeRecord, "id" | "path">;

// Native details keep their own state while mounted. Restore it by message and
// tool ID after a window change, even if a tool moved into the earlier group.
export function activityState(expanded: Set<string>, messageId: string) {
  return (name: string) => {
    const key = JSON.stringify([messageId, name]);
    return {
      open: expanded.has(key),
      onToggle(event: ToggleEvent<HTMLDetailsElement>) {
        if (event.target !== event.currentTarget) return;
        if (event.currentTarget.open) expanded.add(key);
        else expanded.delete(key);
      },
    };
  };
}
export type Details = ReturnType<typeof activityState>;

export function toolLabel(tool: SessionToolEvent) {
  return Object.hasOwn(names, tool.name) ? names[tool.name] : tool.name;
}

function Tool({ tool, wt, details }: { tool: SessionToolEvent; wt?: Checkout; details: Details }) {
  const label = toolLabel(tool);
  const Icon = tool.name === "todo_list" ? ListChecks : ["shell", "Bash", "execute"].includes(tool.name) ? Terminal :
    tool.files?.length || ["read", "Read", "edit", "Edit"].includes(tool.name) ? FileCode : Wrench;
  return <details className="activity-detail" data-tool-state={tool.status} {...details("tool:" + tool.id)}>
    <summary>
      <Icon size={13}/><span className="truncate" title={tool.summary}>{label}{tool.summary && label !== tool.summary && " · " + tool.summary}</span>
      {tool.status === "running" ? <span className="tool-running" role="img" aria-label="进行中"/> :
        tool.status === "error" ? <CircleAlert className="danger" size={13}/> : <Check size={13}/>}
    </summary>
    {wt && tool.files?.map(({path, action}, index) => {
      const file = fileLink(path, wt.path);
      if (!file) return null;
      return <div className="tool-file" key={index}>
        <FileCode size={13}/><span>{actionNames[action]}</span>
        <button className="truncate" title={fileLocation(file.path, file.line, file.column)} disabled={action === "delete"}
          onClick={() => openFileAt(wt.id, file.path, file.line, file.column)}>{file.path}</button>
        {action !== "read" && <IconButton label={"查看变更 · " + file.path}
          onClick={() => showChange(wt.id, file.path)}><GitCompare/></IconButton>}
      </div>;
    })}
    {(tool.outputPreview || !tool.files?.length || !wt) && <pre>{tool.outputPreview || tool.summary}</pre>}
  </details>;
}

export function ToolActivity({ tools, wt, details }: { tools: SessionToolEvent[]; wt?: Checkout; details: Details }) {
  if (!tools.length) return null;
  // A long-lived plan or command stays visible as newer tools finish.
  const recent: SessionToolEvent[] = [], earlier: SessionToolEvent[] = [];
  tools.forEach((tool, i) => {
    (tools.length <= 4 || i >= tools.length - 2 || tool.status === "running" ? recent : earlier).push(tool);
  });
  const errors = earlier.filter(t => t.status === "error").length;
  return <>
    {recent.length < tools.length && <details className="activity-detail earlier-tools" {...details("earlier")}>
      <summary>此前的 {tools.length - recent.length} 个操作{errors > 0 && <span className="danger"> · {errors} 个失败</span>}</summary>
      {earlier.map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
    </details>}
    {recent.map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
  </>;
}
