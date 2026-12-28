import { useLayoutEffect, useRef } from "react";
import { useOverlay } from "../actions";

const isFullscreenOverlay = (type?: string) => type === "settings" || type === "onboarding";

// Capture the return target before the desk becomes inert. Settings/Onboarding
// are lazy loaded, so document.activeElement may already be body by the time they mount.
export function useSettingsFocus(open: boolean) {
  const restore = useRef<(() => void) | null>(null);
  useLayoutEffect(() => useOverlay.subscribe(({ overlay }, previous) => {
    if (!isFullscreenOverlay(overlay?.type) || isFullscreenOverlay(previous.overlay?.type)) return;
    const target = document.activeElement;
    const selection = document.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed &&
      selection.anchorNode?.parentElement?.closest(".message-body, .patch-scroll, .diff-output, .index-diff, .review-code")
      ? selection.getRangeAt(0).cloneRange() : null;
    restore.current = () => {
      if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true });
      if (range && !range.collapsed && range.commonAncestorContainer.isConnected) {
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    };
  }), []);
  useLayoutEffect(() => {
    if (open) return;
    if (!useOverlay.getState().overlay) restore.current?.();
    restore.current = null;
  }, [open]);
}
