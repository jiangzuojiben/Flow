import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export function workspaceParts(path: string) {
  const parts = path.split(/[\\/]/);
  if (isAbsolute(path) || path.includes(":") || parts.some(p =>
    !p || p === "." || p === ".." || /^\.git[. ]*$/i.test(p) || p.includes("\0") ||
    (process.platform === "win32" && (/[. ]$|[<>"|?*\x00-\x1f]/.test(p) ||
      /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(p))))) {
    throw new Error("文件路径必须在当前工作区内，且不能包含保留名称。");
  }
  return parts;
}

// Validate the whole request before creating anything. Never use recursive mkdir
// across an unchecked parent: a junction can point outside the workspace.
export async function workspacePath(root: string, path: string, create?: { createParents: boolean }) {
  const parts = workspaceParts(path);
  const leaf = create ? parts.pop() : undefined;
  const base = await realpath(root);
  let full = base;
  for (const [index, part] of parts.entries()) {
    full = join(full, part);
    if (create?.createParents) {
      await mkdir(full).catch(error => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) throw new Error("无法操作符号链接或目录联接。");
    if (create && !stat.isDirectory()) throw new Error("上级路径必须是工作区内的目录。");
    if (create?.createParents || index === parts.length - 1) {
      full = await realpath(full);
      const inside = relative(base, full);
      if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside) ||
          inside.split(sep).some(p => /^\.git$/i.test(p))) {
        throw new Error("文件路径必须在当前工作区内");
      }
    }
  }
  return leaf ? join(full, leaf) : full;
}
