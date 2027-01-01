import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  isAgentId, type FlowConfigFile, type ProjectConfig, type RoleBotRecord,
  assertWorkflowGraph, type WorkflowGraph, type WorkflowDefinitionRecord, type WorkflowNodeDef,
} from "@flow/shared";

export const MAX_FLOW_FILE_BYTES = 256 * 1024;
export const MAX_FLOW_FILES = 100;
const MAX_DIRECTORY_ENTRIES = 1024;

type BotMirror = Pick<RoleBotRecord, "name" | "role" | "providerId" | "model" | "effort" | "policy" | "systemPrompt" | "memoryRules">;
type DagMirror = Pick<WorkflowDefinitionRecord, "name" | "description" | "version" | "nodes">;
type GraphMirror = Omit<DagMirror, "nodes"> & { graph: WorkflowGraph };
export type FlowDocument =
  | { kind: "project"; config: ProjectConfig }
  | { kind: "bot"; bot: BotMirror }
  | { kind: "workflow"; workflow: ({ kind: "json_dag" } & DagMirror) | ({ kind: "graph_v2" } & GraphMirror)
      | { kind: "ts_code"; tsSource: string } };
export type FlowFile = FlowDocument & Pick<FlowConfigFile, "relativePath" | "contentHash">;

export class FlowFileConflict extends Error {
  constructor() { super("配置文件已存在或已在外部变更，请重新扫描。"); }
}

function check(ok: unknown, message = "无效的 .flow 配置"): asserts ok {
  if (!ok) throw new Error(message);
}

// Inspect individual values before JSON escaping. Never include the value in diagnostics.
const sensitiveField = /api[-_]?key|access[-_]?key|private[-_]?key|credential|secret|password|passwd|token|authorization|^(?:auth|env|envVars|environment|privateEnvironment)$/i;
const token = /(?:^|[^\p{L}\p{N}])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{8,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/iu;
const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|\bbearer\s+[\w+./=-]{4,}|\bbasic\s+[\w+/=]{16,}|:\/\/[^\s/@]+@/i;
const assignment = /(?:api[ _-]?key|access[ _-]?key(?:_id)?|private[ _-]?key|secret(?:[ _-]?key)?|token|password|passwd|authorization|credentials?|database_url|密钥|令牌|密码|(?:^|\W)env(?:ironment)?)["']?\s*[:：=]/i;
const sensitiveFlag = /--(?:api[-_]?key|[\w-]{0,48}token|password|secret)\s+\S/i;
const sensitiveEnv = /(?:process\.env(?:\.|\[['"]?)|\$env:|[$%]\{?)[\w-]*(?:key|secret|token|password|passwd|credential|database_url)/i;
const privatePath = /\b[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|file:\/\/\/|(?:^|[\s"'\x60=(：:])\/(?:users|home|root|private|tmp|var|etc|mnt|opt|volumes|srv|workspace|data)(?:\/|\b)/i;
const sensitiveText = [token, credential, assignment, sensitiveFlag, sensitiveEnv, privatePath];

function text(value: unknown): string {
  check(typeof value === "string" && !value.includes("\0") && value.length <= MAX_FLOW_FILE_BYTES);
  check(!sensitiveText.some(pattern => pattern.test(value)), "配置包含凭据、敏感环境变量或本机路径，无法共享。");
  return value;
}

// Validate before replacing punctuation, which can erase credential and path delimiters.
export function flowFileStem(name: string, ext: string, fallback: "bot" | "workflow") {
  let stem = text(name).normalize("NFC").toLowerCase();
  if (stem.endsWith(ext)) stem = stem.slice(0, -ext.length);
  stem = Array.from(stem.replace(/[^\p{L}\p{N}\p{M}._-]+/gu, "-")).slice(0, 55).join("").replace(/^[-.]+|[-.]+$/g, "");
  return !stem || reservedName(stem) ? fallback : stem;
}

function reservedName(stem: string) {
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(stem.normalize("NFKC"));
}

function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(!Object.keys(value).some(key => sensitiveField.test(key)), "配置包含敏感字段，无法共享。");
  return value as Record<string, unknown>;
}

function strings(value: unknown) {
  check(Array.isArray(value));
  return value.map(text);
}

function choice<const T extends string>(value: unknown, ...allowed: T[]): T {
  check(allowed.includes(value as T));
  return value as T;
}

function provider(value: unknown) {
  check(isAgentId(value));
  return value;
}

function policy(value: unknown) {
  return choice(value, "plan_readonly", "worktree_write");
}

function projectConfig(value: unknown): ProjectConfig {
  const p = object(value);
  return {
    memoryRules: p.memoryRules === undefined ? undefined : strings(p.memoryRules),
    defaultVerifyCommand: p.defaultVerifyCommand === undefined ? undefined : text(p.defaultVerifyCommand),
    visualVerifyCommand: p.visualVerifyCommand === undefined ? undefined : text(p.visualVerifyCommand),
    worktreeSetup: p.worktreeSetup === undefined ? undefined : { commands: strings(object(p.worktreeSetup).commands) },
  };
}

function botMirror(value: unknown): BotMirror {
  const b = object(value);
  return {
    name: text(b.name),
    role: choice(b.role, "coordinator", "architect", "implementer", "reviewer", "qa", "custom"),
    providerId: provider(b.providerId),
    model: b.model === undefined ? undefined : text(b.model),
    effort: b.effort === undefined ? undefined : text(b.effort),
    policy: policy(b.policy),
    systemPrompt: text(b.systemPrompt),
    memoryRules: strings(b.memoryRules),
  };
}

// Legacy mirrors wrote node keys in database order. Preserve that byte order
// when computing the previous revision, using only the checked values.
function inSourceOrder<T extends object>(source: Record<string, unknown>, checked: T): T {
  const keys = Object.keys(source).filter(key => Object.hasOwn(checked, key));
  return Object.fromEntries(keys.map(key => [key, checked[key as keyof T]])) as T;
}

function nodeMirror(value: unknown): WorkflowNodeDef {
  const node = object(value);
  const c = object(node.config);
  const config: WorkflowNodeDef["config"] = {};
  if (c.providerId !== undefined) config.providerId = provider(c.providerId);
  if (c.policy !== undefined) config.policy = policy(c.policy);
  for (const key of ["prompt", "command", "question", "description"] as const) {
    if (c[key] !== undefined) config[key] = text(c[key]);
  }
  for (const key of ["choices", "targetFiles"] as const) {
    if (c[key] !== undefined) config[key] = strings(c[key]);
  }
  let position;
  if (node.position !== undefined) {
    const point = object(node.position);
    const { x, y } = point;
    check(typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y));
    position = inSourceOrder(point, { x, y });
  }
  return inSourceOrder<WorkflowNodeDef>(node, {
    id: text(node.id), title: text(node.title),
    kind: choice(node.kind, "agent_task", "shell_verify", "decision_gate", "team_round", "code_step"),
    dependsOn: strings(node.dependsOn),
    worktreeStrategy: node.worktreeStrategy === undefined ? undefined : choice(node.worktreeStrategy, "inherit", "isolated_child"),
    position, config: inSourceOrder(c, config),
  });
}

function dagMirror(value: unknown): DagMirror {
  const d = object(value);
  check(Array.isArray(d.nodes) && typeof d.version === "number" && Number.isSafeInteger(d.version) && d.version > 0);
  return { name: text(d.name), description: text(d.description ?? ""), version: d.version, nodes: d.nodes.map(nodeMirror) };
}

function graphMirror(value: unknown): GraphMirror {
  const d = object(value);
  check(typeof d.version === "number" && Number.isSafeInteger(d.version) && d.version > 0);
  assertWorkflowGraph(d.graph);
  // Apply the same secret and local-path restrictions to all extension parameters and labels.
  function inspect(v: unknown) {
    if (typeof v === "string") text(v);
    else if (Array.isArray(v)) v.forEach(inspect);
    else if (v && typeof v === "object") Object.values(object(v)).forEach(inspect);
  }
  inspect(d.graph);
  return { name: text(d.name), description: text(d.description ?? ""), version: d.version, graph: d.graph };
}

function serialize(document: FlowDocument) {
  if (document.kind === "workflow" && document.workflow.kind === "ts_code") return text(document.workflow.tsSource);
  if (document.kind === "workflow" && document.workflow.kind === "graph_v2") {
    const { graph, ...metadata } = graphMirror(document.workflow);
    return JSON.stringify({ ...metadata, ...graph }, null, 2);
  }
  const data = document.kind === "project" ? projectConfig(document.config)
    : document.kind === "bot" ? botMirror(document.bot) : dagMirror(document.workflow);
  return JSON.stringify(data, null, 2);
}

function hash(contents: string) {
  return createHash("sha256").update(contents).digest("hex");
}

export function flowDocumentHash(document: FlowDocument) {
  return hash(serialize(document));
}

// Require canonical repository paths even on case-insensitive filesystems.
function formatOf(path: string) {
  if (path === ".flow/project.json") return "project";
  if (path !== path.toLowerCase() || path !== path.normalize("NFC")) return;
  const match = /^\.flow\/(bots|workflows)\/([\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_.-]*?)(\.dag\.json|\.flowgraph|\.json|\.ts)$/u.exec(path);
  if (!match || match[2].endsWith(".") || token.test(match[2])) return;
  if (reservedName(match[2])) return;
  if (match[1] === "bots") return match[3].endsWith(".json") ? "bot" : undefined;
  if (match[3] === ".flowgraph") return "graph_v2";
  if (match[3] === ".ts") return "ts_code";
  if (match[3] === ".dag.json") return "json_dag";
}

function directory(root: string, relative: string, create = false) {
  const base = resolve(root);
  check(lstatSync(base).isDirectory(), "项目目录无效");
  let dir = realpathSync.native(base);
  for (const part of relative.split("/")) {
    dir = join(dir, part);
    let info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return;
      mkdirSync(dir);
      info = lstatSync(dir);
    }
    check(info.isDirectory() && !info.isSymbolicLink() && realpathSync.native(dir) === dir, "配置目录不安全");
  }
  return dir;
}

/** Only enumerate the three known directories. Bound unrelated entries too. */
export function listFlowFiles(root: string) {
  const paths: string[] = [];
  const skipped: string[] = [];
  let truncated = false;
  for (const relative of [".flow", ".flow/bots", ".flow/workflows"]) {
    try {
      const dir = directory(root, relative);
      if (!dir) continue;
      const entries = opendirSync(dir);
      try {
        let visited = 0;
        for (let entry; (entry = entries.readSync());) {
          if (++visited > MAX_DIRECTORY_ENTRIES) { truncated = true; break; }
          const path = relative + "/" + entry.name;
          if (!formatOf(path)) continue;
          if (paths.length === MAX_FLOW_FILES) { truncated = true; break; }
          paths.push(path);
        }
      } finally { entries.closeSync(); }
    } catch {
      skipped.push(relative);
    }
  }
  return { paths: paths.sort(), skipped, truncated };
}

function regular(info: Stats) {
  check(info.isFile() && info.nlink === 1 && info.size <= MAX_FLOW_FILE_BYTES, "配置文件不安全或过大");
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function readContents(path: string) {
  const before = lstatSync(path);
  regular(before);
  check(realpathSync.native(path) === path, "配置文件路径不安全");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    regular(info);
    check(sameFile(before, info));
    // Bound the read even if another process grows the file after stat.
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new FlowFileConflict();
      offset += count;
    }
    const after = lstatSync(path);
    regular(after);
    if (!sameFile(info, after) || info.size !== after.size || info.ctimeMs !== after.ctimeMs) throw new FlowFileConflict();
    check(isUtf8(bytes) && !bytes.includes(0), "配置文件必须是 UTF-8 文本");
    return bytes.toString("utf8");
  } finally { closeSync(fd); }
}

export function readFlowFile(root: string, relativePath: string): FlowFile {
  const format = formatOf(relativePath);
  check(format);
  const dir = directory(root, dirname(relativePath));
  check(dir);
  const contents = readContents(join(dir, basename(relativePath)));
  const meta = { relativePath, contentHash: hash(contents) };
  if (format === "ts_code") {
    return { ...meta, kind: "workflow", workflow: { kind: format, tsSource: text(contents) } };
  }
  let data: unknown;
  try { data = JSON.parse(contents.replace(/^\uFEFF/, "")); }
  catch { throw new Error("无效的配置 JSON"); }
  if (format === "project") return { ...meta, kind: format, config: projectConfig(data) };
  if (format === "bot") return { ...meta, kind: format, bot: botMirror(data) };
  if (format === "graph_v2") {
    const { name, description, version, ...graph } = object(data);
    return { ...meta, kind: "workflow", workflow: { kind: format, ...graphMirror({ name, description, version, graph }) } };
  }
  return { ...meta, kind: "workflow", workflow: { kind: format, ...dagMirror(data) } };
}

function verifyRevision(path: string, expectedHash: string) {
  if (!expectedHash || !lstatSync(path, { throwIfNoEntry: false }) || hash(readContents(path)) !== expectedHash) {
    throw new FlowFileConflict();
  }
}

/** Omitting expectedHash means create only. Never infer permission from on-disk settings. */
export function writeFlowFile(root: string, relativePath: string, document: FlowDocument, expectedHash?: string) {
  const format = formatOf(relativePath);
  check(format && format === (document.kind === "workflow" ? document.workflow.kind : document.kind));
  const contents = serialize(document);
  check(Buffer.byteLength(contents) <= MAX_FLOW_FILE_BYTES, "配置文件过大");
  const create = expectedHash === undefined;
  const parent = dirname(relativePath);
  const dir = directory(root, parent, create);
  if (!dir) throw new FlowFileConflict();
  const path = join(dir, basename(relativePath));
  if (create) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new FlowFileConflict();
    const list = listFlowFiles(root);
    check(!list.truncated && list.paths.length < MAX_FLOW_FILES, "配置文件数量超过限制");
    check(directory(root, parent) === dir);
  }
  const temp = join(dir, ".flow-" + randomUUID() + ".tmp");
  const fd = openSync(temp, "wx", 0o600);
  let original: Stats | undefined;
  try {
    try {
      original = fstatSync(fd);
      regular(original);
      writeFileSync(fd, contents);
    }
    finally { closeSync(fd); }
    check(directory(root, parent) === dir);
    const staged = lstatSync(temp);
    regular(staged);
    check(sameFile(original, staged) && staged.size === Buffer.byteLength(contents));
    if (create) {
      // Publish the complete file atomically without replacing a racing creator.
      try { linkSync(temp, path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FlowFileConflict();
        throw error;
      }
    } else {
      verifyRevision(path, expectedHash);
      renameSync(temp, path);
      original = undefined;
    }
    return { relativePath, contentHash: hash(contents) };
  } finally {
    if (original && directory(root, parent) === dir) {
      const remaining = lstatSync(temp, { throwIfNoEntry: false });
      if (remaining && sameFile(original, remaining)) unlinkSync(temp);
    }
  }
}

export function deleteFlowFile(root: string, relativePath: string, expectedHash: string) {
  check(formatOf(relativePath));
  const dir = directory(root, dirname(relativePath));
  if (!dir) throw new FlowFileConflict();
  const path = join(dir, basename(relativePath));
  verifyRevision(path, expectedHash);
  unlinkSync(path);
}
