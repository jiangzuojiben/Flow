import { record, type Params } from "./toolForm";

const labels: Record<string, string> = {
  PENDING: "等待处理", QUEUED: "排队中", IN_PROGRESS: "处理中", RUNNING: "处理中", PROCESSING: "处理中",
  SUCCEEDED: "已完成", SUCCESS: "已完成", COMPLETED: "已完成", FAILED: "失败", CANCELED: "已取消", CANCELLED: "已取消",
};
export function taskInfo(data: unknown) {
  const raw = record(data) ? data : {};
  const task = [raw, raw.task, raw.data, raw.result].find(x => record(x) && typeof x.status === "string") as Params | undefined ?? raw;
  const status = typeof task.status === "string" ? task.status.toUpperCase() : "";
  const progress = typeof task.progress === "number" ? Math.round(Math.min(100, Math.max(0, task.progress))) : undefined;
  const id = task.task_id ?? task.id ?? raw.task_id;
  const kind = task.task_type ?? task.type;
  const label = Object.hasOwn(labels, status) ? labels[status] : status;
  return {
    id: typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined,
    kind: typeof kind === "string" ? kind : undefined,
    ready: label === "已完成", failed: label === "失败" || label === "已取消",
    pending: label === "等待处理" || label === "排队中" || label === "处理中", progress, label,
  };
}

export function taskList(data: unknown) {
  const raw = record(data) ? data : {};
  const list = [data, raw.tasks, raw.data, raw.result, raw.items, record(raw.data) && raw.data.tasks].find(Array.isArray);
  return (list ?? []).map(taskInfo).filter(item => item.id).slice(0, 30);
}
