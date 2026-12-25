// The saved sessions whose tabs were open when the app last closed, in tab
// order, and how the screen was split then: for the home screen's "지난번 탭
// 다시 열기". Opened only when the user asks: nothing connects by itself, so
// no login is tried that the user did not start. Kept in this PC's local
// storage; session ids only, never a login detail.

import type { Layout } from "./workspace";

const KEY = "bx.lastTabs";
/** More tabs than anyone works in at once: a longer list is cut. */
const MAX = 40;
const LAYOUTS: readonly Layout[] = ["single", "cols", "rows", "grid"];

export interface LastTabs {
  ids: string[];
  layout: Layout;
}

/** The tabs open now, as the app goes away (none: nothing to offer next time). */
export function saveLastTabs(ids: string[], layout: Layout) {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify({ ids: ids.slice(0, MAX), layout }));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage full or unavailable: there is just nothing to offer next time.
  }
}

/** What was open when the app last closed, if anything. */
export function lastTabs(): LastTabs | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (!raw || typeof raw !== "object") return null;
    const { ids, layout } = raw as { ids?: unknown; layout?: unknown };
    if (!Array.isArray(ids)) return null;
    const list = ids.filter((x): x is string => typeof x === "string").slice(0, MAX);
    const split = LAYOUTS.find((l) => l === layout) ?? "single";
    return list.length ? { ids: list, layout: split } : null;
  } catch {
    return null;
  }
}

/** Reopened, or dismissed: not offered again until the app closes with tabs open. */
export function forgetLastTabs() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept to forget.
  }
}
