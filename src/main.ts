import "@xterm/xterm/css/xterm.css";
import "./styles.css";

import { api, isTauri, revealInExplorer } from "./api";
import { copyAddresses } from "./clipboard";
import { lastConnect } from "./connectLog";
import { fileServerBadges, fileServers, initFileServers, openFileServer } from "./fileServers";
import { ftpServer, ftpServerBadge, initFtpServer, openFtpServer } from "./ftpServer";
import { initSyslog, openSyslog, setSyslogTabMarker, syslog, syslogBadge, syslogSender } from "./syslog";
import { mountHome } from "./home";
import { saveLastTabs } from "./lastTabs";
import { appLock, initLock, lockNow } from "./lock";
import { clearAllDeviceAlerts, clearDeviceAlert, deviceAlertList, markDeviceAlert, onDeviceAlerts } from "./deviceAlerts";
import { lastWatchList, openMultiWatch, openNetworkTools, setDeviceMarker, setDeviceTabFinder, setNewSessionHandler, setQuickConnector, setSessionOpener } from "./nettools";
import { openCommandPalette } from "./palette";
import { fileSessionFor, fileTabName, shellSessionFor } from "./transfer";
import { toggleFullscreen } from "./fullscreen";
import { openKnownHosts } from "./hostKeys";
import { GatewayLink, onOpenTunnels, openTunnelCount, openTunnelManager } from "./tunnels";
import { icon } from "./icons";
import { parseSubnetInput, sameHost } from "./ipLinks";
import { BAUD_RATES, commandTarget, endpoint, formatTarget, hasScheme, isProduction, newSession, parseTarget, PROTOCOLS, schemeProtocol, serialSettings, vncTarget, type Protocol, type Session } from "./model";
import { editSession } from "./sessionEditor";
import { openSettings } from "./settings";
import { Sidebar } from "./sidebar";
import { loadAll, patchSession, saveLocal, savesSettled, state, subscribe, touchSession } from "./store";
import { isLanguage, LANGUAGES, setLanguage, tr, userText, type Language } from "./i18n";
import { confirmDialog, contextMenu, elapsedText, errorText, esc, installCapsLockHint, type MenuItem, setPressed, toast } from "./ui";
import { openVault } from "./vault";
import { installFastTips } from "./tooltip";

import { clockAt, endedText, STATE_TEXT, Workspace, type Layout, type MonitorInfo, type View } from "./workspace";
import { checkForUpdate, installUpdate, loadVersion, onUpdateChange, startAutoUpdate, updateBadge } from "./updates";
import { ACTIONS, actionFor, withKey } from "./keymap";
// Loaded on first use: noVNC probes the video decoder when imported, and
// help, the editor and the importers are big; none of it is needed at startup.
const openHelp = (section?: string) =>
  import("./help").then(
    (m) => m.openHelp(section),
    (err) => toast(errorText(err), "error"),
  );

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

// ---- static icons ----------------------------------------------------------------
$("#btn-sidebar").innerHTML = icon("PanelLeft", 18);
$(".quick-go").innerHTML = icon("CornerDownLeft", 16);
// The top-right buttons: their name beside the icon when the window is wide
// enough (.top-cap, see styles.css), the icon and its tooltip otherwise.
const topButton = (sel: string, ico: string, caption: string) => ($(sel).innerHTML = `${icon(ico, 18)}<span class="top-cap">${caption}</span>`);
topButton("#btn-vault", "KeyRound", "보관함");
topButton("#btn-server", "Server", "파일 서버");
topButton("#btn-tools", "Network", "도구");
$("#btn-lock").innerHTML = icon("LockKeyhole", 18);
topButton("#btn-settings", "Settings", "설정");
topButton("#btn-help", "CircleHelp", "사용법");
// Their tooltips with the key each action has now: written into index.html
// they went stale once a key was changed in the shortcut editor.
const KEY_TITLES: [string, string, string][] = [
  ["#btn-sidebar", "사이드바 접기/펴기", "app.toggleSidebar"],
  ["#btn-vault", "자격 증명 보관함", "app.vault"],
  ["#btn-settings", "설정", "app.settings"],
  ["#btn-help", "사용법", "app.help"],
  ["#btn-lock", "지금 잠그기", "app.lock"],
];
const keyTitles = () => KEY_TITLES.forEach(([sel, label, id]) => ($(sel).title = withKey(label, id)));
keyTitles();
subscribe("settings", keyTitles);
$("#btn-help").addEventListener("click", () => openHelp());
$("#btn-broadcast").innerHTML = `${icon("Radio", 16)}<span>동시 입력</span>`;
const LAYOUT_ICONS: Record<Layout, string> = { single: "Square", cols: "Columns2", rows: "Rows2", grid: "LayoutGrid" };
document.querySelectorAll<HTMLElement>("[data-layout]").forEach((b) => {
  b.innerHTML = icon(LAYOUT_ICONS[b.dataset.layout as Layout], 16);
});

// ---- workspace -------------------------------------------------------------------
const ws = new Workspace($("#tabbar"), $("#slots"), $("#home"));
ws.duplicateHandler = (s) => open(s);

// Views load on first use, so xterm.js and the file/RDP views stay out of the
// start-up bundle; they are fetched in the background once the app is idle.
const loadTerminal = () => import("./views/terminal");
const loadFiles = () => import("./views/files");
const loadRdp = () => import("./views/rdp");
const idle = window.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 1500));
idle(() => void Promise.all([loadTerminal(), loadFiles(), loadRdp()]).catch(() => {}), { timeout: 4000 });

/** Tabs are added in the order they were asked for, whichever view loads first. */
let opening: Promise<unknown> = Promise.resolve();
function addWhenLoaded(make: () => Promise<void>) {
  opening = opening.then(make).catch((err) => toast(errorText(err), "error"));
}

/** File browser for a session; next to its terminal/screen when `beside` is
 * given. A session already on a file protocol (SFTP/FTP/FTPS — e.g. one built by
 * fileSessionFor) is opened as it is; any other (an SSH session) defaults to SFTP. */
function openFiles(s: Session, beside?: View) {
  const fileProto = s.protocol === "sftp" || s.protocol === "ftp" || s.protocol === "ftps";
  // A file-protocol session (built by fileSessionFor, or a saved SFTP/FTP one)
  // opens as it is; anything else (an SSH session) becomes an SFTP session that
  // keeps the account and proxy via fileSessionFor.
  const files: Session = fileProto
    ? { ...s, id: s.id.startsWith("quick-") ? s.id : `quick-${crypto.randomUUID()}`, name: s.name || fileTabName(s.host) }
    : fileSessionFor(s, "sftp");
  if (!beside) return open(files);
  addWhenLoaded(async () => {
    const { FilesView } = await loadFiles();
    ws.addBeside(files, new FilesView(files, ws, beside), beside);
  });
}

/** The SSH terminal of an SFTP tab opened on its own (its "SSH 터미널"): the
 * saved SSH session of that server and account if there is one (its own
 * settings), else one made from the SFTP session; beside it, linked to it. */
function openShellFor(s: Session, files: View & { terminal?: View }) {
  const saved = state.sessions.find(
    (x) => x.protocol === "ssh" && x.host.trim().toLowerCase() === s.host.trim().toLowerCase() && x.port === s.port && (x.username ?? "") === (s.username ?? ""),
  );
  const ssh = saved ?? shellSessionFor(s);
  if (saved) touchSession(saved.id);
  addWhenLoaded(async () => {
    const view = new (await loadTerminal()).TerminalView(ssh, ws, openFiles);
    view.markFilesBeside();
    ws.addBeside(ssh, view, files);
    files.terminal = view;
    // Its login (a password, a host key) is answered there.
    ws.focusView(view);
  });
}

/** Gateway tunnels of RDP sessions opened in mstsc, reused per session.
 * `idleSince`: when its tunnel last had no connection (see below). */
const externalLinks = new Map<string, { key: string; link: GatewayLink; idleSince?: number }>();

/** What an mstsc session's reused tunnel depends on: its target, its
 * gateway (and that gateway's own route), and its proxy (a proxied,
 * gateway-less session's forward goes through it). */
function externalKey(s: Session): string {
  const gw = state.sessions.find((x) => x.id === s.options.gateway);
  const route = (o: Session["options"] | undefined) => [
    o?.proxyType ?? null, o?.proxyHost ?? null, o?.proxyPort ?? null, o?.proxyLocal ?? null, o?.proxyDns ?? null,
    o?.proxyCredentialId ?? null, o?.proxyExclude ?? null, o?.proxyTelnetCommand ?? null, o?.proxyLocalCommand ?? null,
  ];
  return JSON.stringify([s.host, s.port, s.options.gateway ?? null, gw?.host, gw?.port, gw?.username, gw?.credentialId, route(s.options), route(gw?.options)]);
}

function dropExternal(id: string) {
  externalLinks.get(id)?.link.close();
  externalLinks.delete(id);
}

// A session deleted or changed since its tunnel was made: the tunnel (a
// logged-in gateway connection) is closed now, not left until the app exits.
subscribe("sessions", () => {
  for (const [id, entry] of externalLinks) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s || externalKey(s) !== entry.key) dropExternal(id);
  }
});
// mstsc runs on its own and says nothing when it closes: a gateway tunnel
// with no connection for 10 minutes is closed (mstsc holds its connection
// while it is open, and reconnects within seconds when it drops).
window.setInterval(async () => {
  if (!externalLinks.size) return;
  const open = await api.tunnelList().catch(() => null);
  if (!open) return;
  const now = Date.now();
  for (const [id, entry] of externalLinks) {
    const t = open.find((x) => x.id === entry.link.id);
    // Not a gateway tunnel (a proxy forward), or not open (yet): left alone.
    if (!t) continue;
    if (t.active > 0) entry.idleSince = undefined;
    else if ((entry.idleSince ??= now) <= now - 10 * 60_000) dropExternal(id);
  }
}, 60_000);

async function launchRdp(s: Session) {
  const o = s.options;
  const [w, h] = String(o.resolution ?? "").split("x").map(Number);
  try {
    // mstsc connects to the gateway tunnel's local end; one tunnel per session
    // is reused while it is in use (mstsc reconnects on its own), and rebuilt
    // whenever the target or the gateway changed since it was made.
    const key = externalKey(s);
    let entry = externalLinks.get(s.id);
    if (entry?.key !== key) {
      entry?.link.close();
      entry = { key, link: new GatewayLink(s, 3389) };
      externalLinks.set(s.id, entry);
    }
    // Opened again now: its idle time starts over (mstsc is still connecting).
    entry.idleSince = undefined;
    const tunnelPort = await entry.link.port();
    if (tunnelPort === null) return;
    await api.rdpLaunch({
      name: s.name || s.host,
      host: tunnelPort ? "127.0.0.1" : s.host,
      port: tunnelPort ?? s.port,
      username: s.username,
      credentialId: s.credentialId,
      fullscreen: !!o.fullscreen,
      width: w || null,
      height: h || null,
      multimon: !!o.multimon,
      clipboard: o.clipboard !== false,
      drives: !!o.drives,
    });
    toast(`원격 데스크톱 창에서 ${userText(endpoint(s))} 에 연결합니다`, "success");
  } catch (err) {
    toast(errorText(err), "error");
  }
}

/** Something went wrong with a device: its tabs not in front and its saved
 * sessions in the tree are marked, unless its tab is the one in front.
 * `knownOnly`: only a device with a saved session or an open tab (Syslog: any
 * device on the network may send, and forty noisy unknown ones would fill the
 * status bar; a continuous ping is one the user chose to watch). */
function markDevice(host: string, note: string, knownOnly = false) {
  if (ws.markDevice(host, note)) return;
  const known = state.sessions.some((s) => sameHost(s.host, host)) || ws.tabs.some((t) => sameHost(t.session.host, host));
  if (!knownOnly || known) markDeviceAlert(host, note);
}

function open(s: Session) {
  if (!s.host) return toast("호스트가 비어 있습니다", "warn");
  clearDeviceAlert(s.host);
  if (!s.id.startsWith("quick-")) touchSession(s.id);
  const kind = PROTOCOLS[s.protocol].view;
  if (kind === "rdp" && s.options.openMode === "external") return void launchRdp(s);
  addWhenLoaded(async () => {
    let view: View;
    if (kind === "terminal") view = new (await loadTerminal()).TerminalView(s, ws, openFiles);
    else if (kind === "files") view = new (await loadFiles()).FilesView(s, ws, undefined, openShellFor);
    else if (kind === "tftp") view = new (await import("./views/tftp")).TftpView(s, ws);
    else if (kind === "vnc") view = new (await import("./views/vnc")).VncView(s, ws, open, openFiles);
    else view = new (await loadRdp()).RdpView(s, ws, launchRdp, open);
    ws.add(s, view);
  });
}

/** The tunnel manager's "새 SSH 세션 만들기": the editor for an SSH session;
 * one saved to connect opens as from the session list. */
async function newSshForTunnel(): Promise<Session | null> {
  const res = await editSession(null, { protocol: "ssh" });
  if (res?.connect) open(res.session);
  return res?.session ?? null;
}

/** `beforeConnect`: run when the session is saved to connect, before its tab opens. */
async function edit(existing: Session | null, defaults: Partial<Session> = {}, beforeConnect?: () => void, focus?: string) {
  const res = await editSession(existing, defaults, focus);
  if (existing && res && !res.connect) offerReconnect(existing, res.session);
  if (!res?.connect) return;
  beforeConnect?.();
  open(res.session);
}

/** Saved with changed connection settings while tabs of the session are
 * connected: those still run on the old ones (a serial line's speed, the
 * host) until they reconnect, which is offered, not done. */
function offerReconnect(before: Session, after: Session) {
  const key = (s: Session) => JSON.stringify([s.protocol, s.host, s.port, s.username, s.credentialId, s.options]);
  if (key(before) === key(after)) return;
  const live = ws.tabs.filter((t) => t.session.id === after.id && t.view.state === "connected" && t.view.reconnect);
  if (!live.length) return;
  toast(
    live.length > 1 ? `저장했습니다. 열려 있는 탭 ${live.length}개는 다시 연결해야 바뀐 설정이 적용됩니다` : "저장했습니다. 열려 있는 탭은 다시 연결해야 바뀐 설정이 적용됩니다",
    "info",
    10000,
    { label: "다시 연결", run: () => live.forEach((t) => ws.tabs.includes(t) && void t.view.reconnect?.()) },
  );
}

// ---- sidebar & home ----------------------------------------------------------------
const sidebar = new Sidebar($("#sidebar"), {
  connect: open,
  edit,
  openFiles,
  goToTab: (id) => sessionTab(id)?.(),
});
/** A saved session's open tab, the most live of them (the one its dot in the
 * session list tells of), as a way to bring it to the front; null: none open. */
function sessionTab(id: string): (() => void) | null {
  const best = ws.liveTab((t) => t.session.id === id);
  return best ? () => ws.activate(best.id) : null;
}
ws.editHandler = (s) => void edit(s);
ws.newSessionHandler = (defaults) => void edit(null, defaults);
setNewSessionHandler((defaults, beforeConnect) => void edit(null, defaults, beforeConnect));
setSessionOpener(open);
setQuickConnector(connectNow);
// Any password box (logins, the master password, the vault): Caps Lock on is said under it.
installCapsLockHint();
installFastTips();
// An address's open tab (the most live of them), to go to from the address
// menus of the Syslog window and the network tools.
setDeviceTabFinder((ip) => {
  const tab = ws.liveTab((t) => sameHost(t.session.host, ip));
  return tab ? { state: tab.view.state, go: () => ws.activate(tab.id) } : null;
});
// A tab's device that sent Syslog messages: they open from the tab's menu too.
ws.tabMenuExtra = (s) => {
  const sender = syslogSender(s.host);
  // Its saved session's connection history (when it has one): how often it
  // dropped today, seen from the tab without finding it in the session list.
  const saved = state.sessions.find((x) => x.id === s.id);
  return [
    ...(saved && lastConnect(saved.id) ? [{ label: "연결 기록…", icon: "History", action: () => void import("./connectHistoryView").then((m) => m.openConnectHistory(saved, open, sessionTab)) }] : []),
    ...(sender ? [{ label: "이 장비의 Syslog 메시지", icon: "ScrollText", action: () => openSyslog(sender) }] : []),
  ];
};
// A sender of an err-or-worse (or alert-word) message: its open tabs marked until shown.
setSyslogTabMarker((ip) => markDevice(ip, "이 장비에서 Syslog 경보 메시지가 왔습니다", true));
// A continuous ping gone unanswered: the device's open tabs marked the same way.
setDeviceMarker((host) => markDevice(host, "연속 ping에 응답하지 않습니다"));
// A sweep or continuous ping a reloaded page left running ends (nettools.rs net_stop_all).
void api.netStopAll().catch(() => {});
// And the taskbar button's transfer progress it left showing (views/files.ts updateTaskbar).
if (isTauri)
  void import("@tauri-apps/api/window")
    .then(({ getCurrentWindow, ProgressBarStatus }) => getCurrentWindow().setProgressBar({ status: ProgressBarStatus.None }))
    .catch(() => {});
// A quick connection's settings in a new session's editor (the open tab stays as it is).
ws.saveAsHandler = (s) =>
  void edit(null, {
    protocol: s.protocol,
    name: s.name,
    host: s.host,
    port: s.port,
    username: s.username,
    credentialId: s.credentialId,
    // A file tab opened from a saved session keeps that session's folder.
    folder: s.folder,
    notes: s.notes,
    options: structuredClone(s.options),
  });
mountHome($("#home"), {
  create: (p: Protocol) => edit(null, { protocol: p }),
  connect: open,
  edit: (s: Session) => void edit(s),
  vault: () => openVault(),
  tool: (t, at) =>
    t === "net" ? openNetworkTools("") : t === "tunnel" ? openTunnelManager(newSshForTunnel) : t === "server" ? serverMenu(at) : openSyslog(),
  reopen: (list, layout) => {
    list.forEach(open);
    // Split as it was once they are all in: the first in the first pane, the
    // next ones in the others (setLayout fills empty panes in tab order).
    if (layout !== "single")
      addWhenLoaded(async () => {
        const first = ws.tabs.find((t) => t.session.id === list[0]?.id);
        if (first) ws.activate(first.id);
        ws.setLayout(layout);
      });
  },
});

const app = $("#app");
const savedWidth = Number(localStorage.getItem("bx.sidebarWidth")) || 272;
app.style.setProperty("--sidebar-w", `${savedWidth}px`);
if (localStorage.getItem("bx.sidebarHidden") === "1") app.classList.add("sidebar-hidden");

function toggleSidebar() {
  app.classList.toggle("sidebar-hidden");
  saveLocal("bx.sidebarHidden", app.classList.contains("sidebar-hidden") ? "1" : "0");
}
$("#btn-sidebar").addEventListener("click", toggleSidebar);

$("#resizer").addEventListener("pointerdown", (e) => {
  const resizer = e.currentTarget as HTMLElement;
  resizer.setPointerCapture(e.pointerId);
  app.classList.add("resizing");
  const move = (ev: PointerEvent) => {
    const w = Math.max(200, Math.min(520, ev.clientX));
    app.style.setProperty("--sidebar-w", `${w}px`);
  };
  const up = () => {
    app.classList.remove("resizing");
    resizer.removeEventListener("pointermove", move);
    resizer.removeEventListener("pointerup", up);
    saveLocal("bx.sidebarWidth", app.style.getPropertyValue("--sidebar-w").replace("px", ""));
  };
  resizer.addEventListener("pointermove", move);
  resizer.addEventListener("pointerup", up);
});

// ---- top bar -------------------------------------------------------------------------
const quickProto = $<HTMLSelectElement>("#quick-proto");
const quickTarget = $<HTMLInputElement>("#quick-target");
quickProto.value = localStorage.getItem("bx.quickProto") ?? "ssh";

// Recent quick-connect targets per protocol, offered as suggestions.
const quickList = document.createElement("datalist");
quickList.id = "quick-history";
document.body.appendChild(quickList);
quickTarget.setAttribute("list", "quick-history");
/** A quick connection as it is remembered: a URL's password ("ssh://root:pw@host")
 * left out, as parseTarget leaves it out of the connection. The rest as typed. */
function withoutPassword(text: string): string {
  // Up to the last "@" all the way, with or without a scheme: a password
  // holding "/", "?" or "#" (which a URL does not allow unencoded, so the
  // connection reads it otherwise) is left out of the history all the same.
  const m = /^([a-zA-Z][\w+.-]*:\/\/)?([\s\S]*)$/.exec(text)!;
  const rest = m[2];
  const at = rest.lastIndexOf("@");
  if (at < 0 || !rest.slice(0, at).includes(":")) return text;
  const user = rest.slice(0, at).split(":")[0];
  return `${m[1] ?? ""}${user ? `${user}@` : ""}${rest.slice(at + 1)}`;
}
/** The quick connections typed before, by protocol. One remembered with a
 * password by an earlier version is put back without it, and saved so. */
const quickHistory = (): Record<string, string[]> => {
  let all: Record<string, string[]>;
  try {
    all = JSON.parse(localStorage.getItem("bx.quickHistory") ?? "{}");
  } catch {
    return {};
  }
  if (!all || typeof all !== "object" || Array.isArray(all)) return {};
  let cleaned = false;
  for (const [proto, list] of Object.entries(all)) {
    if (!Array.isArray(list)) continue;
    const kept = [...new Set(list.filter((t): t is string => typeof t === "string").map(withoutPassword))];
    if (kept.length !== list.length || kept.some((t, i) => t !== list[i])) {
      all[proto] = kept;
      cleaned = true;
    }
  }
  if (cleaned)
    try {
      localStorage.setItem("bx.quickHistory", JSON.stringify(all));
    } catch {
      // Stored as it was; read clean all the same.
    }
  return all;
};
/** Text Enter takes for an address, not a saved session's name (see the
 * submit handler): a "@", a port or scheme, an IPv4. */
const readsAsAddress = (text: string) => /[@:]/.test(text) || /^\d+(\.\d+){3}$/.test(text);
const QUICK_NAMES = 8;
/** What the quick-connect box suggests: the addresses typed before for the
 * picked protocol, then, while a name is typed, the saved sessions whose name
 * holds it (those starting with it first, then the latest used; 8 at most),
 * each as Enter opens it: by its own protocol and login. Only names Enter
 * opens by name: not read as an address, and no other session's. One pass
 * over the sessions per key, nothing kept per session. */
function renderQuickHistory(typed = "") {
  const low = typed.trim().toLowerCase();
  let names = "";
  if (low && !readsAsAddress(low)) {
    const rank = (s: Session) => [s.name.trim().toLowerCase().startsWith(low) ? 1 : 0, s.lastUsed ?? 0];
    const better = (a: Session, b: Session) => {
      const [pa, ua] = rank(a);
      const [pb, ub] = rank(b);
      return pa !== pb ? pa > pb : ua > ub;
    };
    const top: Session[] = [];
    for (const s of state.sessions) {
      const n = s.name.trim().toLowerCase();
      if (!n.includes(low) || readsAsAddress(n)) continue;
      if (top.length === QUICK_NAMES && !better(s, top[QUICK_NAMES - 1])) continue;
      let i = top.length;
      while (i > 0 && better(s, top[i - 1])) i--;
      top.splice(i, 0, s);
      if (top.length > QUICK_NAMES) top.pop();
    }
    // A name two sessions share: Enter would not know which (left out).
    const want = new Set(top.map((s) => s.name.trim().toLowerCase()));
    const count = new Map<string, number>();
    if (want.size)
      for (const s of state.sessions) {
        const n = s.name.trim().toLowerCase();
        if (want.has(n)) count.set(n, (count.get(n) ?? 0) + 1);
      }
    names = top
      .filter((s) => count.get(s.name.trim().toLowerCase()) === 1)
      .map((s) => `<option value="${esc(s.name.trim())}" label="${esc(`${tr("저장한 세션")} · ${PROTOCOLS[s.protocol].label} · ${endpoint(s)}`)}">`)
      .join("");
  }
  quickList.innerHTML = (quickHistory()[quickProto.value] ?? []).map((t) => `<option value="${esc(t)}">`).join("") + names;
}
quickTarget.addEventListener("input", () => renderQuickHistory(quickTarget.value));
function rememberQuick(proto: string, typed: string) {
  const target = withoutPassword(typed);
  const all = quickHistory();
  all[proto] = [target, ...(all[proto] ?? []).filter((t) => t !== target)].slice(0, 12);
  // Read back from storage each time: not saved, it is not there.
  saveLocal("bx.quickHistory", JSON.stringify(all), false);
  renderQuickHistory();
}
renderQuickHistory();
// The placeholder is cut short in the narrow box: the whole of what it
// takes (a saved session's name too) is in its tooltip.
const quickPlaceholder = () => {
  const serial = quickProto.value === "serial";
  quickTarget.placeholder = serial ? "빠른 연결  ·  COM3 또는 COM3:115200" : "빠른 연결  ·  예: root@192.168.0.10:22";
  quickTarget.title = serial
    ? "COM 포트(예: COM3, 속도까지 COM3:115200)를 입력하고 Enter를 누르면 바로 연결합니다. 최근에 입력한 포트는 ↓ 키로 고릅니다"
    : "주소(user@host:포트) 또는 저장한 세션 이름을 입력하고 Enter를 누르면 바로 연결합니다. 최근에 입력한 주소와, 이름 일부가 맞는 저장한 세션은 ↓ 키로 고릅니다";
};
quickPlaceholder();
quickProto.addEventListener("change", () => {
  quickPlaceholder();
  saveLocal("bx.quickProto", quickProto.value);
  renderQuickHistory();
});
/** A connection to these settings without saving a session (the palette's
 * and the port check's "바로 연결"): a quick tab, kept in the quick-connect
 * history like one typed in the bar. */
function connectNow(d: Partial<Session>) {
  const protocol = d.protocol ?? "ssh";
  const s: Session = {
    ...newSession(protocol),
    id: `quick-${crypto.randomUUID()}`,
    host: d.host ?? "",
    port: d.port ?? PROTOCOLS[protocol].port,
    username: d.username ?? "",
  };
  s.name = endpoint(s);
  open(s);
  // Its default port left out, as one typed in the bar would be ("host", not "host:22").
  rememberQuick(protocol, formatTarget({ username: s.username, host: s.host, port: s.port === PROTOCOLS[protocol].port ? null : s.port }));
}
/** Quick serial: "COM3" or "COM3:115200" (the number after the colon is the speed). */
function openQuickSerial(text: string) {
  const m = text.trim().match(/^(COM\d{1,3})(?::(\d{3,7}))?$/i);
  if (!m) return toast("형식: COM3 또는 COM3:115200", "warn");
  const s: Session = {
    ...newSession("serial"),
    id: `quick-${crypto.randomUUID()}`,
    host: m[1].toUpperCase(),
    port: null,
    options: { baud: m[2] ? Number(m[2]) : 9600, keyMode: "network" },
  };
  s.name = s.host;
  open(s);
  rememberQuick("serial", text.trim());
  quickTarget.value = "";
}

$("#quick").addEventListener("submit", (e) => {
  e.preventDefault();
  const typed = quickTarget.value.trim();
  if (!typed) return void toast(quickProto.value === "serial" ? "연결할 COM 포트를 입력하세요 (예: COM3)" : "연결할 주소를 입력하세요 (예: root@192.168.0.10:22)", "info");
  // A saved session's name ("PJTCAP"), not an address: that session, as the
  // session list opens it (its own protocol, port and login), not an SSH
  // login to a host of that name. Not for what reads as an address (a "@",
  // a port or scheme, an IPv4), which stays the picked protocol's.
  if (!readsAsAddress(typed)) {
    const low = typed.toLowerCase();
    const saved = state.sessions.filter((x) => x.name.trim().toLowerCase() === low);
    if (saved.length === 1) {
      open(saved[0]);
      quickTarget.value = "";
      return;
    }
  }
  // A command copied from a guide or a chat ("ssh -p 2222 admin@10.0.0.1",
  // "telnet 10.0.0.1 2323"): read as the URL it stands for, what it asks
  // that a quick connection does not do said (not a silent plain login).
  const command = commandTarget(quickTarget.value);
  if (command) {
    quickTarget.value = command.text;
    if (command.skipped.length) toast(`명령 중 빠른 연결에 쓰지 않은 부분: ${command.skipped.join(", ")}`, "info", 6000);
  }
  // A pasted URL's scheme ("telnet://10.0.0.1") says the protocol: the
  // picker follows it, so this and the next quick connection use it.
  const named = schemeProtocol(quickTarget.value);
  // A URL of something this app does not open ("https://host"): said, not
  // tried as the picker's protocol (an SSH login to a web address).
  if (hasScheme(quickTarget.value) && !named) {
    const scheme = quickTarget.value.trim().slice(0, quickTarget.value.trim().indexOf("://") + 3);
    return void toast(`${userText(scheme)} 주소는 빠른 연결로 열 수 없습니다`, "warn", 5000);
  }
  // Only for an address that connects ("telnet://" alone leaves the picker).
  if (named && named !== quickProto.value && parseTarget(quickTarget.value) && [...quickProto.options].some((o) => o.value === named)) {
    quickProto.value = named;
    quickProto.dispatchEvent(new Event("change"));
  }
  // No scheme, and the port another protocol's own (":3389" typed with SSH
  // picked): that one, said (an SSH login to a remote desktop port fails
  // with nothing to tell why). The picked one's port, or one of no protocol
  // here (2222), stays as picked; 22 and 21 go to the first that has them.
  const port = !named && quickProto.value !== "serial" ? parseTarget(quickTarget.value)?.port : null;
  if (port && port !== PROTOCOLS[quickProto.value as Protocol].port) {
    const by = [...quickProto.options]
      .map((o) => o.value as Protocol)
      .find((v) => v !== "serial" && (PROTOCOLS[v].port === port || (v === "vnc" && port > 5900 && port < 5910)));
    if (by && by !== quickProto.value) {
      quickProto.value = by;
      quickProto.dispatchEvent(new Event("change"));
      toast(`${PROTOCOLS[by].label}(으)로 연결합니다 (포트 ${port})`, "info", 4000);
    }
  }
  const protocol = quickProto.value as Protocol;
  if (protocol === "serial") return void openQuickSerial(quickTarget.value);
  // "host:1" with VNC picked: display 1, port 5901 (not port 1).
  const vnc = protocol === "vnc" ? vncTarget(quickTarget.value) : null;
  if (vnc?.display != null) toast(`VNC 디스플레이 :${vnc.display} → 포트 ${vnc.port}`, "info", 4000);
  const target = vnc ?? parseTarget(quickTarget.value);
  if (!target) {
    // A subnet typed here ("10.0.0.0/24", "10.0.0.0 255.255.255.0"): the IP
    // scan with it filled in (run with its own button), or the subnet
    // calculator for one wider than the scan takes (/22).
    const sub = parseSubnetInput(quickTarget.value);
    if (sub?.prefix != null) {
      openNetworkTools(sub.ip, sub.prefix >= 22 ? "sweep" : "subnet", sub.prefix);
      quickTarget.value = "";
      return;
    }
    return toast("형식: user@host:port (예: root@192.168.0.10:22)", "warn");
  }
  const s: Session = {
    ...newSession(protocol),
    id: `quick-${crypto.randomUUID()}`,
    host: target.host,
    port: target.port ?? PROTOCOLS[protocol].port,
    username: target.username,
  };
  s.name = endpoint(s);
  open(s);
  // Remembered as connected to (user, host, port; with the URL's scheme):
  // never a password, and never a host other than this one (a path's "@").
  const scheme = named ? `${named}://` : "";
  rememberQuick(protocol, scheme + formatTarget(target));
  quickTarget.value = "";
});

document.querySelectorAll<HTMLElement>("[data-layout]").forEach((b) =>
  b.addEventListener("click", () => ws.setLayout(b.dataset.layout as Layout)),
);
$("#btn-broadcast").addEventListener("click", () => {
  ws.toggleBroadcast();
  const n = ws.broadcastTargets().length;
  // Tabs set aside beforehand: counted apart, not "only one terminal" when two are open.
  const out = ws.broadcastLeftOut();
  toast(
    !ws.broadcast
      ? "동시 입력을 껐습니다"
      : n > 1 && out
        ? `동시 입력을 켰습니다. 터미널 ${n}개 중 같은 단계(셸 프롬프트, 로그인 질문 등)에 있는 탭에 같은 입력이 들어갑니다. 미리 뺀 탭 ${out}개는 받지 않습니다.`
        : n > 1
          ? `동시 입력을 켰습니다. 연결된 터미널 ${n}개 중 같은 단계(셸 프롬프트, 로그인 질문 등)에 있는 탭에 같은 입력이 들어갑니다. 받는 탭은 이름 앞에 동시 입력 표시가 붙고, 탭을 오른쪽 클릭해 뺄 수 있습니다.`
          : out
            ? `동시 입력을 켰습니다. 연결된 터미널 ${out}개를 동시 입력에서 빼 두어서 지금은 함께 입력되는 탭이 없습니다.`
            : n === 1
              ? "동시 입력을 켰습니다. 지금은 연결된 터미널이 하나라서 전달할 곳이 없습니다. 터미널을 더 열면 함께 입력됩니다."
              : "동시 입력을 켰습니다. 지금은 연결된 터미널이 없습니다. 터미널을 두 개 이상 열면 함께 입력됩니다.",
    ws.broadcast ? "warn" : "info",
    5000,
  );
});
$("#btn-vault").addEventListener("click", () => openVault());
/** The file servers and Syslog, under `at` (the toolbar's button, the home screen's card). */
function serverMenu(at: HTMLElement) {
  const r = at.getBoundingClientRect();
  const on = (k: "tftp" | "http") => (fileServers.status(k) ? "실행 중" : "");
  contextMenu(r.left, r.bottom + 4, [
    { label: "FTP 서버", icon: "Server", hint: ftpServer.status ? "실행 중" : "", action: () => openFtpServer() },
    { label: "TFTP 서버", icon: "Upload", hint: on("tftp") || "네트워크 장비용", action: () => openFileServer("tftp") },
    { label: "HTTP 서버", icon: "Globe", hint: on("http") || "브라우저로 내려받기", action: () => openFileServer("http") },
    "-",
    { label: "Syslog 수신", icon: "ScrollText", hint: syslog.status ? "실행 중" : "장비 로그 받기", action: () => openSyslog() },
  ]);
}
$("#btn-server").addEventListener("click", (e) => serverMenu(e.currentTarget as HTMLElement));
$("#btn-lock").addEventListener("click", () => lockNow());
appLock.onChange(() => ($("#btn-lock").hidden = !appLock.enabled));
/** The device of the tab in front, offered in the network tools (is it answering,
 * which ports are open): the usual question when they are opened from a tab. */
const tabHost = () => {
  const s = ws.activeTab?.session;
  return s && s.protocol !== "serial" ? s.host.trim() : "";
};
$("#btn-tools").addEventListener("click", (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const lastWatch = lastWatchList();
  contextMenu(r.left, r.bottom + 4, [
    { label: "SSH 터널", icon: "Waypoints", hint: "포트 포워딩", action: () => openTunnelManager(newSshForTunnel) },
    { label: "네트워크 도구", icon: "Activity", hint: "ping · 경로 추적 · 포트 · DNS", action: () => openNetworkTools(tabHost()) },
    { label: "서브넷 계산", icon: "Network", hint: "마스크·주소 범위", action: () => openNetworkTools("", "subnet") },
    // The devices watched last time, watched again (a daily check of the same ones).
    ...(lastWatch.length ? ["-" as const, { label: "여러 장비 지켜보기", icon: "Radar", hint: `지난 목록 ${lastWatch.length}대`, action: () => openMultiWatch(lastWatch, undefined, true) }] : []),
  ]);
});
$("#btn-settings").addEventListener("click", () => openSettings());

// ---- status bar ----------------------------------------------------------------------
/** The broadcast button's tooltip last set: changed only when broadcast is turned on or off. */
let broadcastTipOn: boolean | null = null;

/** While broadcast is on: how many tabs it reaches (their names on hover), and a click turns it off. */
function broadcastBadge(): string {
  if (!ws.broadcast) return "";
  const targets = ws.broadcastTargets();
  const names = targets.map((t) => userText(t.label || t.view.title())).join(", ");
  const tip = targets.length ? `누르면 동시 입력을 끕니다\n함께 입력되는 탭: ${names}` : "누르면 동시 입력을 끕니다";
  return `<button class="sb-warn sb-broadcast" data-broadcast title="${esc(tip)}">${icon("Radio", 13)}${esc(`동시 입력 켜짐 · ${targets.length}개 탭에 입력`)}</button>`;
}

function renderStatus() {
  const bar = $("#statusbar");
  document.querySelectorAll<HTMLElement>("[data-layout]").forEach((b) => setPressed(b, b.dataset.layout === ws.layout));
  setPressed($("#btn-broadcast"), ws.broadcast);
  if (broadcastTipOn !== ws.broadcast) {
    broadcastTipOn = ws.broadcast;
    $("#btn-broadcast").title = ws.broadcast
      ? "동시 입력 켜짐: 누르면 끕니다. 받는 탭은 이름 앞에 동시 입력 표시가 붙고, 탭을 오른쪽 클릭해 \"동시 입력에서 빼기\"로 뺄 수 있습니다"
      : "켜면 지금 탭에 입력하는 내용이 연결된 다른 터미널 탭에도 함께 들어갑니다 (셸 프롬프트·로그인 질문처럼 같은 단계에 있는 탭에만). 탭을 오른쪽 클릭해 \"동시 입력에서 빼기\"로 뺄 수 있습니다";
  }
  const tab = ws.activeTab;
  $("#btn-server").classList.toggle("live", !!ftpServer.status || !!fileServers.status("tftp") || !!fileServers.status("http") || !!syslog.status);
  // A tunnel started from the manager and left open: its port listens on this PC.
  const tunnels = openTunnelCount();
  $("#btn-tools").classList.toggle("live", tunnels > 0);
  const tunnelBadge = tunnels ? `<button class="sb-server" data-tunnels title="실행 중인 SSH 터널 · 누르면 SSH 터널 관리자를 엽니다">${icon("Waypoints", 13)}${esc(`SSH 터널 ${tunnels}개`)}</button>` : "";
  // Devices that sent an alert or stopped answering, while their tabs are not in front.
  const alertCount = deviceAlertList().length;
  const alerts = alertCount ? `<button class="sb-alerts" data-alerts title="주의가 필요한 장비">${icon("TriangleAlert", 13)}${esc(`주의 ${alertCount}개`)}</button>` : "";
  const right = `${alerts}${tunnelBadge}${ftpServerBadge()}${fileServerBadges()}${syslogBadge()}${broadcastBadge()}
    ${ws.tabs.length ? `<button class="sb-tabs" data-tabs title="${esc(withKey("열린 탭 찾기", "app.commandPalette"))}">탭 ${ws.tabs.length}개</button>` : `<span>탭 0개</span>`}${updateBadge()}`;
  if (!tab) {
    setStatus(bar, `<div class="sb-left"><span class="sb-dot idle"></span><span>준비됨 · 저장된 세션 ${state.sessions.length}개</span></div><div class="sb-right">${right}</div>`);
    return;
  }
  const st = tab.view.status();
  const p = PROTOCOLS[st.protocol];
  setStatus(bar, `<div class="sb-left">
      <span class="sb-dot ${st.state}"></span>
      <b style="color:${p.color}">${p.label}</b>${isProduction(tab.session) ? `<span class="sb-prod" title="이 세션을 운영 서버로 표시했습니다 (세션 편집 창에서 바꿉니다)">${icon("ShieldAlert", 13)}운영 서버</span>` : ""}<button class="sb-tabs" data-endpoint title="클릭하면 주소를 복사합니다"><span data-i18n-skip>${esc(st.endpoint)}</span></button>
      ${
        // When it ended, and how long it had been connected, while it stays closed.
        tab.ended && !st.stateText && endedText(tab)
          ? `<span class="muted" title="${esc(`${clockAt(tab.ended.from)}~${clockAt(tab.ended.at)} 연결 (${elapsedText(Math.max(1, tab.ended.at - tab.ended.from))})`)}">${endedText(tab)}</span>`
          : `<span class="muted">${st.stateText ?? STATE_TEXT[st.state]}</span>`
      }
      ${
        // How long it has been connected (a device's idle timeout, a work window), to the minute;
        // "1분 미만" from the first moment (elapsedText says 0 ms as "0분", for none at all).
        st.state === "connected" && tab.connectedAt && !st.stateText
          ? `<span class="muted sb-since" title="${esc(`${clockAt(tab.connectedAt)}부터 연결됨`)}">${elapsedText(Math.max(1, Date.now() - tab.connectedAt))}</span>`
          : ""
      }
      ${
        !st.detail
          ? ""
          : st.detailEdit
            ? `<button class="sb-tabs sb-detail" data-edit-detail${st.detailTip ? ` title="${esc(st.detailTip)}"` : ""}>${esc(st.detail)}</button>`
            : `<span class="muted"${st.detailTip ? ` title="${esc(st.detailTip)}"` : ""}>${esc(st.detail)}</span>`
      }
      ${st.logPath ? `<button class="sb-log" title="${esc(userText(st.logPath))}">${icon("ScrollText", 13)}로그 기록 중</button>` : ""}
      ${
        // Its host name first, what it is (a long OS name) after: narrowed, the name that tells two tabs apart stays.
        st.device
          ? `<span class="sb-device" title="${esc(`자동으로 인식한 장비: ${userText([st.device.what, st.device.name].filter(Boolean).join(" · "))}`)}">${icon("Server", 13)}${st.device.name ? `<span class="sb-dev-name" data-i18n-skip>${esc(st.device.name)}</span>` : ""}<span class="sb-dev-what" data-i18n-skip>${st.device.name ? "&nbsp;· " : ""}${esc(st.device.what)}</span></span>`
          : ""
      }
      ${monitorChip(st.monitor)}
    </div><div class="sb-right">${right}</div>`);
}

// The age moves on while nothing else changes: looked at twice a minute
// (setStatus leaves the bar alone when the minute has not turned).
setInterval(() => {
  if (ws.activeTab?.connectedAt) renderStatus();
}, 30000);

/** Replace the status bar only when its content changed: it is asked to
 * redraw on every monitor sample, and replacing the buttons under the mouse
 * would swallow clicks and make tooltips flicker. */
let statusHtml = "";
function setStatus(bar: HTMLElement, html: string) {
  if (html === statusHtml) return;
  statusHtml = html;
  bar.innerHTML = html;
}
// One listener for the buttons in the status bar (they are re-created).
$("#statusbar").addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const tab = ws.activeTab;
  if (target.closest(".sb-log")) {
    const path = tab?.view.status().logPath;
    if (path) revealInExplorer(path);
  } else if (target.closest("[data-monitor]")) tab?.view.monitorAction?.();
  // The tab count opens the command palette, which lists the open tabs.
  else if (target.closest("[data-tabs]")) GLOBAL_ACTIONS["app.commandPalette"]();
  // Broadcast turned off where it says it is on (with the same word as the button's).
  else if (target.closest("[data-broadcast]")) $("#btn-broadcast").click();
  // The address shown, copied as the tab menu's "주소 복사" copies it.
  else if (target.closest("[data-endpoint]")) {
    if (tab) void copyAddresses([tab.session]);
  }
  // A serial line's settings: changed in the session editor (a quick
  // connection's in the one that saves it as a session, as the tab menu has it).
  else if (target.closest("[data-edit-detail]")) {
    const saved = tab && state.sessions.find((s) => s.id === tab.session.id);
    const edit = () =>
      saved && tab &&
      void editSession(saved, {}, "opt.baud").then((res) => {
        if (!res) return;
        // "저장 후 연결": this tab again, on the new settings (it holds the
        // COM port, which a second tab could not open).
        if (res.connect) void (ws.tabs.includes(tab) && tab.view.reconnect?.());
        else offerReconnect(saved, res.session);
      });
    if (saved && tab) serialSpeedMenu(target.closest<HTMLElement>("[data-edit-detail]")!, saved, tab, edit);
    else if (tab) ws.saveAsHandler?.({ ...tab.session, name: tab.label || tab.session.name });
  }
  else if (target.closest("[data-check-update]")) void checkForUpdate(true);
  else if (target.closest("[data-update]")) installUpdate(ws.tabs.filter((t) => t.view.state === "connected").length);
  else if (target.closest("[data-alerts]")) alertsMenu(target.closest<HTMLElement>("[data-alerts]")!);
});

/** Garbage on a console is most often a speed the device does not use: the
 * status bar's "9600 8N1" offers the speeds, one click from the port opened
 * again at another (saved to the session, so the next connection uses it too),
 * and the session editor for the rest of the line's settings. */
function serialSpeedMenu(btn: HTMLElement, saved: Session, tab: NonNullable<typeof ws.activeTab>, edit: () => void) {
  const r = btn.getBoundingClientRect();
  const now = serialSettings(saved.options).baud;
  const rates = BAUD_RATES.includes(now) ? BAUD_RATES : [...BAUD_RATES, now].sort((a, b) => a - b);
  const speeds: MenuItem[] = rates.map((baud) => ({
    label: String(baud),
    userLabel: true,
    checked: baud === now,
    hint: baud === 9600 ? "대부분의 장비 콘솔" : baud === 115200 ? "리눅스 보드·최신 장비" : undefined,
    action: () => {
      if (baud === now) return;
      void patchSession(saved.id, {}, { baud }).then(() => {
        // The tab holds the COM port: it opens it again (a second tab could not).
        if (ws.tabs.includes(tab)) void tab.view.reconnect?.();
      });
    },
  }));
  contextMenu(r.left, r.top, [
    { label: "통신 속도 (baud) · 고르면 포트를 다시 엽니다", heading: true },
    ...speeds,
    "-",
    { label: "다른 설정 바꾸기 (데이터 비트·패리티·흐름 제어)…", icon: "Pencil", action: edit },
  ]);
}

/** The marked devices from the status bar (the first twenty): each to its open
 * tab, else its saved session (connected, as a click on it in the tree), else
 * its Syslog messages when it sent some, else the network tools (a ping). */
function alertsMenu(btn: HTMLElement) {
  const r = btn.getBoundingClientRect();
  const items: MenuItem[] = deviceAlertList().slice(0, 20).map(([host, note]) => {
    // The most live of its tabs (a connected one before a closed one), named as the tab bar names it.
    const tab = ws.liveTab((t) => sameHost(t.session.host, host));
    const saved = state.sessions.find((s) => sameHost(s.host, host));
    const name = tab ? ws.nameOf(tab.view) : saved?.name;
    const sender = syslogSender(host);
    return {
      label: name ? `${name} (${host})` : host,
      userLabel: true,
      icon: tab ? "SquareTerminal" : saved ? "Play" : sender ? "ScrollText" : "Activity",
      hint: note,
      action: () => (tab ? ws.activate(tab.id) : saved ? open(saved) : sender ? openSyslog(sender) : openNetworkTools(host)),
    };
  });
  // Above the button: the menu is kept inside the window (it moves up to fit).
  contextMenu(r.left, r.top, [...items, "-", { label: "경고 표시 모두 지우기", icon: "BellOff", action: () => clearAllDeviceAlerts() }]);
}
onDeviceAlerts(renderStatus);
// A mark put away anywhere (tree, home, "clear all") goes from the tabs too.
onDeviceAlerts(() => ws.syncDeviceMarks());
subscribe("sessions", () => {
  // (A deleted session's kept mstsc tunnel is closed by the subscription by
  // externalLinks, with the other changes that make it stale.)
  if (!ws.activeTab) renderStatus();
  // A tab opened from a session shows its name: one renamed (the tree's menu) shows at once.
  if (ws.tabs.length) ws.changed();
});
onUpdateChange(renderStatus);
loadVersion();
// Screen language: the user's pick wins; until they pick, the Windows display language
// (remembered from the last start, so the first paint needs no backend call).
let osLanguage: Language = readOsLanguage();
const applyLanguage = () => setLanguage(state.settings.uiLanguage ?? osLanguage);
applyLanguage();
subscribe("settings", applyLanguage);
api
  .osUiLanguage()
  .then((lang) => {
    if (!isLanguage(lang)) return;
    osLanguage = lang;
    try {
      localStorage.setItem("bx.osLanguage", lang);
    } catch {}
    applyLanguage();
  })
  .catch(() => {});
function readOsLanguage(): Language {
  try {
    const saved = localStorage.getItem("bx.osLanguage");
    if (isLanguage(saved)) return saved;
  } catch {}
  // Before the backend answers on the very first start: the WebView's language.
  const nav = navigator.language;
  const exact = LANGUAGES.find(([code]) => code.toLowerCase() === nav.toLowerCase());
  if (exact) return exact[0];
  if (/^zh-(hant|tw|hk|mo)/i.test(nav)) return "zh-TW";
  if (/^zh/i.test(nav)) return "zh-CN";
  const base = LANGUAGES.find(([code]) => code === nav.slice(0, 2).toLowerCase());
  return base ? base[0] : "en";
}
startAutoUpdate(() => ws.tabs.filter((t) => t.view.state === "connected").length);

const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1);
const level = (pct: number) => (pct >= 90 ? "hot" : pct >= 70 ? "warm" : "ok");
const meter = (pct: number) => `<span class="sb-meter ${level(pct)}"><i style="width:${Math.max(2, Math.min(100, pct)).toFixed(0)}%"></i></span>`;

/** Remote CPU / memory of the active SSH tab. */
function monitorChip(m: MonitorInfo | null | undefined): string {
  if (!m) return "";
  if (m.kind === "stats") {
    const mem = m.memTotal ? (m.memUsed / m.memTotal) * 100 : m.memPercent ?? 0;
    const disk = m.diskTotal ? ((m.diskUsed ?? 0) / m.diskTotal) * 100 : 0;
    const cpu = m.warmup ? "…" : `${m.cpu.toFixed(0)}%`;
    return `<button class="sb-monitor stats" data-monitor title="원격 서버 리소스 (주기적으로 갱신) · 클릭하면 CPU·메모리 상위 프로세스와 디스크를 봅니다">
        <span>CPU</span>${meter(m.warmup ? 0 : m.cpu)}<b>${cpu}</b>
        ${m.memTotal ? `<span>메모리</span>${meter(mem)}<b>${gb(m.memUsed)}/${gb(m.memTotal)} GB</b>` : m.memPercent !== undefined ? `<span>메모리</span>${meter(mem)}<b>${mem.toFixed(0)}%</b>` : ""}
        ${m.diskTotal ? `<span>디스크</span>${meter(disk)}<b>${disk.toFixed(0)}%</b>` : ""}</button>`;
  }
  const text: Record<string, string> = {
    starting: "리소스 확인 중…",
    login: `리소스 보기: 클릭해 로그인${m.message ? ` (${m.message})` : ""}`,
    hostkey: "리소스 보기: 호스트 키 확인 필요",
    unsupported: `리소스 표시 안 함${m.message ? ` (${m.message})` : ""}`,
    error: `리소스 표시 오류: ${m.message ?? ""} · 클릭해 다시 시도`,
  };
  const clickable = m.kind === "login" || m.kind === "hostkey" || m.kind === "error";
  return clickable
    ? `<button class="sb-monitor action" data-monitor>${icon("Activity", 13)}${esc(text[m.kind])}</button>`
    : `<span class="sb-monitor muted">${icon("Activity", 13)}${esc(text[m.kind])}</span>`;
}
ws.onChange(renderStatus);
// The session tree's open-tab dots.
ws.onChange(() => sidebar.setOpenTabs(ws.tabs.map((t) => ({ sessionId: t.session.id, state: t.view.state }))));
ftpServer.onChange(renderStatus);
fileServers.onChange(renderStatus);
syslog.onChange(renderStatus);
onOpenTunnels(renderStatus);
$("#statusbar").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("[data-tunnels]")) openTunnelManager(newSshForTunnel);
  if (t.closest("[data-ftp-server]")) openFtpServer();
  const kind = t.closest<HTMLElement>("[data-file-server]")?.dataset.fileServer;
  if (kind === "tftp" || kind === "http") openFileServer(kind);
  if (t.closest("[data-syslog]")) openSyslog();
});

// ---- keyboard shortcuts (keymap.ts; the user can change them) ----------------------
/** What each app-wide action does; false: not applicable now (the key goes on). */
const GLOBAL_ACTIONS: Record<string, () => void | boolean> = {
  "app.help": () => void openHelp(),
  "app.newSession": () => void edit(null),
  "app.commandPalette": () =>
    openCommandPalette({
      // A global action returns false when it doesn't apply right now (no tab,
      // etc.) — tell the user instead of the pick doing nothing silently.
      runAction: (id) => {
        if (GLOBAL_ACTIONS[id]?.() === false) toast("지금은 쓸 수 없는 명령입니다", "info", 2500);
      },
      openSession: open,
      tabs: (() => {
        const titles = ws.tabTitles();
        return ws.tabs
          .filter((t) => t !== ws.activeTab)
          .map((t) => ({ id: t.id, title: titles.get(t.id)!, endpoint: t.view.status().endpoint, session: t.session }));
      })(),
      showTab: (id) => ws.activate(id),
      closed: ws.recentlyClosed(),
      reopen: (s) => ws.reopenClosed(s),
      newSession: (defaults) => void edit(null, defaults),
      searchSettings: (q) => openSettings(undefined, q),
      connectNow,
      netTools: (host, run) => openNetworkTools(host, run?.tool ?? "ping", null, !!run, !!run?.continuous),
      subnetTools: (ip, prefix, tool) => openNetworkTools(ip, tool, prefix),
      // The tab in front's device for a check of it; a scan starts from no address.
      netTab: (tool) => openNetworkTools(tool === "sweep" ? "" : tabHost(), tool),
      snippets: (() => {
        const tab = ws.activeTab;
        const view = tab?.view;
        if (!tab || !view?.sendSnippet) return undefined;
        return {
          tab: ws.tabTitles().get(tab.id) ?? view.title(),
          send: (s) => {
            // Its keys go where the terminal's focus is; the palette had it.
            view.focus?.();
            void view.sendSnippet!(s);
          },
        };
      })(),
      terminal: (() => {
        const tab = ws.activeTab;
        const view = tab?.view;
        if (!tab || !view?.paletteActions || !view.runAction) return undefined;
        return {
          tab: ws.tabTitles().get(tab.id) ?? view.title(),
          actions: view.paletteActions(),
          run: (id) => {
            // Its keys and boxes (find, the timer's question) go where the
            // terminal's focus is; the palette had it.
            view.focus?.();
            return view.runAction!(id);
          },
        };
      })(),
    }),
  "app.quickConnect": () => quickTarget.focus(),
  "app.toggleSidebar": () => toggleSidebar(),
  "app.fullscreen": () => toggleFullscreen(),
  "app.searchSessions": () => (ws.activeTab ? false : sidebar.focusSearch()),
  "app.settings": () => void openSettings(),
  "app.shortcuts": () => void import("./shortcuts").then((m) => m.openShortcuts()),
  "app.vault": () => void openVault(),
  "app.clipboardHistory": () => {
    // Opened over a connected terminal: a pick goes into it too.
    const tab = ws.activeTab;
    const view = tab?.view;
    const into =
      tab && view?.pasteAsUser && view.state === "connected" ? { name: ws.tabTitles().get(tab.id) ?? view.title(), paste: (t: string) => view.pasteAsUser!(t) } : undefined;
    void import("./clipHistory").then((m) => m.openClipboardHistory(into));
  },
  "app.tunnels": () => openTunnelManager(newSshForTunnel),
  "app.knownHosts": () => openKnownHosts(),
  "app.snippets": () => void import("./snippets").then((m) => m.openSnippetManager()),
  "app.netTools": () => openNetworkTools(tabHost()),
  "app.subnet": () => openNetworkTools("", "subnet"),
  "app.ftpServer": () => openFtpServer(),
  "app.tftpServer": () => openFileServer("tftp"),
  "app.httpServer": () => openFileServer("http"),
  "app.syslog": () => openSyslog(),
  "app.importExport": () => void sidebar.importExportMenu(),
  "app.newFolder": () => void sidebar.newFolder(""),
  // A list of devices copied from a mail, a sheet or a ticket: its hosts
  // (as a terminal selection's: each once, no multicast, network or broadcast).
  "app.watchClipboard": () =>
    void Promise.all([import("./clipboard").then((c) => c.readClipboard()), import("./ipLinks"), import("./nettools")]).then(([text, { hostAddresses }, { openMultiWatch }]) => {
      const ips = hostAddresses(text);
      // What to do next, not only what is missing.
      if (!ips.length) return void toast("클립보드에 IPv4 주소가 없습니다. 장비 주소 목록(메일·엑셀 표 등)을 복사한 뒤 다시 실행하세요", "info", 6000);
      openMultiWatch(ips.map((ip) => ({ name: ip, host: ip })));
    }, (err) => void toast(errorText(err), "error")),
  "app.compare": () => void import("./diffView").then((m) => m.openDiffFromMenu()),
  "app.connectHistory": () => void import("./connectHistoryView").then((m) => m.openConnectHistory(undefined, open, sessionTab)),
  "app.lock": () => (appLock.enabled ? void lockNow() : false),
  "app.checkUpdate": () => void checkForUpdate(true),
  "tab.next": () => ws.cycle(1),
  "tab.prev": () => ws.cycle(-1),
  // None marked: said so (a key the user gave it is still taken).
  "tab.nextAlert": () => ws.nextAlertTab() || (toast("경고 표시된 탭이 없습니다", "info", 2000), true),
  "tab.close": () => {
    const t = ws.activeTab;
    if (!t) return false;
    ws.close(t.id);
  },
  "tab.closeOthers": () => {
    const t = ws.activeTab;
    if (!t) return false;
    void ws.closeOthers(t.id);
  },
  "tab.closeEnded": () => {
    if (!ws.endedTabs().length) return void toast("연결이 끊긴 탭이 없습니다", "info", 2500);
    void ws.closeEnded();
  },
  "tab.duplicate": () => {
    const t = ws.activeTab;
    if (!t) return false;
    ws.duplicateHandler?.(t.session);
  },
  "tab.reopenClosed": () => ws.reopenLastClosed(),
  // The tab menu's table of the open tabs; with none open the key is not taken.
  "tab.copyList": () => (ws.tabs.length ? void ws.copyTabTable() : false),
  "tab.reconnect": () => {
    const v = ws.activeTab?.view;
    if (!v?.reconnect) return false;
    v.reconnect();
  },
  ...Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      `tab.go${i + 1}`,
      () => {
        const t = ws.tabs[i];
        if (t) ws.activate(t.id);
      },
    ]),
  ),
  "pane.next": () => ws.focusSlot((ws.focused + 1) % ws.slots.length),
  "layout.single": () => ws.setLayout("single"),
  "layout.cols": () => ws.setLayout("cols"),
  "layout.rows": () => ws.setLayout("rows"),
  "layout.grid": () => ws.setLayout("grid"),
  "broadcast.toggle": () => $("#btn-broadcast").click(),
};
ws.onNewTab = () => void GLOBAL_ACTIONS["app.commandPalette"]();
window.addEventListener("keydown", (e) => {
  // The command palette is open: it handles its own keys (capture phase).
  if (document.querySelector(".modal-backdrop") || document.querySelector(".cmdk-backdrop") || appLock.locked) return;
  const id = actionFor(e, "global");
  const run = id && GLOBAL_ACTIONS[id];
  if (!run) return;
  // Some keys belong to the program in a terminal (F1 for htop, Ctrl+F for less).
  const inTerminal = !!(e.target as Element | null)?.closest?.(".xterm");
  if (inTerminal && ACTIONS.find((a) => a.id === id)?.terminalKeeps) return;
  if (run() === false) return;
  e.preventDefault();
});
// Block the browser's own context menu outside places that provide one.
window.addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest("input, textarea")) e.preventDefault();
});

// ---- window controls (the native title bar is replaced by the top bar) ---------------
if (isTauri) {
  import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    const box = $(".win-controls");
    box.hidden = false;
    const maxBtn = box.querySelector<HTMLElement>('[data-win="max"]')!;
    box.querySelector<HTMLElement>('[data-win="min"]')!.innerHTML = icon("Minus", 16);
    box.querySelector<HTMLElement>('[data-win="close"]')!.innerHTML = icon("X", 17);
    const syncMax = async () => {
      const maximized = await win.isMaximized();
      maxBtn.innerHTML = icon(maximized ? "Copy" : "Square", maximized ? 14 : 13);
      maxBtn.title = maximized ? "이전 크기로" : "최대화";
      app.classList.toggle("maximized", maximized);
    };
    box.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-win]")?.dataset.win;
      if (act === "min") win.minimize();
      if (act === "max") win.toggleMaximize();
      if (act === "close") win.close(); // goes through onCloseRequested below
    });
    await syncMax();
    win.onResized(() => syncMax());
  });
}

// ---- quitting with live connections ----------------------------------------------------
/** The app is going away: its open connections end in their history, and the
 * saved sessions open in tabs are kept for the home screen's "지난번 탭 다시
 * 열기" (a file editor's tab and a quick connection's are not sessions to reopen). */
function appEnding() {
  ws.endAllHistory();
  const saved = new Set(state.sessions.map((s) => s.id));
  saveLastTabs(
    ws.tabs.filter((t) => !t.view.noConnection && saved.has(t.session.id)).map((t) => t.session.id),
    ws.layout,
  );
}
// A page going away any other way (a reload) ends the connection history too.
window.addEventListener("pagehide", appEnding);
if (isTauri) {
  import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    win.onCloseRequested(async (event) => {
      // Tauri closes the window after this handler: an edit made just before
      // must reach the disk first.
      await savesSettled();
      const live = ws.tabs.filter((t) => t.view.state === "connected" || t.view.state === "connecting");
      // Unsaved work is always asked about; open connections only if the user wants that.
      const work = ws.tabs.flatMap((t) => {
        const w = t.view.closeWarning?.();
        return w ? [`<li><b data-i18n-skip>${esc(ws.nameOf(t.view))}</b>: <span>${esc(w)}</span></li>`] : [];
      });
      if (!work.length && (!live.length || !state.settings.confirmClose)) return appEnding();
      event.preventDefault();
      const ok = await confirmDialog({
        title: "BananaConn 종료",
        message: `${work.length ? `저장하지 않았거나 끝나지 않은 작업이 사라집니다.<ul class="clash-list">${work.slice(0, 6).join("")}</ul>` : ""}${
          live.length
            ? `열려 있는 연결 ${live.length}개가 모두 끊어집니다.<br><span class="muted" data-i18n-skip>${live
                .slice(0, 5)
                .map((t) => esc(ws.nameOf(t.view)))
                .join(", ")}</span>${live.length > 5 ? ` 외 ${live.length - 5}개` : ""}`
            : ""
        }`,
        confirm: "종료",
        danger: true,
      });
      if (ok) {
        // Before dispose: the connections end because the app closes, not the remote end.
        appEnding();
        for (const t of [...ws.tabs]) t.view.dispose();
        await win.destroy();
      }
    });
  });
}

// ---- start -------------------------------------------------------------------------
initLock().catch((err) => toast(`잠금 상태를 확인할 수 없습니다: ${errorText(err)}`, "error"));
loadAll()
  .then(renderStatus)
  .catch((err) => toast(`세션 목록을 불러오지 못했습니다: ${errorText(err)}`, "error"));
initFtpServer().catch((err) => console.warn("ftp server status", err));
initFileServers().catch((err) => console.warn("file server status", err));
initSyslog().catch((err) => console.warn("syslog status", err));
renderStatus();
