// Full screen: the app window over the whole monitor, its own chrome (top bar,
// session list, tab bar, status bar) hidden, each view keeping its own bar
// (where a remote desktop's "전체 화면 끝내기" is: its screen takes every key,
// F11 too). The class on #app is the one state the CSS reads.

import { isTauri } from "./api";
import { icon } from "./icons";
import { toast } from "./ui";

const app = () => document.getElementById("app")!;
export const isFullscreen = () => app().classList.contains("fullscreen");

/** Leaving it another way (Windows' own keys, a second monitor's snap): the
 * chrome comes back with the window. Watched once, from the first use. */
let watching = false;
async function watchWindow() {
  if (watching || !isTauri) return;
  watching = true;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  await win.onResized(async () => {
    if (isFullscreen() && !(await win.isFullscreen().catch(() => true))) {
      app().classList.remove("fullscreen");
      syncButtons();
    }
  });
}

// In a browser (the dev preview), Esc ends the page's full screen.
if (!isTauri)
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && isFullscreen()) {
      app().classList.remove("fullscreen");
      syncButtons();
    }
  });

let told = false;
export async function setFullscreen(on: boolean) {
  app().classList.toggle("fullscreen", on);
  syncButtons();
  if (isTauri) {
    void watchWindow();
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setFullscreen(on).catch(() => {});
  } else if (on) await document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  // Once a run: how to come back (nothing on screen says it otherwise).
  if (on && !told) {
    told = true;
    toast("전체 화면입니다. F11을 누르거나 위쪽 막대의 \"전체 화면 끝내기\"를 누르면 돌아갑니다", "info", 6000);
  }
}
export const toggleFullscreen = () => void setFullscreen(!isFullscreen());

/** What a view bar's button shows: one icon and one caption (the bar's
 * fitting drops captions and moves buttons to its menu by those). */
const buttonInner = () =>
  isFullscreen() ? `${icon("Minimize2", 15)}<span>전체 화면 끝내기</span>` : `${icon("Fullscreen", 15)}<span class="minor">전체 화면</span>`;
/** Every view's button, parked tabs' too, after a change. */
function syncButtons() {
  for (const b of document.querySelectorAll<HTMLElement>('[data-act="fullscreen"]')) {
    b.innerHTML = buttonInner();
    b.setAttribute("aria-pressed", String(isFullscreen()));
  }
}

/** The button on a view's bar (its view handles data-act="fullscreen"). */
export const FULLSCREEN_BUTTON = () =>
  `<button class="tool fs-toggle" data-act="fullscreen" aria-pressed="${isFullscreen()}" title="앱 화면을 모니터 전체로 넓힙니다 (세션 목록·탭 줄·상태 표시줄을 숨김). 다시 누르면 돌아갑니다">${buttonInner()}</button>`;
