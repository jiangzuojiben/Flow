import { Check, CircleAlert, FileCode, GitCompare, LoaderCircle, Wrench } from "lucide-react";
import type { ToggleEvent } from "react";
import type { SessionToolEvent, WorktreeRecord } from "@flow/shared";
import { openFile, showChange } from "./actions";
import { fileLink } from "./fileLink";
import { IconButton } from "./ui";

const actionNames = { read: "读取", update: "修改", add: "新增", delete: "删除" };
const names: Record<string, string> = {
  shell: "运行命令", file_change: "更改文件", write_file: "写入文件", list_workspace: "浏览工作区",
  todo_list: "任务进度", web_search: "网页搜索", mcp_tool_call: "MCP 工具",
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
type Details = ReturnType<typeof activityState>;

function Tool({ tool, wt, details }: { tool: SessionToolEvent; wt?: Checkout; details: Details }) {
  const label = names[tool.name] || tool.name;
  return <details className="activity-detail" {...details("tool:" + tool.id)}>
    <summary>
      <Wrench size={13}/><span className="truncate">{label}{tool.summary && label !== tool.summary && " · " + tool.summary}</span>
      {tool.status === "running" ? <LoaderCircle size={13} className="animate-spin"/> :
        tool.status === "error" ? <CircleAlert className="danger" size={13}/> : <Check size={13}/>}
    </summary>
    {wt && tool.files?.map(({path, action}, index) => {
      const file = fileLink(path, wt.path);
      if (!file) return null;
      return <div className="tool-file" key={index}>
        <FileCode size={13}/><span>{actionNames[action]}</span>
        <button className="truncate" title={file.path} disabled={action === "delete"}
          onClick={() => openFile(wt.id, file.path, file.line)}>{file.path}</button>
        {action !== "read" && <IconButton label={"查看变更 · " + file.path}
          onClick={() => showChange(wt.id, file.path)}><GitCompare/></IconButton>}
      </div>;
    })}
    {(tool.outputPreview || !tool.files?.length || !wt) && <pre>{tool.outputPreview || tool.summary}</pre>}
  </details>;
}

export function ToolActivity({ tools, wt, details }: { tools: SessionToolEvent[]; wt?: Checkout; details: Details }) {
  if (!tools.length) return null;
  const recent = tools.length > 4 ? tools.slice(-2) : tools;
  const errors = tools.slice(0, -recent.length).filter(t => t.status === "error").length;
  return <>
    {recent.length < tools.length && <details className="activity-detail earlier-tools" {...details("earlier")}>
      <summary>此前的 {tools.length - recent.length} 个操作{errors > 0 && <span className="danger"> · {errors} 个失败</span>}</summary>
      {tools.slice(0, -recent.length).map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
    </details>}
    {recent.map(t => <Tool key={t.id} tool={t} wt={wt} details={details}/>)}
  </>;
}
