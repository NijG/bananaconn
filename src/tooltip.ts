// Tooltips for every element with a title: shown almost at once, under the
// element, in the app's own style. The native tooltip waits about a second
// and a first-time user hovering an icon-only button needs the name now.
//
// The title stays the element's own: it is lifted off only while the mouse is
// over the element (so the native one does not show as well) and put back as
// soon as it leaves, unless the app gave the element a new title meanwhile.
// One listener for the whole document; nothing is done per element up front.

/** The first tooltip waits this long (a mouse passing over shows none); while
 * one was shown a moment ago, the next shows at once. */
const FIRST_MS = 220;
const WARM_MS = 700;

let tip: HTMLElement | null = null;
let owner: Element | null = null;
let lifted = "";
let timer = 0;
let shownAt = 0;
// Where the pointer came onto the owner, and the check that it still exists.
let atX = 0;
let atY = 0;
let watch = 0;

function lift(el: Element): string {
  const t = el.getAttribute("title") ?? "";
  el.removeAttribute("title");
  return t;
}

function putBack() {
  if (owner && lifted && !owner.hasAttribute("title")) owner.setAttribute("title", lifted);
  owner = null;
  lifted = "";
}

function hide() {
  clearTimeout(timer);
  timer = 0;
  clearInterval(watch);
  watch = 0;
  if (tip?.isConnected) {
    tip.remove();
    shownAt = performance.now();
  }
  putBack();
}

function show(el: Element, text: string) {
  if (!el.isConnected) return;
  tip ??= Object.assign(document.createElement("div"), { className: "fast-tip" });
  tip.setAttribute("role", "tooltip");
  tip.textContent = text;
  document.body.append(tip);
  const r = el.getBoundingClientRect();
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const left = Math.max(6, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 6));
  // Under the element, or above it near the bottom of the window.
  const top = r.bottom + 6 + h <= window.innerHeight - 4 ? r.bottom + 6 : Math.max(4, r.top - 6 - h);
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  // Its element can go without the pointer leaving it (a dialog closed, a row
  // or the status bar drawn again), and no mouseout then puts the tip away:
  // looked at while shown, it follows the element now under the pointer.
  watch ||= window.setInterval(follow, 400);
}

function follow() {
  if (owner?.isConnected) return;
  const el = document.elementFromPoint(atX, atY)?.closest("[title]");
  const text = el?.getAttribute("title")?.trim();
  if (!el || !text || el.closest("[data-own-tip], .xterm, .cm-editor")) return hide();
  owner = el;
  lifted = lift(el);
  show(el, text);
}

function over(e: MouseEvent) {
  const target = e.target as Element | null;
  // Within the element the tip is for (its title lifted off meanwhile).
  if (owner && target && owner.contains(target)) return;
  const el = target?.closest?.("[title]");
  if (el === owner) return;
  // Onto a part without a tooltip: one still showing is for an element that
  // went away under the pointer (no mouseout came for it).
  hide();
  if (!el) return;
  atX = e.clientX;
  atY = e.clientY;
  // Parts that show their own card (the session list) or are user content.
  if (el.closest("[data-own-tip], .xterm, .cm-editor")) return;
  const text = el.getAttribute("title")?.trim();
  if (!text) return;
  owner = el;
  lifted = lift(el);
  const wait = performance.now() - shownAt < WARM_MS ? 0 : FIRST_MS;
  timer = window.setTimeout(() => show(el, text), wait);
}

function out(e: MouseEvent) {
  if (!owner) return;
  const to = e.relatedTarget as Node | null;
  if (to && owner.contains(to)) return;
  hide();
}

/** Once, at start-up. */
export function installFastTips() {
  document.addEventListener("mouseover", over, { passive: true });
  document.addEventListener("mouseout", out, { passive: true });
  // Clicking, typing, scrolling or leaving the window puts it away.
  for (const type of ["mousedown", "keydown", "wheel"]) document.addEventListener(type, hide, { capture: true, passive: true });
  document.addEventListener("scroll", hide, { capture: true, passive: true });
  window.addEventListener("blur", hide);
}
