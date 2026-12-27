export type ReviewSource = {
  path: string;
  side?: "before" | "after";
  from: number;
  to: number;
  excerpt: string;
};

export type ReviewRef = { wtId: string; id: string; revision: number };
export type ReviewNote = ReviewRef & ReviewSource & {
  text: string;
  delivery?: { sessionId: string; status: "queued" | "sending" | "failed" | "aborted" | "delivered" };
};

export type ReviewOperation =
  | { action: "list" }
  | { action: "add"; id: string; source: ReviewSource; text: string }
  | { action: "edit"; id: string; revision: number; text: string }
  | { action: "remove"; id: string; revision: number };

export const reviewLocation = (c: ReviewSource) => c.path + ":" + c.from + (c.to > c.from ? "–" + c.to : "") +
  (c.side === "before" ? "（修改前）" : c.side === "after" ? "（修改后）" : "");

export const reviewBody = (note: ReviewNote) => reviewLocation(note) + "\n" + note.text;

// Check whole blocks. A shortened opinion, a path suffix, or another version
// of the same line must not acknowledge a note the user left out.
function containsBlock(text: string, block: string, numbered: boolean) {
  for (let i = text.indexOf(block); i >= 0; i = text.indexOf(block, i + 1)) {
    const prefix = text.slice(text.lastIndexOf("\n", i - 1) + 1, i);
    const end = i + block.length;
    if ((numbered ? /^\d+\. $/.test(prefix) : !prefix) &&
        (end === text.length || text.startsWith(numbered ? "\n" : "\n\n", end))) return true;
  }
  return false;
}

export const hasReviewBody = (text: string, note: ReviewNote) => containsBlock(text, reviewBody(note), true);
export const hasReviewSource = (text: string, note: ReviewNote) =>
  containsBlock(text, "附件 " + reviewLocation(note) + "\n" + note.excerpt, false);
