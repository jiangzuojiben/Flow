import { create } from "zustand";

// URLs (including potential query tokens) stay out of saved workbench layouts.
export type Preview = { title?: string; url?: string };
export const usePreviews = create<Record<string, Preview>>(() => ({}));
