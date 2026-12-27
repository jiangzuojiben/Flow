import type { Layout, Tab } from "./tabs";

const checkpoint = "flow.draft-checkpoint.v1";
const keys = {
  workbench: "flow.workbench.v1",
  text: "flow.prompt-text.v1",
  index: "flow.prompt-attachments.v1",
};
type Part = keyof typeof keys;
type Records = Record<Part, string | null>;
type Owner = { worktreeId: string; kind: Tab["kind"] };
export type Owners = Record<string, Owner>;
export type DraftSnapshot = Records & { owners?: Owners };
type CommittedDrafts = Records & { owners: Owners };

export class DraftWriteError extends Error {
  constructor(readonly part: Part) { super("草稿保存失败"); }
}

export function ownersOf(layouts: Record<string, Layout>, ids: Set<string>) {
  const owners: Owners = Object.create(null);
  for (const [worktreeId, layout] of Object.entries(layouts)) {
    for (const tab of [...layout.closed, ...layout.groups.flatMap(g => g.tabs)]) {
      if (!ids.has(tab.id)) continue;
      if (owners[tab.id] || !["draft", "session", "room"].includes(tab.kind)) throw new Error("草稿归属不明确");
      owners[tab.id] = { worktreeId, kind: tab.kind };
    }
  }
  if (Object.keys(owners).length !== ids.size) throw new Error("草稿标签页缺失");
  return owners;
}

export function sameOwners(a: Owners, b: Owners) {
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([id, owner]) =>
    b[id]?.worktreeId === owner.worktreeId && b[id]?.kind === owner.kind);
}

function readRecords(): Records {
  return {
    workbench: localStorage.getItem(keys.workbench),
    text: localStorage.getItem(keys.text),
    index: localStorage.getItem(keys.index),
  };
}

function verify(expected: Records, actual: Records) {
  for (const part of Object.keys(keys) as Part[]) {
    if (actual[part] !== expected[part]) throw new DraftWriteError(part);
  }
}

// The checkpoint is the sole commit point. While preparing, it contains the
// entire previous version. Never combine any part of it with the three mirrors.
function readCheckpoint(marker: string | null): { snapshot: DraftSnapshot; interrupted: boolean } {
  const records = readRecords();
  if (marker === null) return { snapshot: records, interrupted: false };
  const { version, interrupted, snapshot } = JSON.parse(marker);
  if (version !== 1 || typeof interrupted !== "boolean" || !snapshot ||
      !Object.keys(keys).every(k => snapshot[k] === null || typeof snapshot[k] === "string") ||
      (!interrupted && (!snapshot.owners || typeof snapshot.owners !== "object"))) {
    throw new Error("草稿版本无效");
  }
  if (!interrupted) verify(snapshot, records);
  return { snapshot, interrupted };
}

export function readDraftSnapshot() {
  return readCheckpoint(localStorage.getItem(checkpoint));
}

function write(key: string, value: string | null, part: Part) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new Error();
  } catch { throw new DraftWriteError(part); }
}

function encode(snapshot: DraftSnapshot, interrupted: boolean) {
  return JSON.stringify({ version: 1, interrupted, snapshot });
}

export function prepareDraftCommit(update: CommittedDrafts | ((previous: DraftSnapshot) => CommittedDrafts)) {
  const previousMarker = localStorage.getItem(checkpoint);
  const { snapshot: previous, interrupted } = readCheckpoint(previousMarker);
  const next = typeof update === "function" ? update(previous) : update;
  const withDrafts = !!(next.text || next.index);
  // Plain layout changes without any drafts remain a single-key write.
  const protect = interrupted || !!(previous.text || previous.index || withDrafts);
  const committed = withDrafts ? encode(next, false) : null;
  const expected = protect && (!previousMarker || previousMarker !== committed) ? encode(previous, true) : previousMarker;
  if (previousMarker !== expected) write(checkpoint, expected, "workbench");
  for (const part of Object.keys(keys) as Part[]) {
    if (localStorage.getItem(keys[part]) !== next[part]) write(keys[part], next[part], part);
  }
  return {
    previous, interrupted, index: next.index,
    publish() {
      verify(next, readRecords());
      if (localStorage.getItem(checkpoint) !== expected) throw new DraftWriteError("workbench");
      if (expected !== committed) write(checkpoint, committed, "workbench");
    },
    ownsFiles() {
      try {
        verify(next, readRecords());
        return localStorage.getItem(checkpoint) === committed;
      } catch { return false; }
    },
  };
}
