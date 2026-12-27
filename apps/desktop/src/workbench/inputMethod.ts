import { composingKey } from "./keybindings";

// Some IMEs omit the per-key flag while selecting candidates. Keep the
// additional guard scoped to the composing input, including inside dialogs.
let target: EventTarget | null = null;
export function inputMethodActive(e: KeyboardEvent) {
  return composingKey(e) || !!target && e.target === target;
}

export function trackInputMethod() {
  const begin = (e: CompositionEvent) => { target = e.target; };
  const end = (e: Event) => { if (e.target === target || e.target === window) target = null; };
  window.addEventListener("compositionstart", begin, true);
  window.addEventListener("compositionend", end, true);
  window.addEventListener("blur", end, true);
  return () => {
    target = null;
    window.removeEventListener("compositionstart", begin, true);
    window.removeEventListener("compositionend", end, true);
    window.removeEventListener("blur", end, true);
  };
}
