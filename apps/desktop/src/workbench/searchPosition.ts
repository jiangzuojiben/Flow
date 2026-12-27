import { MapMode, Text, type ChangeDesc, type ChangeSet } from "@codemirror/state";
import type { WorkspaceFile, WorkspaceMatch, WorkspaceSearchOptions } from "@flow/shared";
import SearchLineWorker from "./searchLine.worker?worker&inline";

// A dirty buffer outlives the view and its bounded undo cache. Retain only the
// mapping from its disk revision, never a second copy of the inserted text.
const changes = new WeakMap<WorkspaceFile, ChangeDesc>();

export function trackEdits(previous: WorkspaceFile | undefined, next: WorkspaceFile, edit: ChangeSet) {
  if (!previous) changes.set(next, edit.desc);
  else {
    const prior = changes.get(previous);
    if (prior && previous.version === next.version) changes.set(next, prior.composeDesc(edit.desc));
  }
}

export function moveEdits(previous: WorkspaceFile, next: WorkspaceFile) {
  const prior = changes.get(previous);
  if (prior && previous.version === next.version) changes.set(next, prior);
}

export function searchPosition(match: WorkspaceMatch, file: WorkspaceFile, doc: Text, buffer?: WorkspaceFile) {
  const { line, column, matchLength } = match;
  if (file.path !== match.path || file.version !== match.fileVersion ||
    column === undefined || matchLength === undefined || column < 1 || matchLength < 0) return;
  const disk = Text.of(file.text.split(/\r\n?|\n/));
  if (line < 1 || line > disk.lines) return;
  const origin = disk.line(line);
  const from = origin.from + column - 1;
  const to = from + matchLength;
  if (to > origin.to) return;
  let anchor = from, head = to;
  if (buffer) {
    const edits = changes.get(buffer);
    if (buffer.version !== file.version || buffer.path !== file.path || buffer.text !== doc.toString() ||
      !edits || edits.length !== disk.length || edits.newLength !== doc.length) return;
    // Associate the start with the following text and the end with the preceding
    // text. Inserting at either boundary must not expand the matched interval.
    const start = edits.mapPos(from, 1, matchLength ? MapMode.TrackDel : MapMode.TrackAfter);
    const end = matchLength ? edits.mapPos(to, -1, MapMode.TrackDel) : start;
    if (start === null || end === null || end - start !== matchLength) return;
    anchor = start;
    head = end;
  } else if (!doc.eq(disk)) return;
  if (doc.sliceString(anchor, head) !== disk.sliceString(from, to)) return;
  const current = doc.lineAt(anchor);
  const offset = anchor - current.from;
  const changedLine = current.text !== origin.text || offset !== column - 1;
  return { anchor, head, changedLine, line: current.text, offset };
}

// Boundaries, lookarounds and zero-width matches can change even if the
// original text is intact. Keep unsaved lines local and bound regex work.
export function verifyLine(fields: WorkspaceSearchOptions & { query: string },
  position: NonNullable<ReturnType<typeof searchPosition>>, signal: AbortSignal) {
  if (!position.changedLine || !fields.useRegex && !fields.wholeWord) return true;
  const { line, offset, anchor, head } = position;
  return new Promise<boolean>(resolve => {
    const worker = new SearchLineWorker();
    const finish = (valid: boolean) => {
      worker.terminate();
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve(valid);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, 1000);
    signal.addEventListener("abort", cancel, { once: true });
    worker.onerror = cancel;
    worker.onmessage = event => finish(event.data === true);
    worker.postMessage({ fields, line, offset, length: head - anchor });
  });
}
