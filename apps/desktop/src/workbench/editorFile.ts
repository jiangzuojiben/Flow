import type { WorkspaceFile } from "@flow/shared";

export interface DiskStatus {
  conflict?: WorkspaceFile;
  comparing?: boolean;
  revised?: boolean;
  error?: string;
  busy?: boolean;
}

interface FileHost {
  draft: () => WorkspaceFile | undefined;
  setDraft: (draft?: WorkspaceFile) => void;
  replace: (text: string) => void;
  check: (version: string) => Promise<WorkspaceFile | null>;
  save: (draft: WorkspaceFile) => Promise<WorkspaceFile>;
  publish: (status: DiskStatus) => void;
  composing?: () => boolean;
}

export function editorFile(file: WorkspaceFile) {
  return { ...file, text: file.text.replace(/\r\n?/g, "\n") };
}

const permissionDenied = /EACCES|EPERM|EROFS/;

export function readError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/ENOENT|ENOTDIR/.test(message)) return "文件已删除或移动。恢复文件后可重试。";
  if (permissionDenied.test(message)) return "没有权限读取此文件。";
  return /[\u4e00-\u9fff]/.test(message) ? message : "无法读取磁盘文件，请稍后重试。";
}

type Action = "poll" | "compare" | "keep" | "reload" | "save";

// The latest disk snapshot and the version a draft is allowed to replace
// are different until the user has explicitly accepted that snapshot.
export class EditorFile {
  private request = 0;
  private polling = false;
  private writing = false;
  private closed = false;
  private status: DiskStatus = {};
  private writeError?: string;

  constructor(private host: FileHost, private disk?: WorkspaceFile, error?: string) {
    if (disk && disk.text === host.draft()?.text) host.setDraft();
    this.publish({ error });
  }

  get version() {
    return this.disk?.version;
  }

  private publish(next: DiskStatus) {
    if (this.closed) return;
    const draft = this.host.draft();
    const conflict = draft && this.disk && draft.version !== this.disk.version ? this.disk : undefined;
    this.status = { ...this.status, ...next, conflict };
    if (!conflict) this.status.comparing = this.status.revised = false;
    // An unchanged background read cannot establish that a failed write
    // would now succeed. Keep its message until the draft is resolved or
    // the user explicitly checks again.
    if (!draft || conflict) this.writeError = undefined;
    this.host.publish({ ...this.status, error: this.status.error ?? this.writeError });
  }

  edit(text: string) {
    const base = this.host.draft() ?? this.disk!;
    // Undo while a save is in flight is still an edit to the outgoing text.
    const clean = !this.writing && text === this.disk?.text;
    this.host.setDraft(clean ? undefined : { ...base, text });
    if (clean && (this.status.conflict || this.writeError)) this.publish({});
  }

  dismiss() {
    this.publish({ comparing: false, revised: false });
  }

  close() {
    this.closed = true;
  }

  async run(action: Action, reviewedVersion?: string) {
    const before = this.host.draft();
    const poll = action === "poll";
    if (this.closed || this.status.busy || (poll && this.polling) || (action === "save" && !before)) return;
    const id = ++this.request;
    this.polling = poll;
    if (!poll) this.publish({ busy: true });
    try {
      const result = await this.host.check(this.disk?.version ?? "");
      if (id !== this.request || (this.closed && action !== "save") || (poll && this.host.composing?.())) return;
      if (poll && !result && !this.status.error) return;
      if (!poll) this.writeError = undefined;
      const previous = this.disk;
      if (result) this.disk = editorFile(result);
      const disk = this.disk!;
      const draft = this.host.draft();
      const revised = reviewedVersion !== undefined && reviewedVersion !== disk.version;
      const discard = action === "reload" && !revised && before === draft;
      if (action === "save" && before && draft && before.version === disk.version) {
        // Save the text submitted by the shortcut, even if more typing or a
        // tab switch happened while checking. Newer edits stay in the draft.
        await this.write(before);
      } else if (!draft || discard || draft.text === disk.text) {
        // A confirmed discard starts a new undo history even when the disk
        // now matches the draft. A no-op check or ordinary save must not.
        if (!this.closed && (discard || (!draft && previous?.text !== disk.text))) this.host.replace(disk.text);
        if (draft) this.host.setDraft();
      } else if (action === "keep" && disk.version === reviewedVersion) {
        this.host.setDraft({ ...draft, version: disk.version });
      }
      this.publish({
        error: undefined,
        comparing: this.status.comparing || action === "compare" || action === "save" || revised,
        revised: revised || this.status.revised || !!(result && this.status.comparing),
      });
    } catch (error) {
      if (id === this.request) this.publish({ error: readError(error) });
    } finally {
      if (id === this.request) this.polling = false;
      if (!poll) this.publish({ busy: false });
    }
  }

  private async write(draft: WorkspaceFile) {
    this.writing = true;
    try {
      const saved = editorFile(await this.host.save(draft));
      this.disk = saved;
      const current = this.host.draft();
      if (current) this.host.setDraft(current.text === saved.text ? undefined : { ...current, version: saved.version });
    } catch (error) {
      // The agent may have written between our check and the server's
      // compare-and-write. Never retry a rejected write against a new version.
      const latest = await this.host.check(draft.version);
      if (!latest) {
        const reason = error instanceof Error && permissionDenied.test(error.message)
          ? "文件为只读或没有写入权限。" : readError(error);
        this.writeError = "未能保存文件。" + reason;
        return;
      }
      this.disk = editorFile(latest);
      if (this.host.draft()?.text === this.disk.text) this.host.setDraft();
    } finally {
      this.writing = false;
    }
  }
}
