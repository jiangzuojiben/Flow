type Row = { id: string };
const estimatedHeight = 92;
export type ReadingPosition = { id: string; index: number; offset: number };

// Coordinates are relative to the start of the list, excluding the chat's padding.
// Estimates only occupy unmounted space. Keep measured heights by ID across refreshes.
export class TimelineLayout {
  private ids: string[] = [];
  private heights = new Map<string, number>();
  private tops = [0];

  constructor(rows: Row[]) {
    this.sync(rows);
  }

  sync(rows: Row[]) {
    if (rows.length === this.ids.length && rows.every((row, i) => row.id === this.ids[i])) return false;
    this.ids = rows.map(row => row.id);
    const kept = new Set(this.ids);
    for (const id of this.heights.keys()) if (!kept.has(id)) this.heights.delete(id);
    this.tops.length = rows.length + 1;
    this.rebuild(0);
    return true;
  }

  private rebuild(from: number) {
    for (let i = from; i < this.ids.length; i++) {
      this.tops[i + 1] = this.tops[i] + (this.heights.get(this.ids[i]) ?? estimatedHeight);
    }
  }

  measure(first: number, heights: number[]) {
    let changed = this.ids.length;
    heights.forEach((height, i) => {
      const id = this.ids[first + i];
      if (id && height > 0 && height !== this.heights.get(id)) {
        this.heights.set(id, height);
        changed = Math.min(changed, first + i);
      }
    });
    this.rebuild(changed);
  }

  private at(y: number) {
    let lo = 0, hi = this.ids.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.tops[mid] <= y) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  anchor(y: number): ReadingPosition | undefined {
    const index = this.at(y);
    if (this.ids.length) return { id: this.ids[index], index, offset: y - this.tops[index] };
  }

  offset(anchor: ReadingPosition) {
    const { index, id, offset } = anchor;
    const at = this.ids[index] === id ? index : this.ids.indexOf(id);
    // If a refresh removed the anchor, prefer the row that took its place.
    if (at < 0) return this.tops[Math.min(index, Math.max(0, this.ids.length - 1))];
    const height = this.tops[at + 1] - this.tops[at];
    return this.tops[at] + (offset < height ? offset : height - 1);
  }

  get height() { return this.tops[this.ids.length]; }

  // On a transcript prepend, keep the same keyed nodes in the very first
  // commit. Remounting them in the next layout effect would lose a selection.
  retain(rows: Row[], range: ReturnType<TimelineLayout["window"]>) {
    const id = this.ids[range.first];
    if (!id || rows[range.first]?.id === id) return range;
    const first = rows.findIndex(row => row.id === id);
    if (first < 0) return range;
    let before = 0;
    for (let i = 0; i < first; i++) before += this.heights.get(rows[i].id) ?? estimatedHeight;
    return { ...range, first, end: first + range.end - range.first, before };
  }

  window(y: number, height: number) {
    const first = Math.max(0, this.at(y) - 6);
    const end = Math.min(this.ids.length, this.at(y + height) + 7);
    return { first, end, before: this.tops[first], after: this.height - this.tops[end] };
  }
}
