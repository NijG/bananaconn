// Home screen shown when no tabs are open.

// The app icon itself (an emoji would look different on every Windows version).
import icon48 from "./assets/app-icon-48.png";
import icon96 from "./assets/app-icon-96.png";
import { icon } from "./icons";
import { endpoint, PROTOCOLS, type Protocol, type Session } from "./model";

/** New-connection cards grouped by what the user wants to do, so a first-time
 * user picks by intent instead of memorizing protocol acronyms. */
const PROTO_GROUPS: { label: string; protos: Protocol[] }[] = [
  { label: "터미널", protos: ["ssh", "telnet", "serial"] },
  { label: "파일 전송", protos: ["sftp", "ftp", "ftps", "tftp"] },
  { label: "원격 화면", protos: ["rdp", "vnc"] },
];
import { ACTIONS, bindings } from "./keymap";
import { pinSessions, state, subscribe } from "./store";
import { copyAddresses } from "./clipboard";

/** The shortcuts the home screen lists (their current keys). */
const HOME_KEYS = ["app.commandPalette", "app.newSession", "app.quickConnect", "tab.next", "tab.close", "term.find", "app.toggleSidebar", "app.settings"];
import { contextMenu, esc, relativeTime } from "./ui";
import { natural } from "./sessionOrder";
import { clearDeviceAlert, deviceAlert, deviceAlertAt, onDeviceAlerts } from "./deviceAlerts";
import { lastConnect } from "./connectLog";
import { openConnectHistory } from "./connectHistoryView";

/** One session on the home screen; `aside`: text on the right, if any;
 * `alert`: what went wrong with its device (a mark and its tooltip). */
/** `failed`: its last connection attempt never connected (connectLog.ts). */
function sessionButton(s: Session, aside: string, alert?: string, failed = false): string {
  const info = PROTOCOLS[s.protocol];
  // What a click does, and the menu a right click has (edit, copy, pin);
  // a device's alert in its place, which is what matters then.
  const tip = alert ?? "누르면 연결합니다 · 마우스 오른쪽 버튼: 세션 편집·주소 복사·홈 화면에 고정";
  return `<button class="recent-item${alert ? " alerted" : ""}" data-id="${s.id}" style="--proto:${info.color}" title="${esc(tip)}">
    <span class="proto-ico">${icon(info.icon, 16)}</span>
    <span class="ri-text" data-i18n-skip><b>${esc(s.name)}</b><small>${esc(endpoint(s))}</small></span>
    ${failed ? `<span class="ri-fail" title="마지막 연결 시도에서 연결하지 못했습니다">연결하지 못함</span>` : ""}${aside ? `<span class="ri-time">${aside}</span>` : ""}${alert ? `<span class="ri-alert">${icon("TriangleAlert", 14)}</span>` : ""}</button>`;
}

export function mountHome(
  root: HTMLElement,
  actions: { create(p: Protocol): void; connect(s: Session): void; edit(s: Session): void; vault(): void },
) {
  const render = () => {
    // Pinned from the session's menu, by name: a fixed place, unlike recent.
    // Devices that sent a Syslog alert or stopped answering a continuous ping (deviceAlerts.ts): first.
    const marked = state.sessions.filter((s) => deviceAlert(s.host)).sort((a, b) => deviceAlertAt(b.host) - deviceAlertAt(a.host));
    const alerted = marked.slice(0, 6);
    const pinned = state.sessions.filter((s) => s.pinned).sort((a, b) => natural.compare(a.name, b.name));
    const recent = [...state.sessions]
      .filter((s) => s.lastUsed)
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
      .slice(0, 6);
    root.innerHTML = `<div class="home-inner">
        <header class="home-hero">
          <div class="hero-mark"><img src="${icon48}" srcset="${icon48} 1x, ${icon96} 2x" width="48" height="48" alt="" draggable="false" /></div>
          <div><h1><span class="brand-y">Banana</span><span class="brand-c">Conn</span><span class="brand-x">.</span></h1><p>SSH · Telnet · SFTP · FTP · FTPS · TFTP · RDP · VNC를 한 곳에서</p></div>
        </header>
        <section>
          <h3>새 연결</h3>
          <p class="muted small home-quick-hint">${esc(bindings("app.quickConnect")[0] ? `맨 위 빠른 연결 칸(${bindings("app.quickConnect")[0]})에 user@host나 저장한 세션 이름을 입력하면 바로 연결됩니다. 아니면 아래에서 고르세요.` : "맨 위 빠른 연결 칸에 user@host나 저장한 세션 이름을 입력하면 바로 연결됩니다. 아니면 아래에서 고르세요.")}</p>
          ${PROTO_GROUPS.map(
            (grp) => `<div class="proto-group"><h4 class="proto-group-title">${grp.label}</h4>
            <div class="proto-cards">${grp.protos
              .map((p) => {
                const info = PROTOCOLS[p];
                return `<button class="proto-card" data-create="${p}" style="--proto:${info.color}">
                <span class="pc-icon">${icon(info.icon, 22)}</span><b>${info.label}</b><small>${info.desc}</small></button>`;
              })
              .join("")}</div></div>`,
          ).join("")}
        </section>
        <div class="home-cols">
          <section>
            ${
              alerted.length
                ? `<h3>주의가 필요한 장비</h3><div class="recent">${alerted.map((s) => sessionButton(s, "", deviceAlert(s.host))).join("")}</div>${
                    marked.length > alerted.length ? `<p class="muted small">${esc(`외 ${marked.length - alerted.length}개`)}</p>` : ""
                  }`
                : ""
            }
            ${
              pinned.length
                ? `<h3>고정한 세션</h3><div class="recent">${pinned.map((s) => sessionButton(s, "")).join("")}</div>`
                : ""
            }
            <h3 class="home-h3-row"><span>최근 연결</span>${
              // Every session's connections, newest first (the palette's "전체 연결 기록"): found from here too.
              // Cheap (the cached newest record of each saved session), and none for
              // a history that is all deleted sessions' (the dialog would be empty).
              state.sessions.some((s) => lastConnect(s.id)) ? `<button type="button" class="home-h3-link" data-history>${icon("History", 13)}<span>전체 연결 기록</span></button>` : ""
            }</h3>
            ${
              recent.length
                ? `<div class="recent">${recent.map((s) => sessionButton(s, relativeTime(s.lastUsed), undefined, lastConnect(s.id)?.how === "failed")).join("")}</div>`
                : `<p class="muted">아직 연결한 세션이 없습니다. 위에서 프로토콜을 골라 시작하세요.</p>`
            }
          </section>
          <section>
            <h3>단축키</h3>
            <dl class="keys">${HOME_KEYS.map((id) => {
              const keys = bindings(id);
              const label = ACTIONS.find((a) => a.id === id)?.label ?? id;
              // The first key only: a second one ("Ctrl+F4 · Ctrl+Shift+W") widened the
              // key column until each name broke over three lines. All are in its title
              // and in the shortcut settings.
              return keys.length
                ? `<dt${keys.length > 1 ? ` title="${esc(keys.join(" · "))}" data-i18n-skip` : ""}>${keys[0].split("+").map((p) => `<kbd>${esc(p)}</kbd>`).join("+")}</dt><dd>${esc(label)}</dd>`
                : "";
            }).join("")}</dl>
            <div class="row"><button class="btn" data-shortcuts>${icon("Keyboard", 14)}단축키 설정</button>
              <button class="btn" data-vault title="비밀번호·키를 안전하게 저장해 두고 접속할 때 다시 쓰기">${icon("KeyRound", 14)}자격 증명 보관함</button></div>
          </section>
        </div>
      </div>`;
    root.querySelectorAll<HTMLElement>("[data-create]").forEach((b) =>
      b.addEventListener("click", () => actions.create(b.dataset.create as Protocol)),
    );
    root.querySelectorAll<HTMLElement>("[data-id]").forEach((b) =>
      b.addEventListener("click", () => {
        const s = state.sessions.find((x) => x.id === b.dataset.id);
        if (s) actions.connect(s);
      }),
    );
    // The same few actions the session's menu in the tree has, so a pinned
    // session can be unpinned where it is shown.
    root.querySelectorAll<HTMLElement>("[data-id]").forEach((b) =>
      b.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const s = state.sessions.find((x) => x.id === b.dataset.id);
        if (!s) return;
        // The Menu key reports no pointer position: open at the button.
        const r = b.getBoundingClientRect();
        const [x, y] = e.clientX || e.clientY ? [e.clientX, e.clientY] : [r.left + 24, r.bottom];
        contextMenu(x, y, [
          { label: "연결", icon: "Play", action: () => actions.connect(s) },
          { label: "세션 편집…", icon: "Pencil", action: () => actions.edit(s) },
          { label: "주소 복사", icon: "ClipboardList", action: () => void copyAddresses([s]) },
          ...(deviceAlert(s.host) ? [{ label: "경고 표시 지우기", icon: "BellOff", action: () => clearDeviceAlert(s.host) }] : []),
          s.pinned
            ? { label: "홈 화면 고정 해제", icon: "PinOff", action: () => void pinSessions([s.id], false) }
            : { label: "홈 화면에 고정", icon: "Pin", action: () => void pinSessions([s.id], true) },
        ]);
      }),
    );
    root.querySelector("[data-history]")?.addEventListener("click", () => openConnectHistory(undefined, (s) => actions.connect(s)));
    root.querySelector("[data-vault]")!.addEventListener("click", () => actions.vault());
    root.querySelector("[data-shortcuts]")!.addEventListener("click", () => void import("./shortcuts").then((m) => m.openShortcuts()));
  };
  // No point re-rendering the home screen while it is hidden behind tabs; the
  // observer below re-renders it when it is shown again.
  const renderIfShown = () => {
    if (!root.hidden) render();
  };
  subscribe("sessions", renderIfShown);
  onDeviceAlerts(renderIfShown);
  // The shortcut list follows the user's keys.
  subscribe("settings", renderIfShown);
  // Shown again after the last tab closed: "방금 전" from an hour ago must be
  // recomputed. The workspace shows it by clearing `hidden`.
  new MutationObserver(() => {
    if (!root.hidden) render();
  }).observe(root, { attributes: true, attributeFilter: ["hidden"] });
  // While the home screen stays open (no tabs), keep the "N분 전" times honest.
  // Only the time text is touched — order and focus are left alone; the i18n
  // walker translates the new Korean text as it does on a full render.
  setInterval(() => {
    if (root.hidden) return;
    const recent = [...state.sessions]
      .filter((s) => s.lastUsed)
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
      .slice(0, 6);
    root.querySelectorAll<HTMLElement>(".recent-item .ri-time").forEach((el, i) => {
      const t = relativeTime(recent[i]?.lastUsed ?? null);
      if (el.textContent !== t) el.textContent = t;
    });
  }, 60000);
  render();
}
