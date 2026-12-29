import { readFileSync } from "node:fs";
import { aliases, globals, registry, rpcSpec, type Kind, type Spec } from "./specs.js";
import { isMethod } from "./contract.js";
import { check, CliError, jsonValue, usage } from "./errors.js";

const short: Record<string, string> = { "-h": "--help", "-v": "--version", "-V": "--version", "-j": "--json" };
const samePosition: Record<string, string[]> = {
  id: ["session"], terminal: ["id", "terminal-id"], session: ["session-id"], project: ["repo"], prompt: ["text", "prompt-file", "stdin"],
  text: ["text-file", "stdin"], "request-id": ["id"], title: ["name"],
};

function convert(value: string, kind: Kind, name: string) {
  if (kind === "json") return jsonValue(value, "--" + name);
  if (kind === "boolean") {
    check(value === "true" || value === "false", "--" + name + " 只支持 true 或 false。");
    return value === "true";
  }
  if (kind === "number") {
    check(value.trim() && Number.isFinite(Number(value)), "--" + name + " 必须是数字。");
    return Number(value);
  }
  return value;
}

export class Args {
  readonly path: string;
  readonly spec?: Spec;
  readonly flags = new Map<string, unknown>();

  constructor(argv: string[]) {
    const tokens = [...argv];
    const set = (key: string, value: unknown) => {
      check(!this.flags.has(key), "重复的参数 --" + key);
      this.flags.set(key, value);
    };
    const readFlag = (token: string, options: Record<string, Kind>) => {
      const [key, ...rest] = token.slice(2).split("=");
      if (!Object.hasOwn(options, key)) usage("未知选项 --" + key);
      const kind = options[key];
      const value = rest.length ? rest.join("=") : kind === "boolean" ? "true" : tokens.shift();
      if (value === undefined || (!rest.length && value.startsWith("--")))
        usage("--" + key + " 需要一个值。以 -- 开头的值请用 --" + key + "=<值>。");
      set(key, convert(value, kind, key));
    };
    const next = () => Object.hasOwn(short, tokens[0]) ? short[tokens[0]] : tokens[0];
    while (tokens.length && next().startsWith("--") && next() !== "--") {
      const flag = next();
      tokens.shift();
      readFlag(flag, globals);
    }
    if (tokens[0] === "help") { tokens.shift(); this.flags.set("help", true); }
    if (this.bool("version") && !tokens.length) tokens.push("version");
    const parts: string[] = [];
    while (tokens.length && !next().startsWith("-")) {
      let path = [...parts, tokens[0]].join(" ");
      if (Object.hasOwn(aliases, path)) path = aliases[path];
      if (!this.matches(path)) break;
      parts.splice(0, parts.length, ...path.split(" "));
      tokens.shift();
    }
    this.path = parts.join(" ");
    if (this.path === "rpc" && tokens[0] && !tokens[0].startsWith("-")) {
      const method = tokens.shift()!;
      if (!isMethod(method)) throw new CliError("unknown_method", "未知的 Flow 方法 " + method);
      this.spec = rpcSpec(method);
      this.path = this.spec.path;
    } else this.spec = registry.get(this.path);
    const options = { ...globals, ...this.spec?.flags };
    let positional = false, position = 0;
    while (tokens.length) {
      const token = positional ? tokens[0] : next();
      tokens.shift();
      if (!positional && token === "--") { positional = true; continue; }
      if (!positional && token.startsWith("--")) { readFlag(token, options); continue; }
      if (!positional && token.startsWith("-") && token !== "-") usage("未知选项 " + token);
      if (!this.spec) throw new CliError("unknown_command", "未知命令 " + [this.path, token].filter(Boolean).join(" "));
      while (position < this.spec.args.length) {
        const key = this.spec.args[position];
        if (!this.has(key) && !samePosition[key]?.some(alias => this.has(alias))) break;
        position++;
      }
      const name = this.spec.args[position++];
      if (!name) usage("位置参数过多，请查看 flow " + this.path + " --help。");
      set(name, convert(token, this.spec.flags[name] ?? "string", name));
    }
    if (!this.spec) this.flags.set("help", true);
    for (const [alias, canonical] of [["focus", "activate"], ["display-name", "name"], ["interrupt", "ctrl-c"]]) {
      if (this.has(alias) && this.spec?.flags[canonical]) set(canonical, this.flags.get(alias));
    }
    if (this.has("server") && this.has("port")) usage("--server 和 --port 不能同时指定。");
    for (const name of ["server", "data-dir", "worktree", "project", "repo", "session", "terminal", "agent", "id"]) {
      if (this.has(name)) this.require(name);
    }
    if (this.has("port")) this.int("port", 4317, 1, 65535);
    if (this.has("timeout")) {
      check(!this.has("timeout-ms"), "--timeout 和 --timeout-ms 只能选一个。");
      set("timeout-ms", Number(this.flags.get("timeout")) * 1000);
    }
    if (this.has("timeout-ms")) this.int("timeout-ms", 30000, 1, 86400000);
  }

  private matches(path: string) {
    return path === "rpc" || registry.has(path) || [...registry.keys()].some(k => k.startsWith(path + " ")) ||
      Object.keys(aliases).some(k => k.startsWith(path + " "));
  }

  has(key: string) { return this.flags.has(key); }
  bool(key: string) { return this.flags.get(key) === true; }
  optional(...keys: string[]): string | undefined {
    const present = keys.filter(k => this.has(k));
    check(present.length <= 1, "不能同时指定 " + present.map(k => "--" + k).join(" 和 "));
    return this.flags.get(present[0]) as string | undefined;
  }
  require(...keys: string[]) {
    const value = this.optional(...keys);
    check(typeof value === "string" && value.trim(), "缺少 --" + keys[0]);
    return value;
  }
  int(key: string, fallback: number, min: number, max: number) {
    const n = this.flags.get(key) ?? fallback;
    check(typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max,
      "--" + key + " 需要 " + min + " 至 " + max + " 之间的整数。");
    return n;
  }
  text(key: string, alternate?: string) {
    const raw = this.optional(key, ...(alternate ? [alternate] : []));
    const path = this.optional(key + "-file");
    check(Number(raw !== undefined) + Number(path !== undefined) + Number(this.bool("stdin")) <= 1,
      "只能选择一种文本输入方式。");
    return this.bool("stdin") ? readText("-") : path === undefined ? raw : readText(path);
  }
}

export function readText(path: string) {
  check(path !== "-" || !process.stdin.isTTY, "请将文本通过管道传给 Flow。");
  try {
    const text = readFileSync(path === "-" ? 0 : path, "utf8").replace(/^\uFEFF/, "");
    check(Buffer.byteLength(text) <= 12 * 1024 * 1024, "输入超过 12 MB。");
    return text;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("input_unreadable", "无法读取 " + path);
  }
}
