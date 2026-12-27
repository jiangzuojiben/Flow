import { describe, expect, it, vi } from "vitest";
import type { WorkspaceFile } from "@flow/shared";
import { EditorFile, editorFile, readError, type DiskStatus } from "./editorFile";

const file = (version: string, text = version): WorkspaceFile => ({ path: "note.md", version, text });
function setup(disk: WorkspaceFile | undefined = file("A"), initialDraft?: WorkspaceFile) {
  let draft = initialDraft;
  let status: DiskStatus = {};
  const replace = vi.fn();
  const save = vi.fn(async (draft: WorkspaceFile) => file("saved", draft.text));
  const check = vi.fn(async (_version: string): Promise<WorkspaceFile | null> => null);
  const session = new EditorFile({
    draft: () => draft, setDraft: value => { draft = value; },
    check, save, replace, publish: value => { status = value; },
  }, disk);
  return { session, save, replace, check, draft: () => draft, status: () => status };
}

describe("external file changes", () => {
  it("refreshes a clean editor without creating a draft and uses the new revision for edits", async () => {
    const { session, draft, check, replace } = setup();
    check.mockResolvedValueOnce(file("B", "新内容\r\n"));
    await session.run("poll");
    await session.run("poll");
    expect(check.mock.calls).toEqual([["A"], ["B"]]);
    expect(replace).toHaveBeenCalledExactlyOnceWith("新内容\n");
    expect(draft()).toBeUndefined();
    session.edit("我的修改");
    expect(draft()).toEqual(file("B", "我的修改"));
  });

  it("uses the live draft when a poll returns, coalesces checks, and ignores superseded responses", async () => {
    const { session, draft, check, replace, status } = setup();
    check.mockResolvedValueOnce(file("B"));
    const pending = session.run("poll");
    session.edit("local");
    await session.run("poll");
    await pending;
    expect(check).toHaveBeenCalledTimes(1);
    expect(draft()).toEqual(file("A", "local"));
    expect(status().conflict).toEqual(file("B"));
    check.mockResolvedValueOnce(file("stale")).mockResolvedValueOnce(file("C"));
    await Promise.all([session.run("poll"), session.run("compare")]);
    expect(status()).toMatchObject({ comparing: true, conflict: file("C") });
    expect(replace).not.toHaveBeenCalled();
  });

  it("retains the draft's accepted version across tab switches until keep is explicit", async () => {
    const { session, status, draft, check, save } = setup(file("B"), file("A", "local"));
    expect(status().conflict).toEqual(file("B"));
    session.edit("new local");
    await session.run("save");
    expect(status().comparing).toBe(true);
    session.dismiss();
    expect(status().conflict).toEqual(file("B"));
    await session.run("keep", "B");
    expect(draft()).toEqual(file("B", "new local"));
    expect(status().conflict).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    check.mockResolvedValueOnce(file("C"));
    await session.run("save");
    expect(save).not.toHaveBeenCalled();
    expect(status()).toMatchObject({ comparing: true, conflict: file("C") });
    await session.run("keep", "C");
    await session.run("save");
    expect(save).toHaveBeenCalledExactlyOnceWith(file("C", "new local"));
    expect(draft()).toBeUndefined();
  });

  it.each(["keep", "reload"] as const)("never applies %s to an unseen revision", async action => {
    const { session, draft, status, check, replace } = setup(file("B"), file("A", "mine"));
    check.mockResolvedValueOnce(file("C"));
    await session.run(action, "B");
    expect(status()).toMatchObject({ conflict: file("C"), revised: true, comparing: true });
    expect(draft()).toEqual(file("A", "mine"));
    expect(replace).not.toHaveBeenCalled();
    await session.run("reload", "C");
    expect(replace).toHaveBeenCalledExactlyOnceWith("C");
    expect(draft()).toBeUndefined();
    expect(status().conflict).toBeUndefined();
  });

  it("keeps edits on read errors and protects edits made during reload", async () => {
    const { session, draft, check, replace, status } = setup();
    session.edit("first");
    check.mockRejectedValueOnce(new Error("ENOENT: file"));
    await session.run("reload");
    expect(status().error).toContain("删除");
    expect(draft()?.text).toBe("first");
    check.mockResolvedValueOnce(file("B"));
    const pending = session.run("reload");
    session.edit("second");
    await pending;
    expect(status().error).toBeUndefined();
    expect(status().conflict).toEqual(file("B"));
    expect(draft()?.text).toBe("second");
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens comparison without retrying a save rejected after preflight", async () => {
    const { session, draft, save, check, status } = setup();
    session.edit("mine");
    save.mockRejectedValueOnce(new Error("版本冲突"));
    check.mockResolvedValueOnce(null).mockResolvedValueOnce(file("B"));
    await session.run("save");
    expect(check.mock.calls).toEqual([["A"], ["A"]]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({ comparing: true, conflict: file("B") });
    expect(draft()).toEqual(file("A", "mine"));
  });

  it.each(["typing", "A"])("retains edits or undo to %s during a write against the saved version", async next => {
    const { session, draft, save, status } = setup();
    session.edit("outgoing");
    save.mockImplementationOnce(async file => {
      session.edit(next);
      await session.run("save");
      return { ...file, version: "saved" };
    });
    await session.run("save");
    expect(save).toHaveBeenCalledTimes(1);
    expect(draft()).toEqual(file("saved", next));
    expect(status().conflict).toBeUndefined();
  });

  it("finishes a requested save across tab switches without replacing newer edits", async () => {
    const { session, draft, save, replace } = setup();
    session.edit("submitted");
    const pending = session.run("save");
    session.edit("later");
    session.close();
    await pending;
    expect(save).toHaveBeenCalledExactlyOnceWith(file("A", "submitted"));
    expect(draft()).toEqual(file("saved", "later"));
    expect(replace).not.toHaveBeenCalled();
  });

  it("converges on identical contents and ignores results after close", async () => {
    const { session, draft, status, check, replace } = setup();
    session.edit("line\n");
    check.mockResolvedValueOnce(file("B", "line\r\n")).mockResolvedValueOnce(file("C"));
    await session.run("poll");
    expect(draft()).toBeUndefined();
    expect(status().conflict).toBeUndefined();
    const pending = session.run("poll");
    session.close();
    await pending;
    expect(replace).not.toHaveBeenCalled();
    expect(editorFile(file("a", "a\rb\r\n")).text).toBe("a\nb\n");
    expect(readError(new Error("EPERM private path"))).not.toContain("private path");
  });

  it("resets history on confirmed discard even when the disk catches up to the draft", async () => {
    const { session, draft, check, replace } = setup();
    session.edit("local\n");
    check.mockResolvedValueOnce(file("B", "local\r\n"));
    await session.run("reload");
    expect(draft()).toBeUndefined();
    expect(replace).toHaveBeenCalledExactlyOnceWith("local\n");
  });

  it("reports a denied write without replacing the draft or disclosing a local path", async () => {
    const { session, save, draft, replace, status } = setup();
    session.edit("mine");
    save.mockRejectedValueOnce(new Error("EPERM private path"));
    await session.run("save");
    expect(status().error).toBe("未能保存文件。文件为只读或没有写入权限。");
    await session.run("poll");
    expect(status().error).toContain("写入权限");
    expect(draft()).toEqual(file("A", "mine"));
    expect(replace).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);
    await session.run("save");
    expect(status().error).toBeUndefined();
    expect(draft()).toBeUndefined();
  });

  it.each(["undo", "recheck", "conflict"])("clears an obsolete write error after %s", async action => {
    const { session, save, check, status } = setup();
    session.edit("unsaved");
    save.mockRejectedValueOnce(new Error("EACCES"));
    await session.run("save");
    expect(status().error).toContain("写入权限");
    if (action === "undo") session.edit("A");
    if (action === "recheck") await session.run("compare");
    if (action === "conflict") {
      check.mockResolvedValueOnce(file("B"));
      await session.run("poll");
      expect(status().conflict).toEqual(file("B"));
    }
    expect(status().error).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("keeps history through save, unchanged text, read failures and canceled or stale reloads", async () => {
    const { session, draft, check, replace, status } = setup();
    session.edit("first\n");
    await session.run("save");
    check.mockResolvedValueOnce(file("B", "first\r\n"));
    await session.run("poll");
    session.edit("second");
    check.mockRejectedValueOnce(new Error("EACCES"));
    await session.run("reload");
    expect(status().error).toContain("权限");
    check.mockResolvedValueOnce(file("C"));
    await session.run("compare");
    session.dismiss();
    await session.run("keep", "C");
    check.mockResolvedValueOnce(file("D"));
    await session.run("reload", "C");
    expect(draft()).toEqual(file("C", "second"));
    expect(replace).not.toHaveBeenCalled();
    await session.run("reload", "D");
    expect(replace).toHaveBeenCalledExactlyOnceWith("D");
  });
});
