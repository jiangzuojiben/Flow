import { lstat, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, toNamespacedPath } from "node:path";
import { workspaceParts, workspacePath } from "./workspacePath.js";

const conflict = "同名文件或目录已存在，请换一个名称。";

export async function createDirectory(root: string, name: string) {
  const path = name.trim().replaceAll("\\", "/");
  try {
    const full = await workspacePath(root, path, { createParents: true });
    await mkdir(full);
    return { path };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error(conflict);
    if (code) throw new Error("无法创建目录，请检查名称和上级目录的权限。");
    throw error;
  }
}

// fs.rename can overwrite a target created between lstat and rename. Use the
// platform's no-replace operation for both regular files and directories.
function loadMove() {
  const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
  if (process.platform === "win32") {
    const move = koffi.load("kernel32.dll").func("int __stdcall MoveFileExW(str16, str16, uint32_t)");
    return (from: string, to: string) => Boolean(move(toNamespacedPath(from), toNamespacedPath(to), 0));
  }
  if (process.platform === "linux") {
    const rename = koffi.load(null).func("int renameat2(int, str, int, str, uint32_t)");
    const AT_FDCWD = -100, RENAME_NOREPLACE = 1;
    return (from: string, to: string) => rename(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE) === 0;
  }
  if (process.platform === "darwin") {
    const rename = koffi.load(null).func("int renamex_np(str, str, uint32_t)");
    const RENAME_EXCL = 4;
    return (from: string, to: string) => rename(from, to, RENAME_EXCL) === 0;
  }
  throw new Error("当前系统不支持安全重命名。");
}

let move: ReturnType<typeof loadMove> | undefined;

export async function renameEntry(root: string, source: string, name: string, directory: boolean) {
  if (typeof name !== "string" || !name.trim() || name !== name.trim() || workspaceParts(name).length !== 1) {
    throw new Error("请只输入新名称，不能包含路径。");
  }
  const from = source.replaceAll("\\", "/");
  const path = from.slice(0, from.lastIndexOf("/") + 1) + name;
  try {
    const full = await workspacePath(root, from);
    const stat = await lstat(full);
    if (stat.isDirectory() !== directory || !directory && (!stat.isFile() || stat.nlink > 1)) {
      throw new Error("只能重命名工作区中的常规文件或目录，请刷新后重试。");
    }
    const target = join(dirname(full), name);
    const exists = () => lstat(target).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (await exists()) throw new Error(conflict);
    move ??= loadMove();
    if (!move(full, target)) {
      if (await exists()) throw new Error(conflict);
      throw new Error("无法重命名，请检查权限或文件是否被占用。");
    }
    return { from, path, directory };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error("原文件或目录已不存在，请刷新后重试。");
    if (code) throw new Error("无法重命名，请检查名称和目录权限。");
    throw error;
  }
}
