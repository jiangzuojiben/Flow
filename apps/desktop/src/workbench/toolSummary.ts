import { meshyActions, type SessionToolEvent } from "@flow/shared";

const names: Record<string, string> = {
  shell: "运行命令", file_change: "更改文件", write_file: "写入文件", list_workspace: "浏览工作区",
  todo_list: "任务进度", web_search: "网页搜索", mcp_tool_call: "MCP 工具",
  webSearch: "网页搜索", mcpToolCall: "MCP 工具", dynamicToolCall: "调用工具", collabAgentToolCall: "智能体协作",
  read: "读取文件", edit: "编辑文件", execute: "运行命令", search: "搜索", fetch: "获取内容",
  Read: "读取", Write: "写入", Edit: "编辑", MultiEdit: "编辑", Bash: "运行命令",
};

function describeTool(tool: SessionToolEvent, includeSummary: boolean) {
  const action = tool.name.startsWith("mcp__flow_plugins__meshy__") ? tool.name.slice("mcp__flow_plugins__meshy__".length)
    : ["mcp_tool_call", "mcpToolCall"].includes(tool.name) && tool.summary.startsWith("flow_plugins · meshy__")
      ? tool.summary.slice("flow_plugins · meshy__".length) : undefined;
  if (action && Object.hasOwn(meshyActions, action)) return "Meshy 3D · " + meshyActions[action as keyof typeof meshyActions];
  const label = Object.hasOwn(names, tool.name) ? names[tool.name] : tool.name;
  return includeSummary && tool.summary && label !== tool.summary ? label + " · " + tool.summary : label;
}

export function toolLabel(tool: SessionToolEvent) {
  return describeTool(tool, false);
}

export function toolSummary(tool: SessionToolEvent) {
  return describeTool(tool, true);
}

// Keep navigation in display order, including long-running commands that
// remain visible after more recent commands finish.
export function toolGroups(tools: SessionToolEvent[]) {
  const recent: SessionToolEvent[] = [], earlier: SessionToolEvent[] = [];
  tools.forEach((tool, i) => {
    (tools.length <= 4 || i >= tools.length - 2 || tool.status === "running" ? recent : earlier).push(tool);
  });
  return { earlier, recent };
}
