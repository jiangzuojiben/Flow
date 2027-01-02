import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { FlowProject, ProjectRecord, WorktreeGroup, WorktreeRecord } from "@flow/shared";
import type { FlowSqliteStore } from "./sqliteStore.js";

const stale = "项目组合已变化，请重新打开后再试。";

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function label(value: string) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100)
    throw new Error("请输入 1 到 100 个字符的名称。");
  return value.trim();
}

/** Sparse, transactional overlay. Ordinary projects keep their original IDs and lifecycle. */
export class ProjectComposition {
  private removing = new Set<string>();

  constructor(private store: FlowSqliteStore) {
    store.runInTx(() => store.db.exec(`
      CREATE TABLE IF NOT EXISTS flow_projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, revision INTEGER NOT NULL,
        default_root_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS worktree_groups (
        id TEXT PRIMARY KEY, flow_project_id TEXT NOT NULL REFERENCES flow_projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL, UNIQUE(flow_project_id, name)
      );
      CREATE TABLE IF NOT EXISTS group_bindings (
        group_id TEXT NOT NULL REFERENCES worktree_groups(id) ON DELETE CASCADE,
        root_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        worktree_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE RESTRICT,
        PRIMARY KEY(group_id, root_id)
      );
      CREATE INDEX IF NOT EXISTS bindings_by_tree ON group_bindings(worktree_id);
      CREATE INDEX IF NOT EXISTS bindings_by_root ON group_bindings(root_id);
    `));
  }

  list(roots: ProjectRecord[], trees: WorktreeRecord[]): FlowProject[] {
    const projects = new Map<string, FlowProject>();
    for (const root of roots) projects.set(root.id, {
      id: root.id, name: root.name, defaultRootId: root.id, revision: 0, groups: [],
    });
    for (const tree of trees) {
      if (tree.status === "archived") continue;
      projects.get(tree.projectId)?.groups.push({
        id: tree.id, name: tree.isMainCheckout ? "默认" : tree.name,
        bindings: [{ rootId: tree.projectId, worktreeId: tree.id }],
      });
    }
    const groups = new Map<string, WorktreeGroup>();
    const rows = this.store.db.prepare(`
      SELECT p.id, p.name, p.revision, p.default_root_id, g.id AS gid, g.name AS title, b.root_id, b.worktree_id
      FROM flow_projects p JOIN worktree_groups g ON g.flow_project_id = p.id
      JOIN group_bindings b ON b.group_id = g.id ORDER BY p.rowid, g.rowid, b.rowid
    `).all();
    for (const row of rows) {
      const id = String(row.id);
      let project = projects.get(id);
      if (!project?.revision) {
        project = { id, name: project?.name ?? String(row.name), revision: Number(row.revision),
          defaultRootId: String(row.default_root_id), groups: [] };
        projects.set(id, project);
      }
      const gid = String(row.gid);
      let group = groups.get(gid);
      if (!group) {
        group = { id: gid, name: String(row.title), bindings: [] };
        groups.set(gid, group);
        project.groups.push(group);
      }
      group.bindings.push({ rootId: String(row.root_id), worktreeId: String(row.worktree_id) });
    }
    return [...projects.values()];
  }

  assertRootFree(id: string) {
    if (this.store.db.prepare("SELECT 1 FROM group_bindings WHERE root_id = ?").get(id))
      throw new Error("此目录仍被项目组合引用，请先在管理成员中解除引用。");
  }

  assertTreeFree(id: string) {
    const row = this.store.db.prepare(`
      SELECT p.name, g.name AS title FROM group_bindings b
      JOIN worktree_groups g ON b.group_id = g.id JOIN flow_projects p ON p.id = g.flow_project_id
      WHERE b.worktree_id = ? LIMIT 1`).get(id);
    if (row) throw new Error("工作树仍被「" + row.name + " / " + row.title + "」引用，请先切换组合中的工作树。");
  }

  assertSwitchConfirmed(worktreeId: string, confirmed: number[] = []) {
    const revisions = this.store.db.prepare(`
      SELECT DISTINCT p.revision FROM group_bindings b JOIN worktree_groups g ON b.group_id = g.id
      JOIN flow_projects p ON p.id = g.flow_project_id WHERE b.worktree_id = ?
    `).all(worktreeId);
    if (!Array.isArray(confirmed) || confirmed.length !== revisions.length ||
        revisions.some(r => !confirmed.includes(Number(r.revision))))
      throw new Error("此目录的共享关系已变化，请重新确认原地切换分支会影响的项目组合。");
  }

  async whileRemoving<T>(id: string, remove: () => Promise<T>) {
    this.assertTreeFree(id);
    if (this.removing.has(id)) throw new Error("工作树正在移除。");
    this.removing.add(id);
    try { return await remove(); }
    finally { this.removing.delete(id); }
  }

  private checkRevision(id: string, revision: number) {
    const old = this.store.db.prepare("SELECT revision FROM flow_projects WHERE id = ?").get(id);
    if ((old?.revision ?? 0) !== revision) throw new Error(stale);
  }

  remove(id: string, revision: number) {
    if (!revision) throw new Error(stale);
    this.store.appendEvent("project.composition.removed", id, {}, () => {
      this.checkRevision(id, revision);
      this.store.db.prepare("DELETE FROM flow_projects WHERE id = ?").run(id);
    });
    return { id };
  }

  save(input: FlowProject, assertAvailable: (id: string) => void) {
    const { db } = this.store;
    if (!input || typeof input.id !== "string" || !Array.isArray(input.groups) || !input.groups.length)
      throw new Error("请至少保留一个工作树组合。");
    const id = input.id || randomUUID();
    const original = this.store.getProject(id);
    if (input.id && !input.revision && !original) throw new Error(stale);
    this.checkRevision(id, input.revision);
    const name = label(original?.name ?? input.name);
    const members = new Set<string>();
    const names = new Set<string>();
    const validIds = new Set(db.prepare("SELECT id FROM worktree_groups WHERE flow_project_id = ?").all(id).map(r => r.id));
    if (original && !input.revision) {
      for (const wt of this.store.listWorktreesForProject(id)) validIds.add(wt.id);
    }
    const paths = new Map<string, string>();
    const groups = input.groups.map((group, index) => {
      const title = label(group.name);
      if (names.has(title)) throw new Error("组合名称不能重复。");
      names.add(title);
      if (group.id && !validIds.delete(group.id)) throw new Error(stale);
      if (!Array.isArray(group.bindings) || !group.bindings.length) throw new Error("请选择成员目录。");
      const seen = new Set<string>();
      const selected: string[] = [];
      const bindings = group.bindings.map(({ rootId, worktreeId }) => {
        if (seen.has(rootId) || (index && !members.has(rootId))) throw new Error("每个组合须包含相同的成员，且不能重复。");
        members.add(rootId);
        seen.add(rootId);
        const tree = this.store.getWorktree(worktreeId);
        if (!tree || tree.status === "archived" || tree.projectId !== rootId || this.removing.has(worktreeId))
          throw new Error("所选工作树已失效或不属于此成员。");
        assertAvailable(worktreeId);
        if (!paths.has(worktreeId)) {
          try { paths.set(worktreeId, realpathSync.native(tree.path)); }
          catch { throw new Error("无法访问工作树目录 " + tree.path); }
        }
        const path = paths.get(worktreeId)!;
        if (selected.some(other => contains(path, other) || contains(other, path)))
          throw new Error("组合中的目录不能重复或互相嵌套。");
        selected.push(path);
        return { rootId, worktreeId };
      });
      if (seen.size !== members.size) throw new Error("组合缺少成员。");
      return { id: group.id || randomUUID(), name: title, bindings };
    });
    if (!members.has(input.defaultRootId) || (original && !members.has(id))) throw new Error("请保留原项目并选择有效的默认成员。");
    if (!input.revision && members.size < 2) throw new Error("请至少选择两个项目。");
    // Use the durable event sequence so removing and recreating an overlay cannot reuse its revision.
    return this.store.runInTx(() => {
      const event = this.store.appendEvent("project.composition.saved", id, { name });
      db.prepare("DELETE FROM flow_projects WHERE id = ?").run(id);
      db.prepare("INSERT INTO flow_projects (id,name,revision,default_root_id) VALUES (?,?,?,?)")
        .run(id, name, event.seq, input.defaultRootId);
      const addGroup = db.prepare("INSERT INTO worktree_groups (id,flow_project_id,name) VALUES (?,?,?)");
      const bind = db.prepare("INSERT INTO group_bindings (group_id,root_id,worktree_id) VALUES (?,?,?)");
      for (const group of groups) {
        addGroup.run(group.id, id, group.name);
        for (const binding of group.bindings) bind.run(group.id, binding.rootId, binding.worktreeId);
      }
      return { project: { id, name, revision: event.seq, defaultRootId: input.defaultRootId, groups } };
    });
  }
}
