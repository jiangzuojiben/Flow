import type { GitHistoryCommit } from "@flow/shared";

type Lane = { sha: string; color: number };
type Edge = { from: number; to: number; color: number };

// A lane points to a pending ancestor. Keep the first parent on its child's
// lane when possible and join an existing lane at a shared ancestor.
export function historyGraph(commits: GitHistoryCommit[]) {
  let lanes: Lane[] = [];
  let nextColor = 0;
  let width = 1;
  const rows = commits.map(commit => {
    const before = lanes;
    const index = before.findIndex(l => l.sha === commit.sha);
    const column = index < 0 ? before.length : index;
    const color = before[column]?.color ?? nextColor++;
    lanes = before.filter(l => l.sha !== commit.sha);
    let insert = column;
    for (const [i, sha] of commit.parents.entries()) {
      if (!lanes.some(l => l.sha === sha)) lanes.splice(insert++, 0, { sha, color: i ? nextColor++ : color });
    }
    const through: Edge[] = [];
    before.forEach((lane, from) => {
      if (from !== index) through.push({ from, to: lanes.indexOf(lane), color: lane.color });
    });
    const outgoing = commit.parents.map(sha => {
      const to = lanes.findIndex(l => l.sha === sha);
      return { from: column, to, color: lanes[to].color };
    });
    width = Math.max(width, column + 1, lanes.length);
    return { commit, column, color, incoming: index >= 0, through, outgoing };
  });
  return { rows, width };
}

export function matchesCommit(commit: GitHistoryCommit, query: string) {
  const search = query.trim().normalize().toLowerCase();
  return commit.sha.startsWith(search) || commit.author.normalize().toLowerCase().includes(search)
    || commit.subject.normalize().toLowerCase().includes(search);
}
