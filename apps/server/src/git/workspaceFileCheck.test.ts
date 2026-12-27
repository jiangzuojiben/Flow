import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createFlowServer } from "../server.js";

it("checks content versions without saving, including equal-length writes and workspace boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-disk-check-"));
  const project = join(root, "project");
  mkdirSync(project);
  const server = await createFlowServer({ dataDir: join(root, "runtime"), port: 0 });
  try {
    const run = server.executeCommand;
    const { mainWorktree } = await run({ type: "project.import", repoPath: project });
    const worktreeId = mainWorktree.id;
    const path = "任务.md";
    const full = join(project, path);
    writeFileSync(full, "first\r\n");
    const { file } = await run({ type: "files.read", worktreeId, path });
    const check = (name = path) => run({ type: "files.check", worktreeId, path: name, version: file.version });
    expect(await check()).toEqual({ file: null });
    writeFileSync(full, "other\r\n");
    const { file: latest } = await check();
    expect(latest?.text).toBe("other\r\n");
    expect(latest?.version).not.toBe(file.version);
    writeFileSync(full, "third\r\n");
    await expect(run({ type: "files.save", worktreeId, file: { ...latest!, text: "mine\n" } }))
      .rejects.toThrow(/对照/);
    expect(readFileSync(full, "utf8")).toBe("third\r\n");
    await expect(check("../outside")).rejects.toThrow();
    await expect(check(".git/config")).rejects.toThrow();
    symlinkSync(root, join(project, "link"), "junction");
    await expect(check("link/project/" + path)).rejects.toThrow(/符号链接/);
    linkSync(full, join(project, "alias"));
    await expect(check()).rejects.toThrow(/常规文件/);
    writeFileSync(join(project, "binary"), Buffer.of(1, 0));
    await expect(check("binary")).rejects.toThrow(/二进制/);
    writeFileSync(join(project, "large"), Buffer.alloc(1_048_577));
    await expect(check("large")).rejects.toThrow(/过大/);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
