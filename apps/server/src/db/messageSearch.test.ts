import { afterAll, afterEach, expect, it } from "vitest";
import { FlowSqliteStore } from "./sqliteStore.js";

const store = new FlowSqliteStore(":memory:");
const { db } = store;
afterAll(() => store.close());
afterEach(() => db.exec("DELETE FROM projects"));
function fixture() {
  db.exec(`
    INSERT INTO projects(id,name,repo_path,default_branch,created_at,updated_at)
      VALUES ('a','A','A','main','',''), ('b','B','B','main','','');
    INSERT INTO worktrees(id,project_id,name,branch,path,base_ref,base_commit,created_at,updated_at)
      VALUES ('w','a','main','main','A','','','',''), ('x','a','dev','dev','X','','','',''), ('y','b','main','main','B','','','','');
    INSERT INTO agent_sessions(id,project_id,worktree_id,title,provider_id,created_at,updated_at)
      VALUES ('s','a','w','S','mock','',''), ('t','b','y','T','mock','','');
    INSERT INTO team_rooms(id,project_id,worktree_id,name,topic,moderator_bot_id,member_bot_ids_json,deliverable_kind,status,created_at,updated_at)
      VALUES ('r','a','x','R','','','[]','plan','idle','','');
  `);
  return db.prepare("INSERT INTO session_messages(id,session_id,role,content,created_at) VALUES(?,?,'user',?,?)");
}
const request = { type: "messages.search", query: "流水%_" } as const;

it("pages all 55 literal hits without shifting on inserts and scopes before limiting", () => {
  const add = fixture();
  for (let n = 1; n <= 55; n++) add.run("m" + n, "s", "流水%_" + n, String(n).padStart(3, "0"));
  for (let n = 1; n <= 50; n++) add.run("other" + n, "t", "流水%_另一个项目", "999");
  const scoped = { ...request, projectId: "a", worktreeId: "w" };
  const first = store.searchMessagePage(scoped);
  expect(first.matches).toHaveLength(40);
  expect(first.nextCursor?.messageId).toBe("m16");
  add.run("new", "s", "流水%_56", "056");
  const last = store.searchMessagePage({ ...scoped, cursor: first.nextCursor });
  expect(last.nextCursor).toBeUndefined();
  expect([...first.matches, ...last.matches].map(m => m.messageId)).toEqual(Array.from({ length: 55 }, (_, i) => "m" + (55 - i)));
  expect(store.searchMessagePage({ ...scoped, projectId: "b" }).matches).toEqual([]);
  expect(store.searchMessagePage({ ...scoped, query: "流水%_56" }).matches[0].messageId).toBe("new");
});

it("breaks timestamp and ID ties across rooms and sessions, filters both and rejects malformed scopes", () => {
  const add = fixture();
  for (let i = 0; i < 39; i++) add.run("a" + i, "s", "流水%_", "1");
  add.run("same", "s", "流水%_", "1");
  db.exec("INSERT INTO team_room_messages(id, room_id, round, sender_type, sender_name, content, created_at) VALUES ('same','r',1,'human','me','流水%_','1')");
  const page = store.searchMessagePage(request);
  expect(page.matches.at(-1)?.kind).toBe("room");
  expect(store.searchMessagePage({ ...request, cursor: page.nextCursor }).matches.map(m => m.kind)).toEqual(["session"]);
  expect(store.searchMessagePage({ ...request, worktreeId: "x" }).matches.map(m => m.kind)).toEqual(["room"]);
  expect(store.searchMessagePage({ ...request, projectId: "b" }).matches).toEqual([]);
  expect(() => store.searchMessagePage({ ...request, worktreeId: "" })).toThrow();
});
