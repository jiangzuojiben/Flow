import { describe, expect, it } from "vitest";
import { historyGraph, matchesCommit } from "./historyGraph";

const commit = (sha: string, ...parents: string[]) => ({
  sha, parents, subject: "修正 Café 的说明", author: "Flow Team", date: "2026-01-01T12:00:00Z",
});

describe("commit graph", () => {
  it("forks at merges, preserves parallel lines and joins a common ancestor once", () => {
    const { rows, width } = historyGraph([
      commit("merge", "main", "side"), commit("side", "root"), commit("main", "root"), commit("root"),
    ]);
    expect(width).toBe(2);
    expect(rows.map(r => r.column)).toEqual([0, 1, 0, 0]);
    expect(rows[0].incoming).toBe(false);
    expect(rows[0].outgoing).toEqual([{ from: 0, to: 0, color: 0 }, { from: 0, to: 1, color: 1 }]);
    expect(rows[1].through).toEqual([{ from: 0, to: 0, color: 0 }]);
    expect(rows[2].through).toEqual([{ from: 1, to: 0, color: 1 }]);
    expect(rows[2].outgoing[0].to).toBe(0);
    expect(rows[3]).toMatchObject({ incoming: true, through: [], outgoing: [] });
  });

  it("keeps connections stable while paging and handles more than two parents", () => {
    const first = [commit("a", "b", "c", "d"), commit("b", "other"), commit("c", "root")];
    const graph = historyGraph([...first, commit("d", "root"), commit("other", "root"), commit("root")]);
    expect(graph.width).toBe(3);
    expect(graph.rows.slice(0, 3)).toEqual(historyGraph(first).rows);
    expect(graph.rows[3].outgoing[0]).toMatchObject({ from: 2, to: 1 });
    expect(graph.rows.at(-1)?.through).toEqual([]);
    expect(historyGraph([]).rows).toEqual([]);
  });

  it("matches subjects, authors and SHA prefixes, including composed text", () => {
    const item = commit("f9a1d235");
    for (const q of ["修正", "  FLOW ", "f9A1", "Cafe\u0301", ""]) expect(matchesCommit(item, q)).toBe(true);
    expect(matchesCommit(item, "235")).toBe(false);
  });
});
