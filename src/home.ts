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

/** The tools that are not a connection, under the cards too: the toolbar's
 * icons alone (their names hidden in a narrow window) left a first-time user
 * to find them by chance. */
export type HomeTool = "net" | "tunnel" | "server" | "syslog";
const TOOLS: { id: HomeTool; label: string; desc: string; icon: string; color: string }[] = [
  { id: "net", label: "네트워크 도구", desc: "ping·경로 추적·포트·DNS·IP 스캔", icon: "Activity", color: "#34d399" },
  { id: "tunnel", label: "SSH 터널", desc: "포트 포워딩", icon: "Waypoints", color: "#818cf8" },
  { id: "server", label: "파일 서버", desc: "FTP·TFTP·HTTP로 이 PC 폴더 공유", icon: "Server", color: "#fbbf24" },
  { id: "syslog", label: "Syslog 수신", desc: "장비 로그 받기", icon: "ScrollText", color: "#f87171" },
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
import { forgetLastTabs, lastTabs } from "./lastTabs";
import type { Layout } from "./workspace";

/** One session on the home screen; `aside`: text on the right, if any;
 * `alert`: what went wrong with its device (a mark and its tooltip). */
/** `failed`: its last connection attempt never connected (connectLog.ts). */
function sessionButton(s: Session, aside: string, alert?: string, failed = false): string {
  const info = PROTOCOLS[s.protocol];
  // What a click does, and the menu a right click has (edit, copy, pin);
  // a device's alert in its place, which is what matters then.
  const tip =
    alert ?? (s.pinned ? "누르면 연결합니다 · 마우스 오른쪽 버튼: 세션 편집·주소 복사·홈 화면 고정 해제" : "누르면 연결합니다 · 마우스 오른쪽 버튼: 세션 편집·주소 복사·홈 화면에 고정");
  return `<button class="recent-item${alert ? " alerted" : ""}" data-id="${s.id}" style="--proto:${info.color}" title="${esc(tip)}">
    <span class="proto-ico">${icon(info.icon, 16)}</span>
    <span class="ri-text" data-i18n-skip><b>${esc(s.name)}</b><small>${esc(endpoint(s))}</small></span>
    ${failed ? `<span class="ri-fail" title="마지막 연결 시도에서 연결하지 못했습니다">연결하지 못함</span>` : ""}${aside ? `<span class="ri-time">${aside}</span>` : ""}${alert ? `<span class="ri-alert">${icon("TriangleAlert", 14)}</span>` : ""}</button>`;
}

export function mountHome(
  root: HTMLElement,
  actions: {
    create(p: Protocol): void;
    connect(s: Session): void;
    edit(s: Session): void;
    vault(): void;
    /** The tabs open when the app last closed, opened again in order, split as then. */
    reopen(list: Session[], layout: Layout): void;
    /** A tool's window (the file server: its menu, at the card). */
    tool(t: HomeTool, at: HTMLElement): void;
  },
) {
  const render = () => {
    // Open when the app last closed, those still saved: offered first, one
    // click (a returning user's next step is most often to carry on).
    const last = lastTabs();
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    const reopen = last ? last.ids.flatMap((id) => byId.get(id) ?? []) : [];
    const names = [...new Set(reopen.map((s) => s.name || s.host))];
    // Pinned from the session's menu, by name: a fixed place, unlike recent.
    // Devices that sent a Syslog alert or stopped answering a continuous ping (deviceAlerts.ts): first.
    const marked = state.sessions.filter((s) => deviceAlert(s.host)).sort((a, b) => deviceAlertAt(b.host) - deviceAlertAt(a.host));
    const alerted = marked.slice(0, 6);
    const pinned = state.sessions.filter((s) => s.pinned).sort((a, b) => natural.compare(a.name, b.name));
    // Not again those just above (pinned, or with an alert): each session
    // once, the recent ones the next six others.
    const above = new Set([...alerted, ...pinned]);
    const recent = [...state.sessions]
      .filter((s) => s.lastUsed && !above.has(s))
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0))
      .slice(0, 6);
    // A returning user's sessions come first (no scrolling past eight protocol
    // cards to reach the recent ones); a first run, with none, starts with the cards.
    const known = alerted.length > 0 || pinned.length > 0 || recent.length > 0;
    const newSection = `        <section>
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
          <div class="proto-group"><h4 class="proto-group-title">도구</h4>
            <div class="proto-cards">${TOOLS.map(
              (t) => `<button class="proto-card" data-home-tool="${t.id}" style="--proto:${t.color}">
                <span class="pc-icon">${icon(t.icon, 22)}</span><b>${t.label}</b><small>${t.desc}</small></button>`,
            ).join("")}</div></div>
        </section>`;
    const sessionsCols = `        <div class="home-cols">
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
                ? // As the recent ones: when last connected, and a last try that never connected.
                  `<h3>고정한 세션</h3><div class="recent">${pinned.map((s) => sessionButton(s, s.lastUsed ? relativeTime(s.lastUsed) : "", undefined, lastConnect(s.id)?.how === "failed")).join("")}</div>`
                : ""
            }
            ${
              // Only pinned or alerted sessions, none connected yet: no empty heading.
              !recent.length && known && !state.sessions.some((s) => lastConnect(s.id))
                ? ""
                : `<h3 class="home-h3-row"><span>최근 연결</span>${
              // Every session's connections, newest first (the palette's "전체 연결 기록"): found from here too.
              // Cheap (the cached newest record of each saved session), and none for
              // a history that is all deleted sessions' (the dialog would be empty).
              state.sessions.some((s) => lastConnect(s.id)) ? `<button type="button" class="home-h3-link" data-history>${icon("History", 13)}<span>전체 연결 기록</span></button>` : ""
            }</h3>`
            }
            ${
              recent.length
                ? `<div class="recent">${recent.map((s) => sessionButton(s, relativeTime(s.lastUsed), undefined, lastConnect(s.id)?.how === "failed")).join("")}</div>`
                : known
                  ? ""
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
        </div>`;
    root.innerHTML = `<div class="home-inner">
        <header class="home-hero">
          <div class="hero-mark"><img src="${icon48}" srcset="${icon48} 1x, ${icon96} 2x" width="48" height="48" alt="" draggable="false" /></div>
          <div><h1><span class="brand-y">Banana</span><span class="brand-c">Conn</span><span class="brand-x">.</span></h1><p>SSH · Telnet · SFTP · FTP · FTPS · TFTP · RDP · VNC를 한 곳에서</p></div>
        </header>
        ${
          reopen.length
            ? `<section class="home-restore">
          <button type="button" class="btn btn-primary" data-reopen title="앱을 마지막으로 닫을 때 열려 있던 탭입니다. 누르면 차례로 연결합니다">${icon("History", 15)}<span>지난번 탭 ${reopen.length}개 다시 열기</span></button>
          <span class="home-restore-names muted small" data-i18n-skip>${esc(names.slice(0, 4).join(", ") + (names.length > 4 ? ` +${names.length - 4}` : ""))}</span>
          <button type="button" class="icon-btn" data-reopen-forget title="이 목록 지우기">${icon("X", 14)}</button>
        </section>`
            : ""
        }
        ${known ? sessionsCols : newSection}
        ${known ? newSection : sessionsCols}
      </div>`;
    root.querySelectorAll<HTMLElement>("[data-create]").forEach((b) =>
      b.addEventListener("click", () => actions.create(b.dataset.create as Protocol)),
    );
    root.querySelectorAll<HTMLElement>("[data-home-tool]").forEach((b) =>
      b.addEventListener("click", () => actions.tool(b.dataset.homeTool as HomeTool, b)),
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
    root.querySelector("[data-reopen]")?.addEventListener("click", () => {
      forgetLastTabs();
      actions.reopen(reopen, last?.layout ?? "single");
    });
    root.querySelector("[data-reopen-forget]")?.addEventListener("click", () => {
      forgetLastTabs();
      render();
    });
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
    // Each time by its own row's session, not by its place in a list worked
    // out again here (which the render's choice of rows would have to match).
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    root.querySelectorAll<HTMLElement>(".recent-item .ri-time").forEach((el) => {
      const s = byId.get(el.closest<HTMLElement>(".recent-item")?.dataset.id ?? "");
      if (!s?.lastUsed) return;
      const t = relativeTime(s.lastUsed);
      if (el.textContent !== t) el.textContent = t;
    });
  }, 60000);
  render();
}
