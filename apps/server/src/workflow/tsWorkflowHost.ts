import { spawn } from "node:child_process";
import { killProcessTree } from "../adapters/processTree.js";
import { attachWindowsJob } from "./windowsShell.js";
import {
  SuspendForGateSignal, WorkflowStopSignal, workflowRunnerPath,
  type TsWorkflowRuntimeCallbacks, type WorkflowMessage, type WorkflowPass,
} from "./tsWorkflowRunner.js";

type Host = Pick<TsWorkflowRuntimeCallbacks, "saveJournal" | "upsertRunNode" | "setTitle"> & {
  runShell: (signal: AbortSignal, ...args: Parameters<TsWorkflowRuntimeCallbacks["runShell"]>) => Promise<unknown>;
  runAgent: (signal: AbortSignal, ...args: Parameters<TsWorkflowRuntimeCallbacks["runAgent"]>) => Promise<unknown>;
};

// Arbitrary user code can ignore AbortSignal or start another program. Isolate
// each replay pass in a process group and wait for it to end on every exit path.
export async function runTsWorkflowPass(pass: WorkflowPass, signal: AbortSignal, host: Host): Promise<unknown> {
  signal.throwIfAborted();
  const worker = spawn(process.execPath, [workflowRunnerPath], {
    windowsHide: true, detached: process.platform !== "win32",
    stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced",
  });
  const closed = new Promise<void>(resolve => worker.once("close", () => resolve()));
  const stopJob = process.platform === "win32" ? attachWindowsJob(worker) : undefined;
  const lifetime = new AbortController();
  const childSignal = AbortSignal.any([signal, lifetime.signal]);
  const operations = new Set<Promise<void>>();
  async function dispatch(message: Extract<WorkflowMessage, { id: number }>) {
    try {
      const output = message.type === "shell"
        ? await host.runShell(childSignal, ...message.args)
        : await host.runAgent(childSignal, ...message.args);
      if (!childSignal.aborted && worker.connected) worker.send({ id: message.id, output });
    } catch (error) {
      if (!childSignal.aborted && worker.connected) worker.send({
        id: message.id, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    return await new Promise<unknown>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true, signal: lifetime.signal });
      worker.on("error", reject);
      worker.once("exit", code => reject(new Error(`工作流脚本意外退出（${code}）`)));
      worker.on("message", (message: WorkflowMessage) => {
        if (childSignal.aborted) return;
        try {
          switch (message.type) {
            case "shell":
            case "agent": {
              const operation = dispatch(message).finally(() => operations.delete(operation));
              operations.add(operation);
              break;
            }
            case "journal": host.saveJournal(...message.args); break;
            case "node": host.upsertRunNode(message.node); break;
            case "title": host.setTitle(message.title); break;
            case "gate": reject(new SuspendForGateSignal(message.node, message.question)); break;
            case "stop": reject(new WorkflowStopSignal(message.reason)); break;
            case "result": resolve(message.output); break;
            case "error": reject(new Error(message.message)); break;
          }
        } catch (error) {
          reject(error);
        }
      });
      if (worker.pid) worker.send(pass);
    });
  } finally {
    lifetime.abort();
    if (!stopJob?.() && worker.exitCode === null && worker.signalCode === null) {
      killProcessTree(worker.pid, "SIGKILL");
    }
    await Promise.allSettled([closed, ...operations]);
  }
}
