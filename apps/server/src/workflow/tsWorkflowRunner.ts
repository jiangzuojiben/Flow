import * as nodeModule from "node:module";
import { createRequire } from "node:module";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import type {
  AgentProviderId,
  PermissionPolicy,
  WorkflowNodeKind,
  WorkflowNodeRunState,
} from "@flow/shared";

const workflowRequire = createRequire(import.meta.url);

function compileWorkflowFactory(jsCode: string) {
  return vm.compileFunction(jsCode, ["Flow", "T3", "require"], {
    filename: "flow-workflow.ts",
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
}

export interface WorkflowQuestion {
  title: string;
  question?: string;
  choices: Array<string | { id?: string; value?: string; label?: string; description?: string; recommended?: boolean }>;
  evidence?: string;
}

export class SuspendForGateSignal extends Error {
  readonly node: WorkflowNodeRunState;
  readonly question: WorkflowQuestion;

  constructor(node: WorkflowNodeRunState, question: WorkflowQuestion) {
    super(`Suspended on decision gate "${node.nodeId}"`);
    this.node = node;
    this.question = question;
  }
}

export class WorkflowStopSignal extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export interface RegisteredTsWorkflow {
  name: string;
  version: number;
  description?: string;
  body: (input: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface TsWorkflowRuntimeCallbacks {
  getJournal: (stepKey: string) => { status: string; output: unknown } | undefined;
  saveJournal: (stepKey: string, status: string, output?: unknown) => void;
  upsertRunNode: (node: WorkflowNodeRunState) => void;
  setTitle: (title: string) => void;
  runShell: (stepKey: string, command: string) => Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }>;
  runAgent: (
    stepKey: string,
    opts: {
      provider?: AgentProviderId;
      policy?: PermissionPolicy;
      prompt: string;
      isolatedWorktree?: boolean;
      model?: string;
    }
  ) => Promise<{ outputText: string; worktreeId: string }>;
}

function stripTsToJs(source: string): string {
  const stripper = (nodeModule as unknown as {
    stripTypeScriptTypes?: (code: string, opts?: { mode?: "strip" | "transform" }) => string;
  }).stripTypeScriptTypes;

  const stripped = stripper ? stripper(source, { mode: "strip" }) : source;
  // Support both `export default workflow(...)` and bare top-level `workflow(...)` (T3 Code style)
  return stripped.replace(/\bexport\s+default\s+/g, "return ");
}

function createFlowDslSurface(
  onRegister: (def: RegisteredTsWorkflow) => void,
  runtime?: TsWorkflowRuntimeCallbacks
) {
  let prevDeps: string[] = [];
  const usedNames = new Set<string>();

  const claimName = (name: string) => {
    if (usedNames.has(name)) {
      throw new Error(`Duplicate workflow step name "${name}". Every named primitive must be unique.`);
    }
    usedNames.add(name);
  };

  const formatPreview = (val: unknown): string => {
    if (val === undefined || val === null) return "";
    const str = typeof val === "string" ? val : JSON.stringify(val);
    return str.length > 320 ? str.slice(0, 320) + "…" : str;
  };

  const executePrimitive = async <T>(
    name: string,
    kind: WorkflowNodeKind,
    titleText: string,
    explicitDeps: string[] | undefined,
    runner: () => Promise<T>
  ): Promise<T> => {
    if (!runtime) {
      throw new Error("Workflow primitive cannot be invoked during definition loading.");
    }
    claimName(name);
    const deps = explicitDeps ?? [...prevDeps];

    const cached = runtime.getJournal(name);
    if (cached && cached.status === "completed") {
      runtime.upsertRunNode({
        nodeId: name,
        title: titleText,
        kind,
        dependsOn: deps,
        status: "completed",
        output: cached.output,
        outputPreview: formatPreview(cached.output),
      });
      prevDeps = [name];
      return cached.output as T;
    }

    const startedAt = new Date().toISOString();
    runtime.upsertRunNode({
      nodeId: name,
      title: titleText,
      kind,
      dependsOn: deps,
      status: "running",
      startedAt,
    });

    try {
      const value = await runner();
      runtime.saveJournal(name, "completed", value);
      runtime.upsertRunNode({
        nodeId: name,
        title: titleText,
        kind,
        dependsOn: deps,
        status: "completed",
        output: value,
        outputPreview: formatPreview(value),
        startedAt,
        completedAt: new Date().toISOString(),
      });
      prevDeps = [name];
      return value;
    } catch (err) {
      if (err instanceof SuspendForGateSignal || err instanceof WorkflowStopSignal) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      runtime.upsertRunNode({
        nodeId: name,
        title: titleText,
        kind,
        dependsOn: deps,
        status: "failed",
        error: message,
        startedAt,
        completedAt: new Date().toISOString(),
      });
      throw err;
    }
  };

  const dsl = {
    workflow(
      name: string,
      optionsOrBody:
        | { version?: number; description?: string }
        | ((input: Record<string, unknown>) => Promise<unknown> | unknown),
      maybeBody?: (input: Record<string, unknown>) => Promise<unknown> | unknown
    ): RegisteredTsWorkflow {
      const hasOpts = typeof optionsOrBody === "object" && optionsOrBody !== null;
      const body = hasOpts ? maybeBody : optionsOrBody;
      if (typeof body !== "function") {
        throw new Error(`workflow("${name}") requires an async body function.`);
      }
      const def: RegisteredTsWorkflow = {
        name,
        version: hasOpts ? optionsOrBody.version ?? 1 : 1,
        description: hasOpts ? optionsOrBody.description : undefined,
        body,
      };
      onRegister(def);
      return def;
    },

    title(text: string): void {
      runtime?.setTitle(text);
    },

    stop(reason: string): never {
      throw new WorkflowStopSignal(reason);
    },

    async step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
      return executePrimitive(name, "code_step", name, undefined, async () => await fn());
    },

    async shell(
      name: string,
      opts: string | { command: string; title?: string }
    ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
      const cmd = typeof opts === "string" ? opts : opts.command;
      const label = typeof opts === "string" ? `Shell: ${name}` : opts.title || `Shell: ${name}`;
      return executePrimitive(name, "shell_verify", label, undefined, () =>
        runtime!.runShell(name, cmd)
      );
    },

    async agent(
      name: string,
      opts: {
        title?: string;
        provider?: AgentProviderId;
        policy?: PermissionPolicy;
        prompt?: string;
        brief?: string;
        isolatedWorktree?: boolean;
        model?: string;
      }
    ): Promise<{ outputText: string; worktreeId: string }> {
      const prompt = opts.prompt ?? opts.brief ?? "";
      const label = opts.title || `Agent: ${name} (${opts.provider ?? "mock"})`;
      return executePrimitive(name, "agent_task", label, undefined, () =>
        runtime!.runAgent(name, {
          provider: opts.provider,
          policy: opts.policy,
          prompt,
          isolatedWorktree: opts.isolatedWorktree,
          model: opts.model,
        })
      );
    },

    async ask(
      name: string,
      opts: WorkflowQuestion
    ): Promise<{ optionId: string; choice: string; note?: string; resolvedAt: string }> {
      if (!runtime) {
        throw new Error("ask() cannot be invoked during definition loading.");
      }
      claimName(name);
      const deps = [...prevDeps];

      const cached = runtime.getJournal(name);
      if (cached && cached.status === "completed") {
        const res = cached.output as { optionId: string; note?: string; resolvedAt: string };
        runtime.upsertRunNode({
          nodeId: name,
          title: opts.title,
          kind: "decision_gate",
          dependsOn: deps,
          status: "completed",
          output: res,
          outputPreview: `Chosen: ${res.optionId}`,
        });
        prevDeps = [name];
        return { ...res, choice: res.optionId };
      }

      if (!opts.choices?.length) throw new Error("决定步骤需要至少一个选项。");
      throw new SuspendForGateSignal({
        nodeId: name,
        title: opts.title,
        kind: "decision_gate",
        dependsOn: deps,
        status: "waiting_gate",
        outputPreview: `Waiting for decision in Needs You (${opts.choices.length} choices)`,
        startedAt: new Date().toISOString(),
      }, opts);
    },

    async parallel<T extends Record<string, () => Promise<unknown>>>(
      branches: T
    ): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
      const baseDeps = [...prevDeps];
      const entries = Object.entries(branches);
      const branchKeys: string[] = [];
      const out: Record<string, unknown> = {};

      await Promise.all(
        entries.map(async ([branchKey, fn]) => {
          // Run each branch with the shared fan-out baseDeps
          const savedPrev = prevDeps;
          prevDeps = [...baseDeps];
          try {
            out[branchKey] = await executePrimitive(
              branchKey,
              "code_step",
              branchKey,
              baseDeps,
              async () => await fn()
            );
            branchKeys.push(branchKey);
          } finally {
            prevDeps = savedPrev;
          }
        })
      );

      prevDeps = branchKeys;
      return out as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
    },
  };

  return dsl;
}

export function validateTsWorkflowSource(source: string): {
  ok: boolean;
  definition?: RegisteredTsWorkflow;
  error?: string;
} {
  try {
    const jsCode = stripTsToJs(source);
    let registered: RegisteredTsWorkflow | undefined;
    const dsl = createFlowDslSurface((def) => {
      registered = def;
    });
    const factory = compileWorkflowFactory(jsCode);
    const returned = factory(dsl, dsl, workflowRequire) as RegisteredTsWorkflow | undefined;
    const def = registered ?? returned;
    if (!def || typeof def.body !== "function") {
      return {
        ok: false,
        error: 'TypeScript workflow must call Flow.workflow("name", async (input) => { ... })',
      };
    }
    return { ok: true, definition: def };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function executePass(
  source: string,
  input: Record<string, unknown>,
  runtime: TsWorkflowRuntimeCallbacks
): Promise<unknown> {
  const jsCode = stripTsToJs(source);
  let registered: RegisteredTsWorkflow | undefined;
  const dsl = createFlowDslSurface((def) => {
    registered = def;
  }, runtime);

  const factory = compileWorkflowFactory(jsCode);
  const returned = factory(dsl, dsl, workflowRequire) as RegisteredTsWorkflow | undefined;
  const def = registered ?? returned;
  if (!def || typeof def.body !== "function") {
    throw new Error('Workflow script did not register a workflow("name", ...) definition.');
  }
  return await def.body(input);
}

export const workflowRunnerPath = fileURLToPath(import.meta.url);
export interface WorkflowPass {
  type: "flow.workflow.pass";
  source: string;
  input: Record<string, unknown>;
  journal: Record<string, { status: string; output: unknown }>;
}

type Operation =
  | { type: "shell"; args: Parameters<TsWorkflowRuntimeCallbacks["runShell"]> }
  | { type: "agent"; args: Parameters<TsWorkflowRuntimeCallbacks["runAgent"]> };
export type WorkflowMessage =
  | (Operation & { id: number })
  | { type: "node"; node: WorkflowNodeRunState }
  | { type: "title"; title: string }
  | { type: "journal"; args: Parameters<TsWorkflowRuntimeCallbacks["saveJournal"]> }
  | { type: "gate"; node: WorkflowNodeRunState; question: WorkflowQuestion }
  | { type: "stop"; reason: string }
  | { type: "result"; output: unknown }
  | { type: "error"; message: string };

// Only the script and its directly spawned children live here. SQLite,
// Flow.shell and agent processes remain owned by the server across passes.
async function executeChild(pass: WorkflowPass) {
  const send = (message: WorkflowMessage) => process.send!(message);
  let nextId = 0;
  const requests = new Map<number, (reply: { output?: unknown; error?: string }) => void>();
  process.on("message", (reply: { id: number; output?: unknown; error?: string }) => {
    requests.get(reply.id)?.(reply);
    requests.delete(reply.id);
  });
  function request<T>(operation: Operation) {
    return new Promise<T>((resolve, reject) => {
      const id = ++nextId;
      requests.set(id, reply => reply.error === undefined ? resolve(reply.output as T) : reject(new Error(reply.error)));
      send({ ...operation, id });
    });
  }
  try {
    const output = await executePass(pass.source, pass.input, {
      getJournal: name => Object.hasOwn(pass.journal, name) ? pass.journal[name] : undefined,
      saveJournal: (...args) => send({ type: "journal", args }),
      upsertRunNode: node => send({ type: "node", node }),
      setTitle: title => send({ type: "title", title }),
      runShell: (...args) => request({ type: "shell", args }),
      runAgent: (...args) => request({ type: "agent", args }),
    });
    send({ type: "result", output });
  } catch (error) {
    if (error instanceof SuspendForGateSignal) send({ type: "gate", node: error.node, question: error.question });
    else if (error instanceof WorkflowStopSignal) send({ type: "stop", reason: error.reason });
    else send({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

if (process.argv[1] === workflowRunnerPath && process.send) {
  process.once("message", (pass: WorkflowPass) => {
    if (pass.type === "flow.workflow.pass") void executeChild(pass);
  });
}
