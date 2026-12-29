import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isAgentId, skillDirectory } from "@flow/shared";
import type { Args } from "./args.js";
import { check, CliError } from "./errors.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// Keep ownership information in the single shipped Markdown file. A later
// build can tell a previous release from a user's edited or unrelated copy.
export function skillFile(markdown: string, version: string) {
  const text = markdown.trimEnd() + "\n";
  return text + "\n<!-- flow-cli " + version + " " + digest(text) + " -->\n";
}

function managed(text: string) {
  const mark = /\n<!-- flow-cli [\w.+-]+ ([a-f0-9]{64}) -->\n$/.exec(text);
  return mark && digest(text.slice(0, mark.index)) === mark[1];
}

function inspect(root: string, folder: string, create = false) {
  let dir = root;
  for (const part of [...folder.split("/"), "flow-cli"]) {
    dir = join(dir, part);
    let item = lstatSync(dir, { throwIfNoEntry: false });
    if (create && !item) {
      mkdirSync(dir);
      item = lstatSync(dir);
    }
    if (item && (!item.isDirectory() || item.isSymbolicLink()))
      throw new CliError("skill_conflict", "技能目录存在链接或同名文件，已保留 " + dir);
  }
  const file = join(dir, "SKILL.md");
  const item = lstatSync(file, { throwIfNoEntry: false });
  if (!item) return { file, before: undefined };
  if (!item.isFile() || item.isSymbolicLink() || item.nlink > 1 || item.size > 1024 * 1024)
    throw new CliError("skill_conflict", "无法安全识别已有文件，已保留 " + file);
  return { file, before: readFileSync(file, "utf8").replaceAll("\r\n", "\n") };
}

export function manageSkill(args: Args, markdown: string, version: string) {
  check(!args.has("skill") || args.require("skill") === "flow-cli", "内置技能为 flow-cli。");
  check(!args.bool("all") || !args.has("skill"), "--all 和 --skill 只能选一个。");
  const local = args.bool("local");
  const root = realpathSync.native(local ? process.cwd() : homedir());
  const targets = (args.optional("agent") ?? "universal").split(",").map(id => id.trim());
  const folders = new Set(targets.map(id => {
    check(id === "universal" || isAgentId(id), "未知智能体 " + id);
    const folder = skillDirectory(id, local);
    check(folder, "该智能体没有技能目录 " + id);
    return folder;
  }));
  const content = skillFile(markdown, version);
  const operation = args.path.split(" ")[1];
  const plan = [...folders].map(folder => {
    const { file, before } = inspect(root, folder);
    const action = before === undefined ? operation === "install" ? "create" : "missing" :
      !managed(before) ? "conflict" : operation === "uninstall" ? "remove" : before === content ? "current" : "update";
    return { folder, file, action, before };
  });
  const dryRun = args.bool("dry-run");
  const result = { skill: "flow-cli", version, local, dryRun,
    files: plan.map(({ file, action }) => ({ file, action })), changed: 0 };
  if (dryRun) return result;
  if (plan.some(p => p.action === "conflict"))
    throw new CliError("skill_conflict", "已有技能经过编辑或来自其他来源，已保留。请检查 --dry-run。", result);
  const changes = plan.filter(p => ["create", "update", "remove"].includes(p.action));
  if (changes.length && !args.bool("yes"))
    throw new CliError("confirmation_required", "修改技能文件需要 --yes。可先使用 --dry-run。", result);
  for (const { folder, file, before, action } of changes) {
    const dir = dirname(file);
    try {
      if (inspect(root, folder, action === "create").before !== before)
        throw new Error("技能文件已发生变化。");
      if (action === "remove") {
        unlinkSync(file);
        try { rmdirSync(dir); } catch { /* Keep any additional files and directories. */ }
      } else if (action === "create") {
        writeFileSync(file, content, { flag: "wx" });
      } else {
        const temp = join(dir, ".flow-" + randomUUID());
        writeFileSync(temp, content, { flag: "wx" });
        try {
          if (inspect(root, folder).before !== before) throw new Error("技能文件已发生变化。");
          renameSync(temp, file);
        } finally {
          try { unlinkSync(temp); } catch { /* Already published. */ }
        }
      }
      result.changed++;
    } catch (error) {
      throw new CliError("skill_change_failed", "更新失败 " + file + " · " + String(error), result);
    }
  }
  return result;
}
