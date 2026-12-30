import { create } from "zustand";

const REVEAL_HIGHLIGHT_MS = 1500;

type RevealHighlightState = {
  worktreeId: string | null;
  hiddenProjects: boolean;
};

export const useRevealHighlight = create<RevealHighlightState>(() => ({
  worktreeId: null,
  hiddenProjects: false,
}));

let frameId: number | null = null;
let timeoutId: ReturnType<typeof setTimeout> | null = null;

function clearTimers() {
  if (frameId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameId);
    frameId = null;
  }
  if (timeoutId !== null) {
    clearTimeout(timeoutId);
    timeoutId = null;
  }
}

export function clearRevealHighlight() {
  clearTimers();
  useRevealHighlight.setState({ worktreeId: null, hiddenProjects: false });
}

function scheduleFlash(next: RevealHighlightState) {
  clearTimers();
  // Clear first so revealing the same row repeatedly restarts the CSS glow animation.
  useRevealHighlight.setState({ worktreeId: null, hiddenProjects: false });
  const apply = () => {
    frameId = null;
    useRevealHighlight.setState(next);
    timeoutId = setTimeout(() => {
      timeoutId = null;
      useRevealHighlight.setState({ worktreeId: null, hiddenProjects: false });
    }, REVEAL_HIGHLIGHT_MS);
  };
  if (typeof requestAnimationFrame === "function") {
    frameId = requestAnimationFrame(apply);
  } else {
    apply();
  }
}

export function flashWorktreeReveal(worktreeId: string) {
  scheduleFlash({ worktreeId, hiddenProjects: false });
}

export function flashHiddenProjectsReveal() {
  scheduleFlash({ worktreeId: null, hiddenProjects: true });
}
