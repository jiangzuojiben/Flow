import { describe, expect, it } from "vitest";
import { TimelineLayout } from "./timelineLayout";

const rows = Array.from({ length: 1000 }, (_, index) => ({ id: "m" + index }));

describe("chat timeline geometry", () => {
  it("covers a thousand messages without mounting the whole list at either edge", () => {
    const layout = new TimelineLayout(rows);
    layout.measure(0, rows.map((_, i) => 38 + i % 7 * 23.5));
    for (let y = -40; y < layout.height; y += 397) {
      const { first, end, before, after } = layout.window(y, 720);
      expect(end - first).toBeLessThan(32);
      expect(before).toBeLessThanOrEqual(Math.max(0, y));
      expect(layout.height - after).toBeGreaterThanOrEqual(Math.min(y + 720, layout.height));
      expect(layout.offset(layout.anchor(y)!)).toBeCloseTo(y);
    }
    expect(layout.window(layout.height, 100).end).toBe(1000);
  });

  it("retains the same message on tool expansion, delayed images and transcript refresh", () => {
    const layout = new TimelineLayout(rows);
    const initial = layout.offset({ ...rows[503], index: 503, offset: 21 });
    const reader = layout.anchor(initial)!;
    const total = layout.height;
    layout.measure(500, [420, 205.5, 0]);
    const delta = layout.height - total;
    expect(delta).toBeGreaterThan(0);
    expect(layout.offset(reader)).toBe(initial + delta);
    layout.sync([{ id: "older" }, ...rows]);
    expect(layout.anchor(layout.offset(reader))).toEqual({ ...reader, index: 504 });
    layout.sync(rows.filter(row => row.id !== reader.id));
    expect(layout.anchor(layout.offset(reader))).toEqual({ id: "m504", index: 503, offset: 0 });
  });

  it("restores a deep offset inside one tall reply and ignores a hidden pane", () => {
    const layout = new TimelineLayout(rows);
    layout.measure(720, [80, 5200, 80]);
    const reader = { id: "m721", index: 721, offset: 3627.5 };
    const top = layout.offset(reader);
    expect(layout.anchor(top)).toEqual(reader);
    layout.measure(720, [0, 0, 0]);
    for (let i = 0; i < 40; i++) layout.measure(999, [100 + i * 20]);
    expect(layout.offset(reader)).toBe(top);
    layout.measure(721, [100]);
    expect(layout.anchor(layout.offset(reader))?.id).toBe(reader.id);
  });

  it("handles an empty room and a short transcript", () => {
    const layout = new TimelineLayout([]);
    expect(layout.window(-40, 720)).toEqual({ first: 0, end: 0, before: 0, after: 0 });
    expect(layout.anchor(0)).toBeUndefined();
    layout.sync(rows.slice(0, 3));
    expect(layout.window(-40, 720)).toEqual({ first: 0, end: 3, before: 0, after: 0 });
  });
});
