// Shared UI primitives: element helper, toasts, modal dialogs, context menus,
// and formatting.

import { icon } from "./icons";
import { userText } from "./i18nTables";

/** A cell of text meant for a spreadsheet (a CSV file, a tab-separated copy):
 * a leading = + - @ (or a tab or CR, skipped before one) would make the
 * spreadsheet run it as a formula, so it gets the usual "'" guard that keeps it
 * text. parseCsv (importers.ts) drops the guard again on import. */
export function sheetCell(s: string): string {
  // A value that already starts with "'" before one gets a guard too, so that
  // removing exactly one on import gives it back unchanged ("'=x" stays "'=x").
  return s.replace(/^(?='*[=+\-@\t\r])/, "'");
}

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A path as HTML that wraps after its separators ("…\logs\" then the
 * name), not mid-name ("web01_2026122" / "5_0400.log"); <wbr> adds nothing to a copy. */
export function pathHtml(p: string): string {
  return esc(p).replace(/[\\/]/g, "$&<wbr>");
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  html = "",
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (html) el.innerHTML = html;
  return el;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

export function formatDate(secs: number | null): string {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function timestamp(): string {
  const d = new Date();
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** How long, in whole minutes: "12분", "3시간 5분". */
export function elapsedText(ms: number): string {
  // Some, but not a minute yet (a tab just connected): not "0분".
  if (ms > 0 && ms < 60000) return "1분 미만";
  const m = Math.max(0, Math.floor(ms / 60000));
  return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

export function relativeTime(ms: number | null): string {
  if (!ms) return "사용 기록 없음";
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "방금 전";
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}

// ---- toasts --------------------------------------------------------------------

type ToastKind = "info" | "success" | "error" | "warn";
const TOAST_ICON: Record<ToastKind, string> = {
  info: "Info",
  success: "Check",
  error: "TriangleAlert",
  warn: "ShieldAlert",
};

/** At most this many toasts on screen at once, so a burst (repeated errors, a
 * trigger, a broadcast to many tabs) cannot fill the screen. */
const TOAST_MAX = 5;

/** A toast on screen that the same message may join: how to close it, its
 * timer and how many times it has been said. */
const shownToasts = new WeakMap<HTMLElement, { close: () => void; timer: number; times: number }>();

/** `action`: a button in the toast (clicking it closes the toast and runs it). */
/** A view bar's address (model endpointParts): the user name apart, so a
 * narrow bar hides it whole and keeps the host, which tells the device; the
 * whole address in its tooltip (the status bar shows it too). */
export function viewEndpointHtml({ user, rest }: { user: string; rest: string }): string {
  const title = ` title="${esc(user + rest)}"`;
  return user
    ? `<span class="view-endpoint addr-split" data-i18n-skip${title}><span class="addr-user">${esc(user)}</span><span class="addr-host">${esc(rest)}</span></span>`
    : `<span class="view-endpoint" data-i18n-skip${title}>${esc(rest)}</span>`;
}

export function toast(message: string, kind: ToastKind = "info", ms = 3800, action?: { label: string; run: () => void }) {
  let host = document.getElementById("toasts");
  if (!host) {
    host = h("div", { id: "toasts" });
    document.body.appendChild(host);
  }
  // The same message again while it is still shown (one device found in five
  // tabs opened at once, an error repeated): that toast counts it ("×3") and
  // stays its full time again, instead of a stack of copies. Not one with a
  // button: each may act on something else.
  const key = `${kind}\n${message}`;
  if (!action)
    for (const c of host.children) {
      const same = c instanceof HTMLElement && c.dataset.key === key && !c.dataset.closing ? shownToasts.get(c) : undefined;
      if (!same) continue;
      same.times++;
      let count = c.querySelector(".toast-count");
      if (!count) c.appendChild((count = h("span", { class: "toast-count" })));
      count.textContent = `×${same.times}`;
      clearTimeout(same.timer);
      same.timer = window.setTimeout(same.close, ms);
      return same.close;
    }
  // Drop the oldest so the stack stays bounded (a detached node's own timers no-op).
  while (host.children.length >= TOAST_MAX) host.firstElementChild!.remove();
  const t = h("div", { class: `toast toast-${kind}` }, `${icon(TOAST_ICON[kind], 16)}<span>${esc(message)}</span>`);
  if (!action) t.dataset.key = key;
  host.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  const close = () => {
    t.dataset.closing = "1";
    t.classList.remove("show");
    setTimeout(() => t.remove(), 250);
  };
  if (action) {
    const btn = h("button", { class: "btn toast-action" });
    btn.textContent = action.label;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      close();
      action.run();
    });
    t.appendChild(btn);
  }
  t.addEventListener("click", close);
  shownToasts.set(t, { close, timer: window.setTimeout(close, ms), times: 1 });
  // For a "working…" toast whose job may end before `ms`.
  return close;
}

/** A search box's text as lower-case terms: "web  Prod" → ["web", "prod"]. */
export const searchTerms = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** Every term appears somewhere in `hay` (already lower-case), in any order:
 * "web prod" finds a "prod" session on a "web…" host. No terms: everything. */
export const matchesTerms = (hay: string, terms: string[]) => terms.every((t) => hay.includes(t));

/** `text` as HTML with every place a search term is found marked
 * (<mark class="term-hit">), case ignored: which part of a row matched. */
export function markTerms(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  // A letter whose lower case is longer ("İ") would shift the places: unmarked.
  if (!terms.length || lower.length !== text.length) return esc(text);
  const hit = new Array<boolean>(text.length).fill(false);
  for (const t of terms) for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + t.length)) hit.fill(true, i, i + t.length);
  let out = "";
  for (let i = 0; i < text.length; ) {
    let j = i;
    while (j < text.length && hit[j] === hit[i]) j++;
    out += hit[i] ? `<mark class="term-hit">${esc(text.slice(i, j))}</mark>` : esc(text.slice(i, j));
    i = j;
  }
  return out;
}

/** Arrow keys between a search box and the list it filters: ↓ from the box
 * goes to the first item, ↑/↓ move between items, ↑ on the first item goes
 * back to the box. Items are re-read on every key (lists are redrawn). */
export function listKeys(search: HTMLInputElement, list: HTMLElement, itemSelector: string) {
  const items = () => [...list.querySelectorAll<HTMLElement>(itemSelector)];
  search.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown") return;
    const first = items()[0];
    if (!first) return;
    e.preventDefault();
    first.focus();
  });
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    if (e.key === "ArrowUp" && at === 0) return search.focus();
    all[Math.max(0, Math.min(all.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))].focus();
  });
}

/** A view's toolbar shows its buttons' captions only while they all fit; once
 * they do not, the minor captions go first (".bar-compact": the spans marked
 * "minor", on buttons whose icon is familiar), then the others one by one
 * from the bar's end ([data-bare], each button keeps its title: a bar a little
 * too narrow keeps most of them, the first buttons' longest), and then (a narrow split) the
 * last buttons move into a "더 보기" menu at the bar's end, each with its icon,
 * name and key. Measured, not a fixed width: the captions vary (a device's
 * name, a key mode), and buttons that shrank broke their captions over two
 * lines spilling out of the bar. Checked again when the bar resizes or a
 * caption or button changes. Returns the call that stops watching. */
export function fitToolbar(view: HTMLElement): () => void {
  const bar = view.querySelector<HTMLElement>(".view-bar");
  const actions = bar?.querySelector<HTMLElement>(".view-actions");
  if (!bar || !actions) return () => {};
  const over = () => actions.scrollWidth > actions.clientWidth + 1;
  // Shown only while some button is in it ([data-need]); the buttons moved
  // there are marked [data-over]. Data attributes, not the class: a change
  // to them must not start fit() again (the watch below).
  const more = h("button", { class: "tool bar-more", type: "button", title: "더 보기" });
  more.innerHTML = icon("Ellipsis", 15);
  actions.append(more);
  const fit = () => {
    // Off screen (a parked tab): nothing to measure until it is shown.
    if (!bar.clientWidth) return;
    bar.classList.remove("bar-compact");
    actions.querySelectorAll("[data-over]").forEach((el) => el.removeAttribute("data-over"));
    actions.querySelectorAll("[data-bare]").forEach((el) => el.removeAttribute("data-bare"));
    more.removeAttribute("data-need");
    if (over()) bar.classList.add("bar-compact");
    if (over()) {
      // The captions still shown, measured in one pass, then dropped from
      // the end until the room they free covers what does not fit (the
      // caption and the gap before it); checked once more after.
      const captioned = [...actions.querySelectorAll<HTMLElement>(".tool")].flatMap((b) => {
        const caption = b.querySelector<HTMLElement>(":scope > span");
        return caption && caption.offsetWidth > 0 ? [{ b, width: caption.offsetWidth + 5 }] : [];
      });
      let excess = actions.scrollWidth - actions.clientWidth;
      for (let i = captioned.length - 1; i >= 0 && excess > 0; i--) {
        captioned[i].b.setAttribute("data-bare", "");
        excess -= captioned[i].width;
      }
      for (let i = captioned.length - 1; i >= 0 && over(); i--) captioned[i].b.setAttribute("data-bare", "");
    }
    if (!over()) return;
    more.setAttribute("data-need", "");
    const shown = [...actions.children].filter((el): el is HTMLElement => el !== more && el instanceof HTMLElement && el.offsetWidth > 0);
    for (let i = shown.length - 1; i >= 0 && over(); i--) shown[i].setAttribute("data-over", "");
    // No divider left last, beside the menu.
    for (let i = shown.length - 1; i >= 0; i--) {
      if (shown[i].hasAttribute("data-over")) continue;
      if (shown[i].classList.contains("tool-sep")) shown[i].setAttribute("data-over", "");
      else break;
    }
  };
  more.addEventListener("click", () => {
    const r = more.getBoundingClientRect();
    const items = [...actions.querySelectorAll<HTMLButtonElement>("button[data-over]")].map((btn): MenuItem => {
      const title = btn.title || btn.getAttribute("aria-label") || "";
      // "찾기 (Ctrl+F)": the name, and the key as the item's hint (not a
      // remark in brackets: "(설정 파일을 붙여넣듯이)").
      const key = /^(.*?)\s*\(((?:Ctrl|Alt|Shift)\+[^()]*|F\d{1,2})\)$/.exec(title);
      const caption = btn.querySelector(":scope > span")?.textContent?.trim();
      return {
        label: caption || (key ? key[1] : title),
        hint: key?.[2],
        iconSvg: btn.querySelector("svg")?.outerHTML,
        disabled: btn.disabled,
        // Pressed where the menu was: a button that opens a menu of its own
        // places it by the button, which is not on screen.
        action: () =>
          setTimeout(() => {
            btn.getBoundingClientRect = () => r;
            try {
              btn.click();
            } finally {
              delete (btn as Partial<HTMLButtonElement>).getBoundingClientRect;
            }
          }),
      };
    });
    contextMenu(r.left, r.bottom + 4, items);
  });
  const sized = new ResizeObserver(fit);
  sized.observe(bar);
  // The whole bar, not only the buttons: a chip or state beside them that
  // grows ("받는 중 42%", "연결됨") takes their room without resizing the
  // bar. The bar's own attributes are skipped: they are fit()'s class.
  const changed = new MutationObserver((records) => {
    if (records.some((r) => r.target !== bar || r.type !== "attributes")) fit();
  });
  changed.observe(bar, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "class", "style"] });
  return () => {
    sized.disconnect();
    changed.disconnect();
  };
}

/** A toggle button's look ("on") and its state for screen readers, together. */
export function setPressed(el: Element | null, on: boolean) {
  if (!el) return;
  el.classList.toggle("on", on);
  el.setAttribute("aria-pressed", String(on));
}

export function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return JSON.stringify(err);
}

// ---- desktop notification & beep -----------------------------------------------

/** Ask for OS-notification permission, once, from a user gesture (a toggle). */
export function ensureNotifyPermission() {
  try {
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
  } catch {
    // No Notification API (or blocked): osNotify falls back to a toast.
  }
}

/** Show an OS notification when allowed, otherwise an in-app toast. `body`
 * is the user's text (a tab title), kept as written in the toast. `onClick`
 * (focus the tab that finished) runs when the notification is clicked. */
export function osNotify(title: string, body: string, onClick?: () => void) {
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      const n = new Notification(title, { body });
      n.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        onClick?.();
        n.close();
      };
      return;
    }
  } catch {
    // Fall through to the toast.
  }
  toast(`${title} — ${userText(body)}`, "info", 5000);
}

/** Whether osNotify shows a Windows notification (permission given), not a toast. */
export function canOsNotify(): boolean {
  try {
    return "Notification" in window && Notification.permission === "granted";
  } catch {
    return false;
  }
}

/** Flash the app's taskbar button until the window is brought to the front
 * (nothing when it is in front already). Best-effort. */
export function requestAttention() {
  if (document.hasFocus()) return;
  import("@tauri-apps/api/window")
    .then(({ getCurrentWindow, UserAttentionType }) => getCurrentWindow().requestUserAttention(UserAttentionType.Critical))
    .catch(() => {});
}

/** A short beep (trigger rules). Best-effort: silent when audio is unavailable. */
export function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880;
    gain.gain.value = 0.05;
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    osc.onended = () => void ctx.close();
  } catch {
    // No audio: a trigger beep is best-effort.
  }
}

// ---- modal ---------------------------------------------------------------------

// Open modals, topmost last. Only the topmost one reacts to Escape, and
// everything beneath it (the app and lower modals) is inert, so Tab cannot move
// focus — and typed keys — into a terminal behind the dialog.
const modalStack: { close: () => void; backdrop: HTMLElement }[] = [];

/** The lock screen covers everything: the app and every open dialog. */
let screenLocked = false;

/** Whether the lock screen is up (a message in the app would be under it). */
export function isScreenLocked(): boolean {
  return screenLocked;
}

export function setScreenLocked(locked: boolean) {
  screenLocked = locked;
  syncInert();
}

function syncInert() {
  const app = document.getElementById("app");
  app?.toggleAttribute("inert", screenLocked || modalStack.length > 0);
  modalStack.forEach((m, i) => m.backdrop.toggleAttribute("inert", screenLocked || i < modalStack.length - 1));
}

export interface ModalHandle {
  root: HTMLElement;
  body: HTMLElement;
  close: () => void;
}

/** Dispatched on the document whenever a modal opens. */
export const MODAL_OPENED = "bx-modal-opened";

/** Open a modal. `onClose` runs once when it is dismissed by any route. */
export function modal(opts: {
  title: string;
  icon?: string;
  body: string;
  footer?: string;
  width?: number;
  onClose?: () => void;
  /** Asked before Esc or a click outside dismisses the dialog (both easy to do
   * by accident); false keeps it open. Its own buttons and `close()` don't ask. */
  beforeDismiss?: () => boolean | Promise<boolean>;
}): ModalHandle {
  const backdrop = h("div", { class: "modal-backdrop" });
  const box = h(
    "div",
    { class: "modal", role: "dialog", "aria-modal": "true", style: `width:${opts.width ?? 460}px` },
    `<header class="modal-head">
        ${opts.icon ? `<span class="modal-icon">${icon(opts.icon, 18)}</span>` : ""}
        <h2>${esc(opts.title)}</h2>
        <button class="icon-btn" data-close title="닫기">${icon("X", 16)}</button>
     </header>
     <div class="modal-body">${opts.body}</div>
     ${opts.footer ? `<footer class="modal-foot">${opts.footer}</footer>` : ""}`,
  );
  backdrop.appendChild(box);
  document.body.appendChild(backdrop);
  addPasswordEyes(box);
  // Fields a dialog draws later (a form switched in, the vault's item picked):
  // theirs as soon as they appear. Only this dialog is watched, while it is open.
  const fieldWatch = new MutationObserver(() => addPasswordEyes(box));
  fieldWatch.observe(box, { childList: true, subtree: true });
  // Floating panels (a tab's notes) close: they would stay over the dialog.
  document.dispatchEvent(new Event(MODAL_OPENED));
  const returnFocus = document.activeElement as HTMLElement | null;
  requestAnimationFrame(() => backdrop.classList.add("show"));

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    modalStack.splice(modalStack.findIndex((m) => m.close === close), 1);
    syncInert();
    // Back to where focus was, also inside a dialog that opened this one
    // (it is active again by now).
    if (returnFocus?.isConnected) returnFocus.focus();
    document.removeEventListener("keydown", onKey, true);
    // Fading out, it no longer takes clicks: a click right after "닫기" (a
    // toolbar button, a session) goes to what is under it, not to the dimming.
    backdrop.classList.add("closing");
    backdrop.classList.remove("show");
    setTimeout(() => backdrop.remove(), 180);
    fieldWatch.disconnect();
    opts.onClose?.();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && modalStack[modalStack.length - 1]?.close === close) {
      e.stopPropagation();
      // Esc in a search box with text clears it first; the next Esc closes.
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type === "search" && t.value && backdrop.contains(t)) {
        e.preventDefault();
        t.value = "";
        t.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      // The same from a list of what was found (marked data-clears-search):
      // back to the dialog's search box, emptied.
      const box = t instanceof Element && t.closest("[data-clears-search]") ? backdrop.querySelector<HTMLInputElement>("input[type=search]") : null;
      if (box?.value) {
        e.preventDefault();
        box.value = "";
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.focus();
        return;
      }
      void dismiss();
    }
  };
  let asking = false;
  const dismiss = async () => {
    if (asking || closed) return;
    if (opts.beforeDismiss) {
      asking = true;
      let ok = false;
      try {
        ok = await opts.beforeDismiss();
      } catch (err) {
        // Kept open: input is not dropped because the check itself failed.
        console.error(err);
      } finally {
        asking = false;
      }
      if (!ok) return;
    }
    close();
  };
  modalStack.push({ close, backdrop });
  syncInert();
  document.addEventListener("keydown", onKey, true);
  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) void dismiss();
  });
  box.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  const first = box.querySelector<HTMLElement>("input:not([type=hidden]):not([disabled]), select, textarea");
  // Unless the caller already put the focus somewhere in the dialog.
  setTimeout(() => !box.contains(document.activeElement) && (first ?? box.querySelector<HTMLElement>(".btn-primary"))?.focus(), 30);
  return { root: box, body: box.querySelector(".modal-body")!, close };
}

/** The values a form's named fields show now (checkboxes as checked), to tell
 * whether the user changed any since an earlier reading. */
export function formValues(root: ParentNode): string {
  const fields = root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input[name], textarea[name], select[name]");
  return JSON.stringify(
    [...fields].map((f) => [f.name, f instanceof HTMLInputElement && (f.type === "checkbox" || f.type === "radio") ? f.checked : f.value]),
  );
}

/** Ask before a dialog with unsaved input closes (a modal's `beforeDismiss`). */
export function confirmDiscard(message = "저장하지 않은 내용이 있습니다. 저장하지 않고 닫을까요?", confirm = "저장하지 않고 닫기"): Promise<boolean> {
  return confirmDialog({ title: "저장하지 않은 변경 내용", message, confirm, danger: true, focusCancel: true });
}

/** Ask yes/no. Enter confirms. With `dontAsk`, a "don't ask again" box is
 * shown and `dontAsk` runs when the user confirms with it checked. */
export function confirmDialog(opts: {
  title: string;
  message: string;
  confirm?: string;
  danger?: boolean;
  icon?: string;
  dontAsk?: () => void;
  /** Label of the cancel button ("취소"); null: no cancel button (a notice). */
  cancel?: string | null;
  /** Start with the cancel button focused, so an Enter meant for something
   * else (a popup that appears while the user types) does not confirm. */
  focusCancel?: boolean;
  /** Aborted: the question went away (the connection attempt that asked it
   * ended); the dialog closes unanswered (false). */
  signal?: AbortSignal;
}): Promise<boolean> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve(false);
    let result = false;
    const m = modal({
      title: opts.title,
      icon: opts.icon ?? (opts.danger ? "TriangleAlert" : "Info"),
      body: `<div class="modal-text">${opts.message}</div>${
        opts.dontAsk ? `<label class="check dont-ask"><input type="checkbox" data-dont-ask/><span>다시 묻지 않기</span></label>` : ""
      }`,
      footer: `${opts.cancel === null ? "" : `<button class="btn" data-close>${esc(opts.cancel ?? "취소")}</button>`}
               <button class="btn ${opts.danger ? "btn-danger" : "btn-primary"}" data-ok>${esc(opts.confirm ?? "확인")}</button>`,
      onClose: () => resolve(result),
    });
    opts.signal?.addEventListener("abort", () => m.close(), { once: true });
    const ok = m.root.querySelector<HTMLButtonElement>("[data-ok]")!;
    const confirm = () => {
      if (result) return;
      result = true;
      if (m.root.querySelector<HTMLInputElement>("[data-dont-ask]")?.checked) opts.dontAsk?.();
      m.close();
    };
    ok.addEventListener("click", confirm);
    // Enter confirms, unless another button (Cancel, close) has the focus.
    m.root.addEventListener("keydown", (e) => {
      const button = (e.target as HTMLElement).closest("button");
      // A held Enter (auto-repeat) confirms nothing, not even by pressing the
      // focused button natively: only a fresh press does.
      if (e.key === "Enter" && e.repeat) return e.preventDefault();
      // Whichever button this Enter presses (Cancel too), its held repeats
      // must not reach the terminal the focus goes back to.
      if (e.key === "Enter" && !e.isComposing) swallowHeldEnter();
      if (e.key !== "Enter" || e.isComposing || (button && button !== ok)) return;
      e.preventDefault();
      confirm();
    });
    // At once: there must be no moment in which "confirm" has the focus when
    // the dialog should start on "cancel" (an Enter typed just then).
    ((opts.focusCancel && m.root.querySelector<HTMLElement>(".btn[data-close]")) || ok).focus();
  });
}

/** Ask the user to pick one of several actions. Resolves with the chosen value, or null when dismissed. */
export function choiceDialog(opts: {
  title: string;
  message: string;
  icon?: string;
  choices: { value: string; label: string; kind?: "primary" | "danger" }[];
  /** Wider than a modal's own, for several choices (their labels longer in other languages). */
  width?: number;
}): Promise<string | null> {
  return new Promise((resolve) => {
    let result: string | null = null;
    const m = modal({
      title: opts.title,
      icon: opts.icon ?? "Info",
      ...(opts.width ? { width: opts.width } : {}),
      body: `<div class="modal-text">${opts.message}</div>`,
      footer: `<button class="btn" data-close>취소</button>${opts.choices
        .map((c) => `<button class="btn ${c.kind === "primary" ? "btn-primary" : c.kind === "danger" ? "btn-danger" : ""}" data-choice="${esc(c.value)}">${esc(c.label)}</button>`)
        .join("")}`,
      onClose: () => resolve(result),
    });
    m.root.querySelectorAll<HTMLElement>("[data-choice]").forEach((b) =>
      b.addEventListener("click", () => {
        result = b.dataset.choice!;
        m.close();
      }),
    );
  });
}

/** "Caps Lock is on" under any password box being typed in (a login, the
 * master password, the vault, an API key): a password typed so fails as a
 * wrong one, and a user name typed so goes in in capitals. Installed once for
 * the whole page (main.ts); the hint goes right after the box's field. */
/** A dialog password box the eye button goes with: the last thing in its
 * labelled field, so the button sits over the box (see .pw-eye). */
const PASSWORD_FIELD = ".field > input[type=password]:last-child";

/** An eye button in each password box of a dialog: shows what was typed (a
 * mistyped password is the commonest failed login) and hides it again. Once
 * per box: with the button after it, the box is no longer its field's last child. */
function addPasswordEyes(root: ParentNode) {
  for (const input of root.querySelectorAll<HTMLInputElement>(PASSWORD_FIELD)) {
    const eye = h("button", { type: "button", class: "pw-eye", tabindex: "-1", title: "비밀번호 보기", "aria-pressed": "false" }, icon("Eye", 15));
    // The caret stays in the box.
    eye.addEventListener("mousedown", (e) => e.preventDefault());
    eye.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      eye.innerHTML = icon(show ? "EyeOff" : "Eye", 15);
      eye.title = show ? "비밀번호 숨기기" : "비밀번호 보기";
      eye.setAttribute("aria-pressed", String(show));
      input.focus();
    });
    input.after(eye);
  }
}

/** A field whose value stopped a dialog's action: outlined red and focused,
 * so the fix is where the eye already is (the toast says what is wrong). The
 * mark goes once the field is changed. */
/** A row of tab buttons ([role=tab] in a [role=tablist]), or of choices
 * ([role=radio] in a [role=radiogroup]): ← → move to the next one and
 * choose it, as tabs and option buttons do. */
export function tabArrows(list: HTMLElement) {
  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const tabs = [...list.querySelectorAll<HTMLButtonElement>(":is([role=tab], [role=radio]):not([disabled])")];
    const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    const next = tabs[(at + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    next.click();
    // On the tab still: choosing one may move the focus to its first field,
    // which suits a click. (A row drawn anew focuses its chosen tab itself.)
    if (next.isConnected) next.focus();
  });
}

export function flagField(el: HTMLInputElement | HTMLSelectElement | null | undefined) {
  if (!el) return;
  el.classList.add("field-error");
  el.addEventListener("input", () => el.classList.remove("field-error"), { once: true });
  el.focus();
}

export function installCapsLockHint() {
  let hint: HTMLElement | null = null;
  const place = (box: HTMLInputElement) => {
    hint ??= h("p", { class: "caps-hint" }, `${icon("TriangleAlert", 13)}Caps Lock이 켜져 있습니다`);
    const after = box.closest<HTMLElement>("label.field, .field") ?? box;
    if (after.nextElementSibling !== hint) after.after(hint);
    hint.hidden = false;
  };
  const isPassword = (t: EventTarget | null): t is HTMLInputElement => t instanceof HTMLInputElement && t.type === "password";
  // Caps Lock as the last key or click anywhere told it (a focus change does
  // not): a password box opened with it already on is told at once.
  let capsOn = false;
  const check = (e: KeyboardEvent) => {
    capsOn = e.getModifierState("CapsLock");
    // Typing anywhere else puts it away too (a focus change may go unseen).
    if (isPassword(e.target) && capsOn) place(e.target);
    else if (hint) hint.hidden = true;
  };
  document.addEventListener("keydown", check, true);
  document.addEventListener("keyup", check, true);
  document.addEventListener("mousedown", (e) => (capsOn = e.getModifierState("CapsLock")), true);
  document.addEventListener("focusin", (e) => {
    if (isPassword(e.target) && capsOn) place(e.target);
  }, true);
  document.addEventListener("focusout", (e) => {
    if (hint && isPassword(e.target)) hint.hidden = true;
  }, true);
}

export function promptDialog(opts: {
  title: string;
  label: string;
  value?: string;
  /** An example in the empty box ("예: show ip interface brief"). */
  placeholder?: string;
  type?: string;
  confirm?: string;
  icon?: string;
  extra?: string;
  /** Called as the user types (e.g. to update a preview inside `extra`). */
  onInput?: (value: string, form: HTMLElement) => void;
  /** What is wrong with the entry, if anything: a message, shown, or the box
   * to fill next, focused. Either way the dialog stays open with what was
   * typed (nothing to type again). */
  validate?: (value: string, form: HTMLElement) => string | HTMLElement | null;
}): Promise<{ value: string; form: HTMLElement } | null> {
  return new Promise((resolve) => {
    let result: { value: string; form: HTMLElement } | null = null;
    const m = modal({
      title: opts.title,
      icon: opts.icon ?? "Pencil",
      body: `<form class="form" data-form>
               <label class="field"><span>${esc(opts.label)}</span>
               <input name="v" type="${opts.type ?? "text"}" value="${esc(opts.value ?? "")}"${opts.placeholder ? ` placeholder="${esc(opts.placeholder)}"` : ""} autocomplete="off" spellcheck="false"/></label>
               ${opts.extra ?? ""}
             </form>`,
      footer: `<button class="btn" data-close>취소</button>
               <button class="btn btn-primary" data-ok>${esc(opts.confirm ?? "확인")}</button>`,
      onClose: () => resolve(result),
    });
    const form = m.root.querySelector<HTMLFormElement>("[data-form]")!;
    const input = form.querySelector<HTMLInputElement>("input[name=v]")!;
    if (opts.onInput) input.addEventListener("input", () => opts.onInput!(input.value, form));
    setTimeout(() => input.select(), 40);
    const submit = () => {
      const problem = opts.validate?.(input.value, form);
      if (problem instanceof HTMLElement) return void problem.focus();
      if (problem) {
        toast(problem, "warn");
        return void input.focus();
      }
      result = { value: input.value, form };
      m.close();
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    enterSubmits(form, submit);
    m.root.querySelector("[data-ok]")!.addEventListener("click", submit);
  });
}

/** Enter in any text box of `form` runs `submit`. A form whose button is in
 * the dialog's footer has no submit button of its own, and the browser
 * submits such a form on Enter only while it has a single text box. Not the
 * Enter that ends Korean (IME) composition, and not in a text area. */
export function enterSubmits(form: HTMLElement, submit: () => void) {
  form.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (!(e.target instanceof HTMLInputElement) || ["checkbox", "radio", "button", "submit", "file"].includes(e.target.type)) return;
    e.preventDefault();
    // A held Enter (auto-repeat) submits nothing: only a fresh press does.
    if (e.repeat) return;
    swallowHeldEnter();
    submit();
  });
}

/** After an Enter that closed a dialog: while that key is still held, its
 * auto-repeats go nowhere, not into the terminal the focus returns to (where
 * each would run whatever is on the line). Ends when the key is let go. */
export function swallowHeldEnter() {
  const repeat = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !e.repeat) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const done = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== "Enter") return;
    window.removeEventListener("keydown", repeat, true);
    window.removeEventListener("keyup", done, true);
    window.removeEventListener("blur", done);
  };
  window.addEventListener("keydown", repeat, true);
  window.addEventListener("keyup", done, true);
  // A key let go elsewhere (the window lost the focus) sends no keyup here.
  window.addEventListener("blur", done);
}

// ---- context menu ----------------------------------------------------------------

export interface MenuItem {
  label: string;
  icon?: string;
  /** In place of `icon`: an icon of the app's own markup, as it is (a toolbar
   * button's, in that toolbar's "더 보기" menu). */
  iconSvg?: string;
  action?: () => void;
  danger?: boolean;
  disabled?: boolean;
  hint?: string;
  /** The label is the user's own text (a name, a path): shown as it is, never translated. */
  userLabel?: boolean;
  /** The hint is such text too (a command): never translated. */
  userHint?: boolean;
  /** One of a set of choices (a sort order, a quality): marked chosen or not,
   * with a check or a circle, and told so to a screen reader. */
  checked?: boolean;
  /** Not an action but a heading over the items after it (a group's name, what
   * an address is): shown plainly, not as a greyed-out item, and skipped by
   * the arrow keys. */
  heading?: boolean;
  /** More words a menu's filter box finds the item by (an address), never shown. */
  search?: string;
}

/** The open context menu's close: there is one at a time. */
let openMenuClose: (() => void) | null = null;

/** Close the context menu that is open, if any, listeners and all (a new
 * menu replaces it; the lock screen hides it). */
export function closeContextMenu() {
  openMenuClose?.();
}

/** `filter`: a search box over the items, with that placeholder, which takes
 * the focus (a long list opened on purpose, such as the open tabs): typing
 * narrows the items by their words as shown and their `search` words, Enter
 * picks the first one left, ↓ goes into the list. */
export function contextMenu(x: number, y: number, items: (MenuItem | "-")[], opts: { filter?: string } = {}) {
  closeContextMenu();
  const menu = h("div", { class: "ctx-menu", role: "menu" });
  const filterBox = opts.filter
    ? h("input", { type: "search", class: "list-search ctx-filter", placeholder: opts.filter, "aria-label": opts.filter, spellcheck: "false", autocomplete: "off" })
    : null;
  if (filterBox) menu.appendChild(filterBox);
  const extra = new Map<HTMLElement, string>();
  for (const item of items) {
    if (item === "-") {
      menu.appendChild(h("div", { class: "ctx-sep" }));
      continue;
    }
    if (item.heading) {
      menu.appendChild(
        h("div", { class: "ctx-head", role: "presentation" }, `${item.icon ? icon(item.icon, 13) : ""}<span${item.userLabel ? " data-i18n-skip" : ""}>${esc(item.label)}</span>`),
      );
      continue;
    }
    const choice = item.checked !== undefined;
    const ico = item.icon ?? (choice ? (item.checked ? "Check" : "Circle") : undefined);
    const btn = h(
      "button",
      { class: `ctx-item${item.danger ? " danger" : ""}`, role: choice ? "menuitemradio" : "menuitem", ...(choice ? { "aria-checked": String(item.checked) } : {}) },
      `${item.iconSvg ?? (ico ? icon(ico, 15) : '<span class="ico-pad"></span>')}<span${item.userLabel ? " data-i18n-skip" : ""}>${esc(item.label)}</span>${
        // A word hint ("포트 포워딩") reads better in the UI font than in the
        // monospace one meant for commands and keys.
        // A command stays in the monospace font, Korean names in it or not.
        item.hint ? `<kbd${/[가-힣]/.test(item.hint) && !item.userHint ? ' class="word"' : ""}${item.userHint ? " data-i18n-skip" : ""}>${esc(item.hint)}</kbd>` : ""
      }`,
    );
    if (item.disabled) btn.setAttribute("disabled", "");
    if (item.search) extra.set(btn, item.search.toLowerCase());
    btn.addEventListener("click", () => {
      close();
      item.action?.();
    });
    menu.appendChild(btn);
  }
  if (filterBox) {
    const none = h("div", { class: "ctx-none", role: "presentation" }, "일치하는 항목이 없습니다");
    none.hidden = true;
    menu.appendChild(none);
    filterBox.addEventListener("input", () => {
      const words = filterBox.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      let shown = 0;
      // The words as shown (in the language on screen), read when typed: a menu is short.
      for (const b of menu.querySelectorAll<HTMLElement>(".ctx-item")) {
        const hay = `${b.textContent ?? ""} ${extra.get(b) ?? ""}`.toLowerCase();
        b.hidden = !words.every((w) => hay.includes(w));
        if (!b.hidden) shown++;
      }
      menu.querySelectorAll<HTMLElement>(".ctx-sep, .ctx-head").forEach((el) => (el.hidden = words.length > 0));
      none.hidden = shown > 0;
    });
    filterBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        enabledItems()[0]?.click();
      }
    });
  }
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  // Never past the top or left edge: a menu taller than the window scrolls.
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 8))}px`;
  const opener = document.activeElement as HTMLElement | null;
  filterBox?.focus();
  const enabledItems = () => [...menu.querySelectorAll<HTMLButtonElement>(".ctx-item:not([disabled]):not([hidden])")];
  const close = () => {
    if (openMenuClose === close) openMenuClose = null;
    const hadFocus = menu.contains(document.activeElement);
    menu.remove();
    window.removeEventListener("mousedown", dismiss, true);
    window.removeEventListener("keydown", dismiss, true);
    window.removeEventListener("blur", dismiss);
    // Keyboard use: hand focus back to whatever opened the menu.
    if (hadFocus && opener?.isConnected) opener.focus?.();
  };
  const dismiss = (e: Event) => {
    // Taken off the page some other way: only stop listening, and let the
    // key or click through (an Esc it swallowed would be lost to a dialog
    // or to the terminal).
    if (!menu.isConnected) return close();
    if (e instanceof KeyboardEvent) {
      // Esc closes the menu only: not the dialog it was opened in, and it
      // is not sent on to a terminal under it either.
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return close();
      }
      // Arrow / Home / End move a roving focus through the enabled items; the
      // focused <button> activates on Enter or Space by itself. The menu is not
      // focused on open, so a mouse user is never pulled into it.
      const inFilter = !!filterBox && document.activeElement === filterBox;
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) && !(inFilter && (e.key === "Home" || e.key === "End"))) {
        const list = enabledItems();
        if (!list.length) return;
        e.preventDefault();
        const at = list.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          e.key === "Home" ? 0
          : e.key === "End" ? list.length - 1
          : at < 0 ? (e.key === "ArrowDown" ? 0 : list.length - 1)
          : (at + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
        list[next]?.focus();
        return;
      }
      // Typeahead: a letter jumps to the next item starting with it. Only while
      // the menu has the focus, so typing into a terminal is never taken.
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && menu.contains(document.activeElement) && !inFilter) {
        const list = enabledItems();
        const ch = e.key.toLocaleLowerCase();
        const at = list.indexOf(document.activeElement as HTMLButtonElement);
        for (let i = 1; i <= list.length; i++) {
          const b = list[(at + i) % list.length];
          if (b.textContent?.trim().toLocaleLowerCase().startsWith(ch)) {
            e.preventDefault();
            b.focus();
            break;
          }
        }
      }
      return;
    }
    if (e.type === "mousedown" && menu.contains(e.target as Node)) return;
    close();
  };
  openMenuClose = close;
  // Listening from the next turn, so the click that opened it does not close
  // it; not at all when it was closed (or replaced) before that.
  setTimeout(() => {
    if (!menu.isConnected) return;
    window.addEventListener("mousedown", dismiss, true);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("blur", dismiss);
  });
}

let filterClearWired = false;
/** The x that empties a list's filter box (.pane-filter), shown once
 * something is typed in it: as the input event of typing, so each list
 * filters again its own way. One listener for all of them. */
export function filterClear(): string {
  if (!filterClearWired) {
    filterClearWired = true;
    document.addEventListener("click", (e) => {
      const input = (e.target as Element | null)?.closest?.(".pane-filter .search-clear")?.closest(".pane-filter")?.querySelector("input");
      if (!input) return;
      e.preventDefault();
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    });
  }
  return `<button type="button" class="search-clear" tabindex="-1" title="필터 지우기">${icon("X", 13)}</button>`;
}
