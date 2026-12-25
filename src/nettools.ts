// Network tools dialog: ping, TCP port check and DNS lookup (backend: nettools.rs).

import { api, on, openExternal } from "./api";
import { writeClipboard } from "./clipboard";
import { icon } from "./icons";
import { tr, userText } from "./i18n";
import { addressKind, expandIpv6, formatIpv6, ipv6Kind, ipv6Subnet, macFormats, reverseName4, sameHost, trimSeparators, reverseName6, reverseZone4, reverseZone6, splitIpv6, parseIpv6Input, parseNetworkList, parseRangeInput, parseSubnetInput, rangeAddresses, rangeToCidrs, splitSubnet, summarizeNetworks, subnetInfo, type SubnetPart } from "./ipLinks";
import { parsePorts, WELL_KNOWN_PORTS, webUrl } from "./wellKnownPorts";
import { parseTarget, PROTOCOLS, type Session } from "./model";
import { STATE_TEXT, type ViewState } from "./workspace";
import { state } from "./store";
import { beep, canOsNotify, contextMenu, ensureNotifyPermission, errorText, esc, flagField, h, type MenuItem, modal, osNotify, requestAttention, sheetCell, tabArrows, toast } from "./ui";

export type NetTool = "ping" | "trace" | "ports" | "dns" | "subnet" | "sweep";

/** Each tool's empty result area: what it does, and inputs to try. */
const EMPTY_TEXT: Record<NetTool, [string, string[]]> = {
  ping: ["주소가 응답하는지와 응답 시간을 봅니다. \"계속 보내기\"를 켜면 끊기거나 다시 응답할 때 알려 줍니다.", ["192.168.0.1", "8.8.8.8"]],
  trace: ["목적지까지 거쳐 가는 라우터(홉)와 구간마다의 응답 시간을 차례로 보여 줍니다.", ["8.8.8.8", "example.com"]],
  ports: ["TCP 포트가 열려 있는지 확인합니다. 오른쪽 칸에 포트를 쉼표로 나눠 적거나 ssh·https 같은 이름, 8000-8010 같은 범위를 적으세요.", ["192.168.0.1", "example.com"]],
  dns: ["이름으로 주소나 MX·TXT 같은 레코드를 찾고, 주소를 넣으면 그 주소의 이름을 찾습니다.", ["example.com", "8.8.8.8"]],
  subnet: ["입력하는 대로 네트워크·브로드캐스트 주소와 쓸 수 있는 주소 범위를 계산합니다. 범위를 넣으면 그 범위를 덮는 CIDR 블록을 구합니다.", ["10.0.0.5/24", "10.0.0.5 255.255.255.0", "10.0.0.5-10.0.0.20", "2001:db8::1/64"]],
  sweep: ["네트워크나 범위 안의 주소마다 ping을 보내 응답하는 주소와 비어 있는 주소를 찾습니다 (한 번에 /22, 주소 1024개까지).", ["192.168.0.0/24", "192.168.0.50-192.168.0.80"]],
};

/** An IPv4 address as typed ("10.0.0.1"): the echo tools take only these. */
export const isIPv4 = (a: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(a) && a.split(".").every((o) => Number(o) <= 255);

/** What a router's "unreachable" answer to a trace says (its IP status). */
const UNREACHABLE: Record<number, string> = {
  11002: "네트워크에 닿을 수 없음",
  11003: "호스트에 닿을 수 없음",
  11004: "프로토콜에 닿을 수 없음",
  11005: "포트에 닿을 수 없음",
};

/** Opens the session editor with these settings (main's): "new session at
 * this address" for an address a sweep found. `beforeConnect` runs when the
 * session is saved to connect, before its tab opens: the dialog closes, so
 * the tab (a host key or password question in it) is not left behind it. */
type NewSessionHandler = (defaults: Partial<Session>, beforeConnect: () => void) => void;
let newSession: NewSessionHandler | null = null;
export function setNewSessionHandler(f: NewSessionHandler) {
  newSession = f;
}
/** Connects to these settings without saving a session (main's): "바로 연결"
 * on an open port the port check found. */
let quickConnect: ((d: Partial<Session>) => void) | null = null;
export function setQuickConnector(f: (d: Partial<Session>) => void) {
  quickConnect = f;
}
/** Opens a saved session in a tab (main's): "connect" on an address a sweep found. */
let openSaved: ((s: Session) => void) | null = null;
export function setSessionOpener(f: (s: Session) => void) {
  openSaved = f;
}
/** "Connect" items for the saved sessions to an address (the first five), for
 * an address menu in a dialog: `close` runs first, so the tab (a host key or
 * password question in it) is not left behind the dialog. One click, one connection. */
export function savedSessionItems(ip: string, close: () => void): MenuItem[] {
  const open = openSaved;
  if (!open) return [];
  return state.sessions
    .filter((s) => sameHost(s.host, ip))
    .slice(0, 5)
    .map((s) => ({ label: "연결", icon: "Play", hint: s.name, userHint: true, action: () => (close(), open(s)) }));
}
/** The open tab connected to an address (main's: the most live of them):
 * its state and a way to bring it to the front, or null when none is open. */
type DeviceTab = { state: ViewState; go: () => void };
let tabOf: (ip: string) => DeviceTab | null = () => null;
export function setDeviceTabFinder(f: (ip: string) => DeviceTab | null) {
  tabOf = f;
}
/** What a dialog's address menu offers for the device itself: its open tab
 * to go to, else its saved sessions to connect (savedSessionItems). `close`
 * runs first, so the tab is not left behind the dialog. */
export function deviceItems(ip: string, close: () => void): MenuItem[] {
  const tab = tabOf(ip);
  return tab ? [{ label: "이 장비의 탭으로 이동", icon: "SquareTerminal", action: () => (close(), tab.go()) }] : savedSessionItems(ip, close);
}
/** The session tree's open-tab dot for an address, as markup ("" when no tab is open). */
function openTabDot(ip: string): string {
  const tab = tabOf(ip);
  return tab ? ` <span class="row-open ${tab.state}" title="${esc(`탭이 열려 있음 · ${STATE_TEXT[tab.state]}`)}"></span>` : "";
}
/** The first saved session's name for each address (lower-case, as the menus match). */
function savedNames(): Map<string, string> {
  const byHost = new Map<string, string>();
  for (const s of state.sessions) {
    const host = s.host.trim().toLowerCase();
    if (host && !byHost.has(host)) byHost.set(host, s.name);
  }
  return byHost;
}
/** The saved sessions' addresses offered as the host box is typed in (a
 * serial port is no address), each once, with its session's name beside it. */
function savedHostOptions(): string {
  const seen = new Set<string>();
  const options: string[] = [];
  const add = (host: string, label: string) => {
    const key = host.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    options.push(`<option value="${esc(host)}" label="${esc(label)}"></option>`);
  };
  // The addresses checked lately first (a saved session's under its name).
  const recent = recentHosts();
  if (recent.length) {
    const keys = new Set(recent.map((x) => x.toLowerCase()));
    const names = new Map<string, string>();
    for (const s of state.sessions) {
      const key = s.host.trim().toLowerCase();
      if (keys.has(key) && !names.has(key) && s.protocol !== "serial") names.set(key, s.name);
    }
    // The list is not translated as a page (data-i18n-skip): its words are.
    for (const x of recent) add(x, names.get(x.toLowerCase()) ?? tr("최근에 확인함"));
  }
  for (const s of state.sessions) {
    const host = s.host.trim();
    if (!host || s.protocol === "serial") continue;
    add(host, s.name);
    if (options.length >= 500) break;
  }
  return options.join("");
}

/** The addresses ping, the trace, the port check and DNS ran on lately,
 * newest first: offered again under the tool's examples and first in the
 * address list. This PC only (PRIVACY.md). */
const RECENT_KEY = "bx.netRecent";
const RECENT_KEPT = 8;
function recentHosts(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, RECENT_KEPT) : [];
  } catch {
    return [];
  }
}
function rememberHost(host: string) {
  const key = host.toLowerCase();
  const list = [host, ...recentHosts().filter((x) => x.toLowerCase() !== key)].slice(0, RECENT_KEPT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Storage full: nothing to offer again, the check itself runs.
  }
}
/** Marks the open tabs connected to a host whose continuous ping went unanswered (main's). */
let markDevice: (host: string) => void = () => {};
export function setDeviceMarker(f: (host: string) => void) {
  markDevice = f;
}
/** The same opener for other windows' address menus (Syslog's senders); null before main sets it. */
export function newSessionHandler(): NewSessionHandler | null {
  return newSession;
}

/** A length of time as m:ss, or h:mm:ss from an hour (the same in every language). */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mmss = `${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, "0")}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mmss.padStart(5, "0")}` : mmss;
}

/** The port check's starting list. */
const DEFAULT_PORTS = "22, 23, 80, 443, 3389, 5900";

/** Sessions a direct TCP check can say something about (see checkReachable). */
const directlyCheckable = (s: Pick<Session, "protocol" | "host" | "options">) =>
  !!s.host.trim() && s.protocol !== "serial" && s.protocol !== "tftp" && !s.options.proxyType && !String(s.options.jumpHost ?? "").trim() && !s.options.gateway;

/** A checkReachableMany run is going: a second click would only stack a
 * second set of connects and a second result dialog. */
let manyRunning = false;

/** Check many saved sessions at once (8 at a time) and show one table. */
/** `connect`: double-clicking a row closes the dialog and opens that session. */
export async function checkReachableMany(list: Session[], connect?: (s: Session) => void): Promise<void> {
  if (!list.length) return void toast("확인할 세션이 없습니다", "info");
  if (manyRunning) return void toast("확인하는 중...", "info");
  manyRunning = true;
  try {
    await runReachableMany(list, connect);
  } finally {
    manyRunning = false;
  }
}

async function runReachableMany(list: Session[], connect?: (s: Session) => void): Promise<void> {
  const todo = list.filter(directlyCheckable);
  // Sessions to the same host:port (another user, another protocol option)
  // share one connect: same answer, fewer connects to the server.
  const target = (s: Session) => `${s.host.trim().toLowerCase()}\n${s.port || PROTOCOLS[s.protocol].port}`;
  const targets = [...new Set(todo.map(target))];
  const byTarget = new Map<string, { open: boolean; text: string }>();
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const key = targets[next++];
      const [host, port] = key.split("\n");
      try {
        const [r] = await api.netPorts(host, [Number(port)]);
        byTarget.set(key, r?.open ? { open: true, text: `열려 있음 (${r.ms ?? 0}ms)` } : { open: false, text: r?.detail ?? "응답 없음" });
      } catch (err) {
        byTarget.set(key, { open: false, text: errorText(err) });
      }
    }
  };
  // An unanswered host takes up to 3 s per address: say something meanwhile.
  const working = todo.length ? toast("확인하는 중...", "info", 120_000) : null;
  try {
    await Promise.all(Array.from({ length: Math.min(8, targets.length) }, worker));
  } finally {
    working?.();
  }
  const results = new Map<string, { open: boolean; text: string }>();
  for (const s of todo) {
    const r = byTarget.get(target(s));
    if (r) results.set(s.id, r);
  }
  const open = [...results.values()].filter((r) => r.open).length;
  // Problems first: failed, then not tested, then open (stable within each).
  const rank = (s: Session) => {
    const r = results.get(s.id);
    return r ? (r.open ? 2 : 0) : 1;
  };
  const rows = [...list]
    .sort((a, b) => rank(a) - rank(b))
    .map((s) => {
      const r = results.get(s.id);
      const port = s.port || PROTOCOLS[s.protocol].port;
      return `<tr data-sid="${esc(s.id)}"><td data-i18n-skip><b>${esc(s.name || s.host)}</b></td><td class="mono" data-i18n-skip>${esc(`${s.host}:${port}`)}</td>
        <td class="${r ? (r.open ? "ok" : "bad") : "muted"}">${esc(r ? r.text : "확인하지 않음 (프록시·점프 호스트·게이트웨이·시리얼·TFTP)")}</td></tr>`;
    })
    .join("");
  const failed = todo.filter((s) => results.get(s.id)?.open === false);
  const recheck = failed.length ? `<button class="btn" data-recheck>${icon("RefreshCw", 14)}실패한 세션 다시 확인</button>` : "";
  const m = modal({
    title: "연결 확인 결과",
    icon: "Activity",
    width: 640,
    body: `<p class="muted small">${esc(`${todo.length}개 중 ${open}개 열림`)}</p><table class="reach-table"><thead><tr><th>이름</th><th>주소</th><th>상태</th></tr></thead><tbody>${rows}</tbody></table>`,
    footer: `${recheck}<button class="btn" data-copy-result>${icon("Copy", 14)}결과 복사</button><button class="btn btn-primary" data-close>닫기</button>`,
  });
  m.root.querySelector("[data-recheck]")?.addEventListener("click", () => {
    m.close();
    void checkReachableMany(failed, connect);
  });
  if (connect) {
    m.root.querySelector(".reach-table")!.classList.add("can-open");
    // Rows are reachable with Tab and open with Enter too, not only by mouse.
    m.root.querySelectorAll("tbody tr").forEach((tr) => {
      tr.setAttribute("title", "두 번 누르면 연결합니다");
      tr.setAttribute("tabindex", "0");
    });
    const open = (e: Event) => {
      const id = (e.target as HTMLElement).closest<HTMLElement>("tr[data-sid]")?.dataset.sid;
      const s = id && list.find((x) => x.id === id);
      if (!s) return;
      m.close();
      connect(s);
    };
    const body = m.root.querySelector("tbody")!;
    body.addEventListener("dblclick", open);
    body.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !(e.target as HTMLElement).matches("tr[data-sid]")) return;
      e.preventDefault();
      open(e);
    });
  }
  // The table as shown (in the screen language), one tab-separated line per row,
  // to paste into a spreadsheet: a session name starting with "=" stays text.
  m.root.querySelector("[data-copy-result]")!.addEventListener("click", () => {
    const lines = [...m.root.querySelectorAll<HTMLTableRowElement>(".reach-table tr")].map((tr) => [...tr.cells].map((c) => sheetCell(c.innerText.trim())).join("\t"));
    void writeClipboard(lines.join("\n"));
    toast("결과를 복사했습니다", "success", 1500);
  });
}

/** Where a check's answer goes: a toast, or a line beside the button that
 * asked (the session editor's), kept until the next check. */
export type CheckReport = (kind: "busy" | "success" | "warn" | "error" | "info", text: string) => void;
const toastReport: CheckReport = (() => {
  let working: (() => void) | null = null;
  return (kind, text) => {
    working?.();
    working = null;
    if (kind === "busy") working = toast(text, "info", 120_000);
    else toast(text, kind, kind === "success" ? 4000 : 8000);
  };
})();

/** Can this PC reach the session's host:port directly? With what to look at
 * when not: nothing listening (refused), or no answer at all (a wrong address,
 * a firewall). Not for serial/TFTP (no TCP port), and not through a proxy, jump
 * host or gateway, where a direct connect would not tell how the session connects. */
export async function checkReachable(s: Pick<Session, "protocol" | "host" | "port" | "options">, report: CheckReport = toastReport): Promise<void> {
  const host = s.host.trim();
  if (!host) return void report("warn", "호스트를 입력하세요");
  if (s.protocol === "serial" || s.protocol === "tftp") return void report("info", "시리얼과 TFTP는 연결 확인을 할 수 없습니다");
  if (s.options.proxyType || String(s.options.jumpHost ?? "").trim() || s.options.gateway)
    return void report("info", "프록시·점프 호스트·게이트웨이를 거치는 세션은 직접 확인할 수 없습니다");
  const port = s.port || PROTOCOLS[s.protocol].port;
  const at = userText(`${host}:${port}`);
  report("busy", "확인하는 중...");
  try {
    const [r] = await api.netPorts(host, [port]);
    if (r?.open) report("success", `${at} 열림 (${r.ms ?? 0}ms): 이 PC에서 접속할 수 있습니다`);
    else if (r?.state === "refused") report("warn", `${at} 닫힘: 장비는 응답했지만 이 포트에서 받는 서비스가 없습니다. 포트 번호를 확인하세요`);
    else if (r?.state === "timeout") report("warn", `${at} 응답 없음: 주소가 맞는지, 방화벽이 막는지 확인하세요`);
    else report("warn", `${at} — ${r?.detail ?? "응답 없음"}`);
  } catch (err) {
    report("error", errorText(err));
  }
}

/** A row of the subnet calculator's result. A value (a mask, a network) is
 * often wanted alone, for a device's configuration or an ACL: a click (or
 * Enter) copies just it. The row as text is unchanged for "결과 복사". Only the
 * value is kept from translation: its button's title is translated. */
function subnetRow(label: string, value: string, mono = true): string {
  return `<tr><th>${label}</th>${
    mono ? `<td class="mono"><button type="button" class="cell-copy" data-copy-cell title="복사"><span data-i18n-skip>${esc(value)}</span></button></td>` : `<td>${esc(value)}</td>`
  }</tr>`;
}

/** The subnet calculator's result for an address and prefix length. */
function subnetTable(ip: string, prefix: number): string {
  const s = subnetInfo(ip, prefix);
  // Where its PTR record lives, and the network's reverse zone (on an octet).
  const zone4 = reverseZone4(s.network, prefix);
  return `<table class="nettools-table subnet-table"><tbody>
      ${subnetRow("주소", `${ip}/${prefix}`)}
      ${subnetRow("종류", addressKind(ip), false)}
      ${subnetRow("네트워크", `${s.network}/${prefix}`)}
      ${prefix < 31 ? subnetRow("브로드캐스트", s.broadcast) : ""}
      ${subnetRow("사용 가능한 범위", s.first === s.last ? s.first : `${s.first} – ${s.last}`)}
      ${subnetRow("호스트 수", s.hosts.toLocaleString())}
      ${subnetRow("서브넷 마스크", s.mask)}
      ${subnetRow("와일드카드 마스크", s.wildcard)}
      ${subnetRow("PTR 이름", reverseName4(ip))}
      ${zone4 ? subnetRow("역방향 영역", zone4) : ""}
    </tbody></table>${prefix === 31 ? `<p class="muted small">/31은 점대점 링크라 두 주소를 모두 씁니다 (RFC 3021).</p>` : ""}${prefix < 32 ? splitControl(prefix) : ""}`;
}

/** Under the calculator's result: the network split into longer prefixes
 * (8 bits more at most, 256 subnets). Not part of what Copy takes. */
function splitControl(prefix: number, bits = 32): string {
  const options = Array.from({ length: Math.min(8, bits - prefix) }, (_, i) => prefix + 1 + i)
    .map((q) => `<option value="${q}">/${q} × ${2 ** (q - prefix)}</option>`)
    .join("");
  return `<div class="subnet-split"><label data-no-copy><span>더 작은 서브넷으로 나누기</span>
      <select data-split data-i18n-skip><option value="">—</option>${options}</select></label><div data-split-out></div></div>`;
}

/** The subnet calculator's result for an IPv6 address and prefix length. */
function ipv6Table(n: bigint, prefix: number, assumed: boolean): string {
  const s = ipv6Subnet(n, prefix);
  const bits = 128 - prefix;
  const zone6 = reverseZone6(n, prefix);
  return `<table class="nettools-table subnet-table"><tbody>
      ${subnetRow("주소", `${formatIpv6(n)}/${prefix}`)}
      ${subnetRow("전체 표기", expandIpv6(n))}
      ${subnetRow("종류", ipv6Kind(n), false)}
      ${subnetRow("네트워크", `${formatIpv6(s.network)}/${prefix}`)}
      ${subnetRow("주소 범위", s.size === 1n ? formatIpv6(s.network) : `${formatIpv6(s.network)} – ${formatIpv6(s.last)}`)}
      ${subnetRow("주소 수", bits > 20 ? `2^${bits} (${s.size.toLocaleString()})` : s.size.toLocaleString())}
      ${subnetRow("PTR 이름", reverseName6(n))}
      ${zone6 ? subnetRow("역방향 영역", zone6) : ""}
    </tbody></table>${assumed ? `<p class="muted small">접두사 없이 입력하면 /64로 계산합니다 (다른 길이는 /48처럼 주소 뒤에 적으세요).</p>` : ""}${prefix < 128 ? splitControl(prefix, 128) : ""}`;
}

/** The IPv6 subnets of a split (all the same size), the one holding the address typed marked. */
function splitTable6(parts: { network: bigint; last: bigint; mine: boolean }[], into: number): string {
  const rows = parts
    .map(
      (s) => `<tr${s.mine ? ' class="mine"' : ""}><td class="mono" data-i18n-skip>${esc(`${formatIpv6(s.network)}/${into}`)}</td>
        <td class="mono" data-i18n-skip>${esc(s.network === s.last ? formatIpv6(s.network) : `${formatIpv6(s.network)} – ${formatIpv6(s.last)}`)}</td></tr>`,
    )
    .join("");
  return `<table class="nettools-table subnet-parts"><thead><tr><th>서브넷</th><th>주소 범위</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** CIDR blocks as a table: each block, its first and last address, its size. */
function blockTable(blocks: { network: string; prefix: number; size: number }[]): string {
  const last = (b: { network: string; size: number }) => {
    const n = b.network.split(".").reduce((a, o) => a * 256 + Number(o), 0) + b.size - 1;
    return [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");
  };
  const rows = blocks
    .map(
      (b) => `<tr><td class="mono" data-i18n-skip>${esc(`${b.network}/${b.prefix}`)}</td><td class="mono" data-i18n-skip>${esc(b.network)}</td>
        <td class="mono" data-i18n-skip>${esc(last(b))}</td><td class="mono" data-i18n-skip>${b.size.toLocaleString()}</td></tr>`,
    )
    .join("");
  return `<table class="nettools-table subnet-parts"><thead><tr><th>CIDR</th><th>시작</th><th>끝</th><th>주소 수</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** An address range as the fewest CIDR blocks that cover it exactly. */
function rangeTable(from: string, to: string): string {
  const blocks = rangeToCidrs(from, to);
  const total = blocks.reduce((n, b) => n + b.size, 0);
  return `<p class="muted small"><span class="mono" data-i18n-skip>${esc(from)} – ${esc(to)}</span> · ${blocks.length === 1 ? "하나의 서브넷입니다" : `주소 ${total.toLocaleString()}개를 CIDR ${blocks.length}개로 덮습니다`}</p>
    ${blockTable(blocks)}`;
}

/** Several networks summarized: merged exactly (nothing added), and the one
 * network that covers them all, with the addresses it adds. */
function summaryTable(nets: { ip: string; prefix: number }[]): string {
  const s = summarizeNetworks(nets);
  const covering = `${s.covering.network}/${s.covering.prefix}`;
  return `<p class="muted small">${`네트워크 ${nets.length}개를 정확히 합치면 ${s.exact.length}개입니다`}</p>
    ${blockTable(s.exact)}
    <table class="nettools-table subnet-table"><tbody><tr><th>모두 덮는 네트워크</th><td class="mono" data-i18n-skip>${esc(covering)}</td></tr>
      <tr><th>그중 입력에 없는 주소</th><td class="mono" data-i18n-skip>${s.extra.toLocaleString()}</td></tr></tbody></table>${
        // Entries already inside another (a route or an ACL line that does nothing more).
        s.covered.length
          ? `<p class="muted small">${esc(`다른 항목 안에 이미 들어 있는 항목 ${s.covered.length}개`)}</p>
            <table class="nettools-table"><thead><tr><th>항목</th><th>들어 있는 곳</th></tr></thead><tbody>${s.covered
              .map((c) => `<tr><td class="mono" data-i18n-skip>${esc(c.net)}</td><td class="mono" data-i18n-skip>${esc(c.by)}</td></tr>`)
              .join("")}</tbody></table>`
          : ""
      }`;
}

/** The subnets of a split, the one holding the address typed marked. */
function splitTable(parts: SubnetPart[], into: number): string {
  const rows = parts
    .map(
      (s) => `<tr${s.mine ? ' class="mine"' : ""}><td class="mono" data-i18n-skip>${esc(`${s.network}/${into}`)}</td>
        <td class="mono" data-i18n-skip>${esc(s.first === s.last ? s.first : `${s.first} – ${s.last}`)}</td>
        ${into < 31 ? `<td class="mono" data-i18n-skip>${esc(s.broadcast)}</td>` : ""}<td class="mono" data-i18n-skip>${s.hosts.toLocaleString()}</td></tr>`,
    )
    .join("");
  return `<table class="nettools-table subnet-parts"><thead><tr><th>서브넷</th><th>사용 가능한 범위</th>${into < 31 ? "<th>브로드캐스트</th>" : ""}<th>호스트 수</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** The IPv4 address the IPv4-only tools use for `target`: itself, or a
 * name's first IPv4 address; none for an IPv6 address (looking that up
 * would only wait for its reverse name to fail the same way). */
async function ipv4Of(target: string): Promise<string | undefined> {
  if (isIPv4(target)) return target;
  if (target.includes(":")) return undefined;
  return (await api.netDns(target)).addresses.find(isIPv4);
}

/** Well-known ports whose service does not start with a TLS handshake (plain
 * text, or TLS only after a STARTTLS-like step: SMTP, IMAP, LDAP, PostgreSQL;
 * SSH, RDP and VNC have their own): no certificate button on them. Any other
 * open port may be TLS (443, 8443, a vendor's 9443) and gets one. */
const NOT_TLS = new Set([21, 22, 23, 25, 53, 80, 110, 111, 119, 135, 139, 143, 179, 389, 445, 514, 515, 587, 830, 873, 1433, 1521, 1723, 1883, 2049, 3306, 3389, 5432, 5900, 5985, 6379, 8080, 9100, 27017]);

/** Well-known ports whose service sends its greeting before the client says
 * anything: SSH (RFC 4253 4.2), FTP, SMTP and submission, POP3, IMAP. */
const SPEAKS_FIRST = new Set([21, 22, 25, 110, 143, 587]);

/** A certificate as the port check shows it: what it names, who issued it,
 * how long it is valid (days left, or since it expired) and whether this PC
 * trusts it for the name connected to. */
function certificateTable(endpoint: string, t: Awaited<ReturnType<typeof api.netTls>>): string {
  const row = (label: string, value: string, mono = true) => `<tr><th>${label}</th><td${mono ? ` class="mono" data-i18n-skip` : ""}>${value}</td></tr>`;
  const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
  const left = Math.floor((t.cert.notAfter * 1000 - Date.now()) / 86_400_000);
  const due = left < 0 ? `<span class="danger-text">${esc(`${-left}일 지남`)}</span>` : left <= 30 ? `<span class="warn-text">${esc(`${left}일 남음`)}</span>` : esc(`${left}일 남음`);
  return `<p class="muted small"><span class="mono" data-i18n-skip>${esc(endpoint)}</span> · ${esc(`${t.ms} ms`)}</p>
    <table class="nettools-table subnet-table"><tbody>
      ${row("신뢰", t.untrusted ? `<span class="danger-text">${icon("X", 13)} ${esc(t.untrusted)}</span>` : `${icon("Check", 13)} ${esc("이 PC가 신뢰하는 인증서입니다")}`, false)}
      ${/* Said apart: an expired self-signed one is reported as expired only. */ t.cert.selfSigned ? row("발급", esc("자체 서명 인증서 (발급자가 자기 자신)"), false) : ""}
      ${row("주체", esc(t.cert.subject))}
      ${row("이름 (SAN)", esc(t.cert.names.join(", ") || "-"))}
      ${row("발급자", esc(t.cert.issuer))}
      ${row("유효 기간", `<span class="mono" data-i18n-skip>${day(t.cert.notBefore)} ~ ${day(t.cert.notAfter)}</span> (${due})`, false)}
      ${row("TLS", esc(`${t.version} · ${t.cipher}`))}
      ${row("인증서 수", String(t.chain))}
      ${row("SHA-256 지문", esc(t.cert.fingerprint))}
    </tbody></table>`;
}

/** The TCP ports whose kind of session the app opens (TFTP is UDP: not found by the port check). */
const PORT_PROTOCOL: Record<number, Session["protocol"]> = { 21: "ftp", 22: "ssh", 23: "telnet", 990: "ftps", 3389: "rdp", 5900: "vnc" };

/** A result table (a sweep's, a port check's) sorted by the column whose
 * heading is clicked (again: the other way). Each column's kind is read from
 * its cells at the click (names come in later): addresses as numbers, round
 * trips as times (none last), whole numbers (ports) as numbers, the rest as
 * text (empty last). */
function sortableTable(table: HTMLTableElement) {
  table.classList.add("sortable");
  const heads = [...table.tHead!.rows[0].cells];
  const ipNum = (ip: string) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
  heads.forEach((th, col) => {
    // By keyboard too: Tab to a heading, Enter or Space sorts (as the address links open).
    th.tabIndex = 0;
    th.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      th.click();
    });
    th.addEventListener("click", () => {
      const body = table.tBodies[0];
      const up = th.getAttribute("aria-sort") !== "ascending";
      heads.forEach((h) => h.removeAttribute("aria-sort"));
      th.setAttribute("aria-sort", up ? "ascending" : "descending");
      // A cell's own text: a button beside it (the certificate check) is not sorted by.
      const text = (row: HTMLTableRowElement) => [...(row.cells[col]?.childNodes ?? [])].filter((n) => !(n instanceof Element && n.matches(".tls-cert-btn"))).map((n) => n.textContent).join("").trim();
      const all = [...body.rows];
      const kind = all.some((r) => r.cells[col]?.querySelector("[data-ip]:not([data-port])"))
        ? "ip"
        : all.some((r) => /^\d+ ms$/.test(text(r)))
          ? "ms"
          : all.every((r) => /^\d*$/.test(text(r)))
            ? "num"
            : "text";
      const key = (row: HTMLTableRowElement): number | string => {
        const t = text(row);
        if (kind === "ip") return ipNum(row.cells[col].querySelector<HTMLElement>("[data-ip]:not([data-port])")?.dataset.ip ?? "");
        if (kind === "ms") return /^\d+ ms$/.test(t) ? Number.parseInt(t, 10) : Infinity;
        if (kind === "num") return t ? Number(t) : Infinity;
        return t.toLowerCase();
      };
      const rows = [...body.rows].map((r) => ({ r, k: key(r) }));
      rows.sort((a, b) => {
        // An empty name or MAC, or no round trip, stays at the end either way.
        const ea = a.k === "" || a.k === Infinity;
        const eb = b.k === "" || b.k === Infinity;
        if (ea !== eb) return ea ? 1 : -1;
        const c = typeof a.k === "number" && typeof b.k === "number" ? a.k - b.k : String(a.k).localeCompare(String(b.k), undefined, { numeric: true });
        return up ? c : -c;
      });
      body.append(...rows.map((x) => x.r));
    });
  });
}

/** The host addresses of a subnet, as a sweep pings them (the backend's
 * sweep_targets): the network and broadcast addresses left out, except in
 * a /31 (both are hosts) and a /32 (the one address). */
function hostsOf(ip: string, prefix: number): string[] {
  const s = subnetInfo(ip, prefix);
  const num = (d: string) => d.split(".").reduce((n, o) => n * 256 + Number(o), 0);
  const out: string[] = [];
  for (let n = num(s.first); n <= num(s.last); n++) out.push([24, 16, 8, 0].map((k) => Math.floor(n / 2 ** k) % 256).join("."));
  return out;
}

/** The addresses each range's last finished sweep found, keyed by its first
 * and last host: a later sweep of the same range shows what came and what no
 * longer answers (a device just plugged in, one gone down). Kept across runs
 * (the last SWEEPS_KEPT ranges) so today's sweep compares with yesterday's. */
const SWEEPS_KEY = "bx.lastSweeps";
const SWEEPS_KEPT = 20;
const lastSweeps = loadSweeps();

function loadSweeps(): Map<string, { at: number; ips: Set<string> }> {
  const out = new Map<string, { at: number; ips: Set<string> }>();
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SWEEPS_KEY) ?? "[]");
    // An entry of another shape (an edited or older store) is left out.
    if (Array.isArray(raw))
      for (const e of raw)
        if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number" && Array.isArray(e[2]) && e[2].every((ip: unknown) => typeof ip === "string"))
          out.set(e[0], { at: e[1], ips: new Set(e[2] as string[]) });
  } catch {
    // None kept: the first sweep of each range has nothing to compare with.
  }
  return out;
}

/** This range's finished sweep, as the one the next compares with (the oldest ranges dropped). */
/** The addresses the kept sweeps found, the latest sweep's first, each once. */
export function recentSweepHosts(): string[] {
  const out = new Set<string>();
  for (const s of [...lastSweeps.values()].sort((a, b) => b.at - a.at)) for (const ip of s.ips) out.add(ip);
  return [...out];
}

function rememberSweep(key: string, ips: Set<string>) {
  lastSweeps.delete(key);
  lastSweeps.set(key, { at: Date.now(), ips });
  while (lastSweeps.size > SWEEPS_KEPT) lastSweeps.delete(lastSweeps.keys().next().value!);
  try {
    localStorage.setItem(SWEEPS_KEY, JSON.stringify([...lastSweeps].map(([k, v]) => [k, v.at, [...v.ips]])));
  } catch {
    // Not kept for the next run; this one still compares.
  }
}

/** When the last sweep was: its time today, its date and time before. */
function sweepTime(at: number): string {
  const d = new Date(at);
  const time = d.toTimeString().slice(0, 8);
  if (d.toDateString() === new Date().toDateString()) return time;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${time.slice(0, 5)}`;
}

/** The network tools dialog, on `initialTool`. The subnet calculator can start
 * with a prefix length (one read next to the address in terminal output). */
/** `startNow`: start the tool at once on `initialHost` (an address picked in the output).
 * `continuous`: the ping as "Keep sending" (watching a device come back after a restart). */
/** `closeUnder`: closes the windows this one was opened from (the Syslog
 * window): going to a device's tab or connecting closes them too, so the tab
 * is not left behind them. */
export function openNetworkTools(initialHost = "", initialTool: NetTool = "ping", initialPrefix: number | null = null, startNow = false, continuous = false, closeUnder?: () => void) {
  let tool: NetTool = "ping";
  /** The host box's suggestions (one list per dialog). */
  const hostListId = `nettools-hosts-${crypto.randomUUID()}`;
  let busy = false;
  /** The ping running now, so "Stop" and closing the dialog end ping.exe. */
  let pingId: string | null = null;
  const stopPing = () => pingId && api.netPingCancel(pingId).catch(() => {});
  /** The sweep running now: "Stop" and closing the dialog end it. */
  let sweepId: string | null = null;
  const stopSweep = () => sweepId && api.netSweepCancel(sweepId).catch(() => {});
  /** The continuous ping running now (Ping with "계속 보내기"). */
  let watchId: string | null = null;
  /** The echoes have started (net_watch called), so there is something to stop. */
  let watchStarted = false;
  const stopWatch = () => {
    const id = watchId;
    watchId = null;
    if (id && watchStarted) void api.netWatchStop(id).catch(() => {});
  };
  /** The trace running now, and whether net_trace has been called for it. */
  let traceId: string | null = null;
  let traceStarted = false;
  const stopTrace = () => {
    const id = traceId;
    traceId = null;
    if (id && traceStarted) void api.netTraceStop(id).catch(() => {});
  };
  /** This window and those it was opened from: for going to a tab or connecting. */
  const closeAll = () => {
    m.close();
    closeUnder?.();
  };
  const m = modal({
    title: "네트워크 도구",
    icon: "Activity",
    width: 640,
    body: `<div class="nettools">
        <div class="seg nettools-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" data-tool="ping" class="on">${icon("Activity", 14)}Ping</button>
          <button type="button" role="tab" aria-selected="false" data-tool="trace">${icon("Waypoints", 14)}경로 추적</button>
          <button type="button" role="tab" aria-selected="false" data-tool="ports">${icon("Unplug", 14)}포트 확인</button>
          <button type="button" role="tab" aria-selected="false" data-tool="dns">${icon("Globe", 14)}DNS 조회</button>
          <button type="button" role="tab" aria-selected="false" data-tool="subnet">${icon("Network", 14)}서브넷 계산</button>
          <button type="button" role="tab" aria-selected="false" data-tool="sweep">${icon("Radar", 14)}IP 스캔</button>
        </div>
        <form class="form nettools-form" autocomplete="off" novalidate>
          <div class="inline">
            <input name="host" placeholder="호스트 또는 IP (예: 192.168.0.1)" spellcheck="false" value="${esc(initialHost)}" list="${hostListId}"/>
            <datalist id="${hostListId}" data-i18n-skip>${savedHostOptions()}</datalist>
            <span class="nettools-cap" aria-hidden="true">보낼 횟수</span>
            <input name="extra" class="nettools-extra" spellcheck="false"/>
            <select name="dnsType" class="nettools-extra" title="레코드 종류" hidden><option value="">A · AAAA</option><option>MX</option><option>TXT</option><option>CNAME</option><option>NS</option><option>SOA</option><option>SRV</option><option value="ALL">모두</option></select>
            <label class="check nettools-cont" title="중지할 때까지 1초마다 보내고, 끊기거나 다시 응답하면 알립니다"><input type="checkbox" name="cont"/>계속 보내기</label>
            <button type="submit" class="btn btn-primary" data-run>${icon("Play", 14)}실행</button>
          </div>
        </form>
        <div class="nettools-out" role="log"></div>
      </div>`,
    footer: `<button class="btn" data-close>닫기</button><button class="btn" data-watch-hits hidden>${icon("Radar", 14)}응답한 주소 지켜보기</button><button class="btn" data-copy-free hidden>${icon("Copy", 14)}응답 없는 주소 복사</button><button class="btn" data-copy-result hidden>${icon("Copy", 14)}결과 복사</button>`,
    onClose: () => {
      void stopPing();
      void stopSweep();
      void stopWatch();
      void stopTrace();
    },
  });
  // novalidate: the code reads the boxes itself (count clamped, ports and
  // prefix parsed); the browser's own check would silently block Run when the
  // box it objects to is hidden (DNS lookup).
  const form = m.root.querySelector<HTMLFormElement>(".nettools-form")!;
  const host = form.querySelector<HTMLInputElement>("[name=host]")!;
  const hostList = form.querySelector<HTMLDataListElement>("datalist")!;
  const extra = form.querySelector<HTMLInputElement>("[name=extra]")!;
  // The DNS tool's record type: addresses (A, AAAA; a name of an address) or one kind of record.
  const dnsType = form.querySelector<HTMLSelectElement>("[name=dnsType]")!;
  const cont = form.querySelector<HTMLInputElement>("[name=cont]")!;
  const contBox = form.querySelector<HTMLElement>(".nettools-cont")!;
  // What the small box beside the address is for, written before it (its
  // tooltip alone left a bare "4" or "30" to guess at).
  const extraCap = form.querySelector<HTMLElement>(".nettools-cap")!;
  // A count means nothing to a ping that goes on until stopped.
  cont.addEventListener("change", () => (extra.disabled = cont.checked));
  const out = m.root.querySelector<HTMLElement>(".nettools-out")!;
  const run = m.root.querySelector<HTMLButtonElement>("[data-run]")!;
  const copyBtn = m.root.querySelector<HTMLButtonElement>("[data-copy-result]")!;
  // The addresses the last sweep found no answer at (a free one to take).
  const freeBtn = m.root.querySelector<HTMLButtonElement>("[data-copy-free]")!;
  let free: string[] = [];
  /** The network the last finished sweep was run on, and its results while
   * another tool is used (an address in them pinged): shown again together
   * on coming back to the sweep. */
  let swept: { host: string; prefix: string } | null = null;
  let kept: Node[] | null = null;
  /** The last result of each check (ping, trace, ports, DNS) and what it was
   * run on: shown again on coming back to that check while the box holds the
   * same address, else the check's own empty state (a ping's output never
   * sits under "Port check", its copy button copying it). `shown`: what the
   * result on screen is for. */
  const results = new Map<NetTool, { host: string; extra: string; nodes: Node[]; copy: boolean }>();
  let shown: { host: string; extra: string } | null = null;
  // The addresses the last sweep had answer its ping (one seen by ARP alone
  // would never answer the watch's ping either), to watch through a
  // maintenance window: by a saved session's name when there is one.
  const watchBtn = m.root.querySelector<HTMLButtonElement>("[data-watch-hits]")!;
  let answered: string[] = [];
  watchBtn.addEventListener("click", () => {
    if (!answered.length) return;
    const names = savedNames();
    openMultiWatch(answered.map((ip) => ({ name: names.get(ip) || ip, host: ip })), closeAll);
  });
  freeBtn.addEventListener("click", () => {
    if (!free.length) return;
    void writeClipboard(free.join("\n"));
    toast(`응답 없는 주소 ${free.length}개를 복사했습니다`, "success", 2000);
  });
  copyBtn.addEventListener("click", () => {
    // As shown (a table as tab-separated rows), without the sweep's "new" marks:
    // an address cell pasted elsewhere stays just the address.
    // Table cells one by one, so a name from DNS or a saved session that
    // starts with "=" stays text in a spreadsheet; other text as shown.
    const textOf = (el: HTMLElement): string =>
      el instanceof HTMLTableElement
        ? [...el.rows].map((row) => [...row.cells].map((c) => sheetCell(c.innerText.replace(/[\t\r\n]+/g, " ").trim())).join("\t")).join("\n")
        : // A part to leave out ([data-no-copy]) is looked for whether or not a
          // table is there yet (the split's control before a split is chosen).
          el.querySelector("table, [data-no-copy]")
          ? [...el.children]
              .filter((c) => !c.hasAttribute("data-no-copy"))
              .map((c) => textOf(c as HTMLElement))
              .filter(Boolean)
              .join("\n")
          : el.innerText.trim();
    out.classList.add("copying");
    const text = textOf(out).trim();
    out.classList.remove("copying");
    if (!text) return;
    void writeClipboard(text);
    toast("결과를 복사했습니다", "success", 1500);
  });

  /** No results yet: what the tool does and what it takes, the examples
   * buttons that put themselves in the address box (the box's own hint is
   * one line, too narrow for the forms a range or a list takes). */
  const placeholder = () => {
    const [what, examples] = EMPTY_TEXT[tool];
    const chip = (x: string) => `<button type="button" class="nettools-example" data-example="${esc(x)}" title="주소 칸에 넣기"><span data-i18n-skip>${esc(x)}</span></button>`;
    // The calculator and the scan take networks, not the hosts checked here.
    const recent = tool === "subnet" || tool === "sweep" ? [] : recentHosts();
    out.innerHTML = `<div class="nettools-empty" data-empty><p class="muted">${esc(what)}</p><p class="nettools-examples"><span class="muted small">예:</span>${examples.map(chip).join("")}</p>${
      recent.length
        ? `<p class="nettools-examples"><span class="muted small">최근:</span>${recent.map(chip).join("")}<button type="button" class="nettools-recent-clear" data-recent-clear title="최근에 확인한 주소 목록을 지웁니다">지우기</button></p>`
        : ""
    }</div>`;
    copyBtn.hidden = true;
    freeBtn.hidden = watchBtn.hidden = true;
  };
  /** A prefix typed with the address ("/24", a mask) is the one used: shown
   * in the prefix box, which then takes no input of its own. */
  const mirrorPrefix = () => {
    // A range ("10.0.0.5 - 10.0.0.20") takes no prefix at all: the box,
    // disabled, shows the prefix's own value (not another tool's, such as
    // Ping's count, which a scan would then keep as its prefix).
    // Several networks carry their own prefixes: the same.
    if (parseRangeInput(trimSeparators(host.value)) || parseNetworkList(host.value)) {
      extra.disabled = true;
      if (extra.value !== ownPrefix) extra.value = ownPrefix;
      return null;
    }
    const parsed = parseSubnetInput(trimSeparators(host.value));
    const carried = parsed?.prefix ?? null;
    extra.disabled = carried !== null;
    const shown = carried !== null ? String(carried) : ownPrefix;
    if (extra.value !== shown) extra.value = shown;
    return parsed;
  };
  /** The prefix box's own value (typed there, or read with the address in
   * terminal output): shown again once the address stops carrying one. */
  let ownPrefix = "24";
  /** The network the calculator shows, and the split chosen under it. */
  let subnetShown: { ip: string; prefix: number } | null = null;
  let v6Shown: { n: bigint; prefix: number } | null = null;
  let splitInto: number | null = null;
  /** Which kind of network the split was chosen for: a /26 picked under an
   * IPv4 /24 is not carried to an IPv6 network (where it would cut a /20
   * into 64 pieces), nor the other way. */
  let splitFamily: "v4" | "v6" = "v4";
  /** The calculator works as it is typed into; `strict` (Enter, Run) also
   * says what is wrong with an entry it cannot read. A prefix typed with the
   * address ("/24", a mask) is the one used, and shown in the prefix box. */
  const calculate = (strict: boolean) => {
    v6Shown = null;
    // The prefix box's range is IPv4's, but for an IPv6 address (below).
    extra.max = "32";
    extra.title = "접두사 길이 (0~32)";
    // A range ("10.0.0.5 - 10.0.0.20"): the CIDR blocks that cover it, for an
    // ACL or a firewall rule. The prefix box says nothing about a range.
    const range = parseRangeInput(trimSeparators(host.value));
    if (range) {
      mirrorPrefix();
      subnetShown = null;
      out.innerHTML = rangeTable(range.from, range.to);
      copyBtn.hidden = false;
      return;
    }
    // IPv6 ("2001:db8::1/64"); without a prefix, a /64 (a LAN's), shown in
    // the box, which takes no input of its own here (type "/n" instead).
    const v6 = parseIpv6Input(trimSeparators(host.value));
    if (v6) {
      const prefix = v6.prefix ?? 64;
      extra.max = "128";
      extra.title = "접두사 길이 (0~128)";
      extra.disabled = true;
      extra.value = String(prefix);
      subnetShown = null;
      v6Shown = { n: v6.n, prefix };
      out.innerHTML = ipv6Table(v6.n, prefix, v6.prefix === null);
      copyBtn.hidden = false;
      keepSplit();
      return;
    }
    // Several networks ("10.0.0.0/24, 10.0.1.0/24"): summarized.
    const list = parseNetworkList(host.value);
    if (list) {
      mirrorPrefix();
      subnetShown = null;
      out.innerHTML = summaryTable(list);
      copyBtn.hidden = false;
      return;
    }
    const parsed = mirrorPrefix();
    const typed = /^\d{1,2}$/.test(extra.value.trim()) && Number(extra.value) <= 32 ? Number(extra.value) : null;
    const prefix = parsed?.prefix ?? typed;
    if (!parsed || prefix === null) {
      if (!strict) return placeholder();
      // A colon is only ever in an IPv6 address: say what that one needs.
      out.innerHTML = host.value.includes(":")
        ? `<p class="danger-text">IPv6 주소와 0~128 사이의 접두사 길이를 입력하세요 (예: 2001:db8::1/64)</p>`
        : `<p class="danger-text">IPv4 주소와 접두사 길이를 입력하세요 (예: 10.0.0.5/24, 10.0.0.5 255.255.255.0)</p>`;
      copyBtn.hidden = true;
      return;
    }
    out.innerHTML = subnetTable(parsed.ip, prefix);
    copyBtn.hidden = false;
    // The split chosen before stays while the address or prefix changes, as
    // long as it is still a longer prefix the control offers.
    subnetShown = { ip: parsed.ip, prefix };
    keepSplit();
  };
  // Declarations (hoisted): calculate, defined above, calls them.
  function keepSplit() {
    const sel = out.querySelector<HTMLSelectElement>("[data-split]");
    if (sel && splitInto !== null && splitFamily === (v6Shown ? "v6" : "v4") && [...sel.options].some((o) => o.value === String(splitInto))) {
      sel.value = String(splitInto);
      drawSplit();
    }
  }
  function drawSplit() {
    const box = out.querySelector<HTMLElement>("[data-split-out]");
    if (!box) return;
    if (v6Shown) {
      const parts = splitInto !== null ? splitIpv6(v6Shown.n, v6Shown.prefix, splitInto) : null;
      box.innerHTML = parts ? splitTable6(parts, splitInto!) : "";
      return;
    }
    const parts = subnetShown && splitInto !== null ? splitSubnet(subnetShown.ip, subnetShown.prefix, splitInto) : null;
    box.innerHTML = parts ? splitTable(parts, splitInto!) : "";
  }
  out.addEventListener("change", (e) => {
    const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-split]");
    if (!sel) return;
    splitInto = sel.value ? Number(sel.value) : null;
    splitFamily = v6Shown ? "v6" : "v4";
    drawSplit();
  });
  host.addEventListener("input", () => {
    if (tool === "subnet") calculate(false);
    else if (tool === "sweep") mirrorPrefix();
  });
  out.addEventListener("click", (e) => {
    const cell = (e.target as Element).closest<HTMLElement>("[data-copy-cell]");
    if (cell) {
      void writeClipboard(cell.innerText.trim());
      toast("복사했습니다", "success", 1200);
      return;
    }
    if ((e.target as Element).closest("[data-recent-clear]")) {
      localStorage.removeItem(RECENT_KEY);
      hostList.innerHTML = savedHostOptions();
      placeholder();
      host.focus();
      return;
    }
    const b = (e.target as Element).closest<HTMLElement>("[data-example]");
    if (!b) return;
    host.value = b.dataset.example ?? "";
    host.dispatchEvent(new Event("input"));
    host.focus();
  });
  // A column of networks pasted from a route table or a spreadsheet: the
  // one-line box would turn its line breaks into spaces, which separate only
  // entries that each carry a prefix, so they become ", " (a list) instead.
  // An address and its mask on two lines ("10.0.0.5⏎255.255.255.0") are one
  // subnet: those keep the space. Inserted as typing is, so Ctrl+Z undoes it.
  host.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (tool !== "subnet" || !/[\r\n]/.test(text)) return;
    e.preventDefault();
    const lines = text.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
    const joined = lines.length === 2 && parseSubnetInput(lines.join(" ")) ? lines.join(" ") : lines.join(", ");
    if (!document.execCommand("insertText", false, joined)) {
      host.setRangeText(joined, host.selectionStart ?? host.value.length, host.selectionEnd ?? host.value.length, "end");
      host.dispatchEvent(new Event("input"));
    }
  });
  extra.addEventListener("input", () => {
    if (tool !== "subnet" && tool !== "sweep") return;
    ownPrefix = extra.value;
    if (tool === "subnet") calculate(false);
  });

  const setTool = (t: NetTool) => {
    const was = tool;
    tool = t;
    if (was === "sweep" && t !== "sweep" && swept !== null) kept = [...out.childNodes];
    const checks = (x: NetTool) => x === "ping" || x === "trace" || x === "ports" || x === "dns";
    if (was !== t && checks(was) && shown && out.firstElementChild && !out.querySelector(":scope > [data-empty]"))
      results.set(was, { ...shown, nodes: [...out.childNodes], copy: !copyBtn.hidden });
    m.root.querySelectorAll<HTMLElement>("[data-tool]").forEach((b) => {
      b.classList.toggle("on", b.dataset.tool === t);
      b.setAttribute("aria-selected", String(b.dataset.tool === t));
    });
    extra.hidden = t === "dns";
    dnsType.hidden = t !== "dns";
    extra.disabled = false;
    contBox.hidden = t !== "ping";
    extraCap.textContent = { ping: "보낼 횟수", trace: "최대 홉 수", ports: "포트", dns: "종류", subnet: "접두사", sweep: "접두사" }[t];
    if (t !== "sweep") freeBtn.hidden = watchBtn.hidden = true;
    // One line that fits the box; the other forms are under it, as examples.
    host.placeholder = t === "subnet" ? "주소/접두사, 범위 또는 IPv6" : t === "sweep" ? "네트워크 또는 범위 (예: 192.168.0.0/24)" : t === "dns" ? "도메인 이름 또는 IP" : "호스트 또는 IP (예: 192.168.0.1)";
    const withPrefix = (x: NetTool) => x === "subnet" || x === "sweep";
    if (withPrefix(was) && !withPrefix(t)) {
      // "10.0.0.5/24" is not a host ping or the port check can take, nor is
      // a range: its first address stays.
      // Read as the calculator reads it ("10.0.0.5/24," is that network).
      const text = trimSeparators(host.value);
      const r = parseRangeInput(text);
      const list = r ? null : parseNetworkList(text);
      const v6 = r || list ? null : parseIpv6Input(text);
      const p = r || list || v6 ? null : parseSubnetInput(text);
      if (r) host.value = r.from;
      else if (list) host.value = list[0].ip;
      else if (v6) host.value = text.split("/")[0].trim();
      else if (p) host.value = p.ip;
      placeholder();
    }
    if (t === "subnet") {
      extra.type = "number";
      extra.min = "0";
      extra.max = "32";
      extra.value = ownPrefix;
      extra.title = "접두사 길이 (0~32)";
      calculate(false);
    } else if (t === "sweep") {
      extra.type = "number";
      extra.min = "22";
      extra.max = "32";
      extra.title = "접두사 길이 (22~32)";
      if (was !== "sweep" && kept && swept !== null) {
        // The address and prefix the results are for, as they were typed.
        host.value = swept.host;
        // A range carries no prefix of its own to take back.
        if (!parseRangeInput(trimSeparators(swept.host)) && parseSubnetInput(trimSeparators(swept.host))?.prefix == null) ownPrefix = swept.prefix;
        out.replaceChildren(...kept);
        copyBtn.hidden = !out.querySelector("table.nettools-table");
        freeBtn.hidden = !free.length;
        watchBtn.hidden = !answered.length;
      } else if (was !== "sweep") placeholder();
      kept = null;
      mirrorPrefix();
    } else if (t === "ping") {
      extra.type = "number";
      extra.min = "1";
      extra.max = "20";
      extra.value = "4";
      extra.title = "보낼 횟수";
      extra.disabled = cont.checked;
    } else if (t === "trace") {
      extra.type = "number";
      extra.min = "1";
      extra.max = "64";
      extra.value = "30";
      extra.title = "최대 홉 수";
    } else if (t === "ports") {
      extra.type = "text";
      extra.value = DEFAULT_PORTS;
      extra.title = "포트 또는 서비스 이름 (쉼표, 범위 8000-8010, 예: ssh, https, rdp)";
    }
    const back = was !== t && checks(t) ? results.get(t) : undefined;
    if (back && back.host === host.value.trim()) {
      out.replaceChildren(...back.nodes);
      if (t !== "dns") extra.value = back.extra;
      shown = { host: back.host, extra: back.extra };
      copyBtn.hidden = !back.copy;
    } else if (was !== t && checks(t)) placeholder();
    // The empty state is the tool's own.
    else if (!out.firstElementChild || out.querySelector(":scope > [data-empty]")) placeholder();
    host.focus();
  };
  // Not while a run is going: its result would land under the other tool.
  m.root.querySelectorAll<HTMLElement>("[data-tool]").forEach((b) => b.addEventListener("click", () => !busy && setTool(b.dataset.tool as NetTool)));
  tabArrows(m.root.querySelector<HTMLElement>(".nettools-tabs")!);

  /** Ping every host of the subnet (sweep, in the backend): those that
   * answer, and the ones that did not for "copy the free addresses". */
  const runSweep = async () => {
    // The results on screen go, and with them what they were for (a later
    // return to this tool shows what is there now, not an older sweep).
    swept = null;
    free = [];
    answered = [];
    const parsed = mirrorPrefix();
    // A range ("192.168.0.50 - 192.168.0.80"): every address in it, its ends
    // too (the backend's range_targets), 1024 at most.
    const range = parseRangeInput(trimSeparators(host.value));
    const inRange = range ? rangeAddresses(range.from, range.to) : null;
    const typed = /^\d{1,2}$/.test(extra.value.trim()) ? Number(extra.value) : NaN;
    const prefix = parsed?.prefix ?? typed;
    if (range ? !inRange : !parsed || !(prefix >= 22 && prefix <= 32)) {
      // Too many addresses for one sweep: said so, with the network's first
      // /22 to sweep instead (one click puts it in the box).
      const wide = !range && parsed && prefix >= 0 && prefix < 22 ? subnetInfo(parsed.ip, prefix) : null;
      if (wide) {
        const part = `${subnetInfo(wide.network, 22).network}/22`;
        out.innerHTML = `<p class="danger-text">/${prefix} 네트워크는 주소가 ${(2 ** (32 - prefix)).toLocaleString()}개라 한 번에 검사할 수 없습니다. /22(호스트 1022개) 단위로 나눠 검사하세요.</p>
          <p class="nettools-examples"><span class="muted small">예:</span><button type="button" class="nettools-example" data-example="${esc(part)}" title="주소 칸에 넣기"><span data-i18n-skip>${esc(part)}</span></button></p>`;
      } else if (range) {
        out.innerHTML = `<p class="danger-text">범위의 주소가 1024개보다 많아 한 번에 검사할 수 없습니다. 범위를 나눠 검사하세요.</p>`;
      } else {
        if (!host.value.trim()) flagField(host);
        out.innerHTML = `<p class="danger-text">네트워크 주소와 접두사 길이, 또는 주소 범위를 입력하세요. 한 번에 /22(호스트 1022개)나 주소 1024개까지 검사할 수 있습니다 (예: 192.168.0.0/24, 192.168.0.50-192.168.0.80)</p>`;
      }
      copyBtn.hidden = freeBtn.hidden = watchBtn.hidden = true;
      return;
    }
    const all = inRange ?? hostsOf(parsed!.ip, prefix);
    const input = { host: host.value, prefix: extra.value };
    busy = true;
    copyBtn.hidden = freeBtn.hidden = watchBtn.hidden = true;
    const label = run.innerHTML;
    run.innerHTML = `${icon("Square", 14)}중지`;
    const id = (sweepId = crypto.randomUUID());
    out.innerHTML = `<p class="muted"><span class="spinner sm"></span> <span data-sweep-progress>검사하는 중...</span></p>`;
    let unlisten = () => {};
    try {
      unlisten = await on<{ id: string; done: number; total: number }>("sweep-progress", (p) => {
        const el = p.id === id ? out.querySelector("[data-sweep-progress]") : null;
        if (el) el.textContent = tr(`검사하는 중... ${p.done} / ${p.total}`);
      });
      const hits = range ? await api.netSweep(id, range.from, 32, 1000, range.to) : await api.netSweep(id, parsed!.ip, prefix, 1000);
      // A host that answered ARP but not the ping is there all the same:
      // never among the free addresses.
      const present = new Set(hits.map((h) => h.ip));
      free = all.filter((ip) => !present.has(ip));
      answered = hits.filter((h) => h.ms != null).map((h) => h.ip);
      const pinged = hits.filter((h) => h.ms != null).length;
      swept = input;
      // Against the last sweep of this same range (a stopped one never counts).
      const key = `${all[0]}-${all[all.length - 1]}`;
      const before = lastSweeps.get(key);
      rememberSweep(key, present);
      const added = new Set(before ? hits.filter((h) => !before.ips.has(h.ip)).map((h) => h.ip) : []);
      const gone = before ? [...before.ips].filter((ip) => !present.has(ip)) : [];
      // The ones that no longer answer, written out (a few) to look into; "this
      // time" as a lost ping or a busy device can be the cause, not only removal.
      // A saved session's device among them is told by its name, and first:
      // one of the user's own devices gone quiet matters most.
      const names = savedNames();
      const goneShown = [...gone.filter((ip) => names.has(ip)), ...gone.filter((ip) => !names.has(ip))]
        .slice(0, 12)
        .map((ip) => (names.has(ip) ? `<b>${esc(names.get(ip)!)}</b> ${esc(ip)}` : esc(ip)));
      const goneList = gone.length ? `: <span class="mono" data-i18n-skip>${goneShown.join(", ")}${gone.length > 12 ? " …" : ""}</span>` : "";
      const diff = before
        ? `<p class="muted small sweep-diff"><span>지난 스캔 이후</span> <span data-i18n-skip>(${sweepTime(before.at)})</span> · ${
            added.size || gone.length
              ? `<span class="sweep-new">${esc(`새로 응답 ${added.size}개`)}</span> · <span>${esc(`이번에 응답 없음 ${gone.length}개`)}</span>${goneList}`
              : `<span>바뀐 장비 없음</span>`
          }</p>`
        : "";
      // Two phrases, each translated as its own. An address opens what to do
      // with it; its name (DNS, the hosts file) is filled in once looked up.
      // A MAC column only when some host is on this PC's own segment.
      const withMac = hits.some((h) => h.mac);
      // The addresses examined, first to last: what "/24" or a range came to.
      out.innerHTML = `<p class="muted small"><span class="mono" data-i18n-skip>${esc(all.length > 1 ? `${all[0]} ~ ${all[all.length - 1]}` : all[0])}</span> · <span>${esc(`${all.length}개 중 ${pinged}개 응답`)}</span>${
        hits.length > pinged ? ` · <span>${esc(`ping에 응답하지 않고 ARP로만 확인된 장비 ${hits.length - pinged}개`)}</span>` : ""
      } · <span>방화벽이 ping을 막는 장비는 응답 없음으로 보입니다</span></p>${diff}
        ${
          hits.length
            ? `<table class="nettools-table"><thead><tr><th>주소</th><th>이름</th>${withMac ? `<th title="이 PC의 ARP 표에서 읽습니다. 라우터 너머의 장비는 비어 있습니다">MAC</th>` : ""}<th>응답</th></tr></thead><tbody>${hits
                .map(
                  (h) => `<tr><td class="mono"><button type="button" class="sweep-link" data-ip="${esc(h.ip)}" title="Ping, 포트 확인, 새 세션 만들기"><span data-i18n-skip>${esc(h.ip)}</span></button>${openTabDot(h.ip)}${
                    added.has(h.ip) ? ` <span class="sweep-new-tag" title="지난 스캔에는 없던 장비">새로</span>` : ""
                  }</td>
                    <td class="sweep-name" data-i18n-skip>…</td>${
                      withMac
                        ? `<td class="mono">${h.mac ? `<button type="button" class="sweep-link" data-mac="${esc(h.mac)}" title="다른 표기로 복사"><span data-i18n-skip>${esc(macFormats(h.mac)[0].text)}</span></button>` : ""}</td>`
                        : ""
                    }<td class="muted">${h.ms != null ? `${h.ms} ms` : "응답 없음 (ARP로 확인)"}</td></tr>`,
                )
                .join("")}</tbody></table>`
            : ""
        }`;
      freeBtn.hidden = !free.length;
      watchBtn.hidden = !answered.length;
      if (hits.length) void showNames(hits.map((h) => h.ip), [...out.querySelectorAll<HTMLElement>(".sweep-name")]);
      const table = out.querySelector<HTMLTableElement>("table.nettools-table");
      if (table) sortableTable(table);
    } catch (err) {
      const msg = errorText(err);
      out.innerHTML = msg === "CANCELLED" ? `<p class="muted">중지했습니다.</p>` : `<p class="danger-text">${esc(msg)}</p>`;
    } finally {
      unlisten();
      busy = false;
      if (sweepId === id) sweepId = null;
      run.innerHTML = label;
      copyBtn.hidden = !out.querySelector("table.nettools-table");
    }
  };

  /** Ping with "계속 보내기": an echo every second until Stop or the dialog closes
   * (nettools.rs net_watch), to watch a device go down and come back (a
   * reload). Shows whether it answers now and since when, the counts, the
   * last two minutes as bars and each change; a change is also told with a
   * sound, and as a Windows notification when the app is not in front. Down
   * means three echoes in a row unanswered, so one lost packet is not news. */
  const runWatch = async (target: string) => {
    busy = true;
    copyBtn.hidden = true;
    const label = run.innerHTML;
    run.innerHTML = `${icon("Square", 14)}중지`;
    out.innerHTML = `<p class="muted"><span class="spinner sm"></span> 주소를 확인하는 중...</p>`;
    let unlisten = () => {};
    /** A notice held back (tell), to give when its half minute is up. */
    let later = 0;
    const id = crypto.randomUUID();
    watchId = id;
    // Its notices need the permission, asked from a user action: this one.
    ensureNotifyPermission();
    try {
      // The echo is IPv4: a name is looked up first, its first IPv4 address used.
      const ip = await ipv4Of(target);
      if (!ip) throw new Error(`${userText(target)}의 IPv4 주소를 찾을 수 없습니다`);
      // Stopped while the name was looked up: nothing was sent.
      if (watchId !== id) return void (out.innerHTML = `<p class="muted">중지했습니다.</p>`);
      const shown = ip === target ? ip : `${target} (${ip})`;
      const LOST_AFTER = 3;
      const WIDTH = 120;
      const s = { sent: 0, got: 0, min: Infinity, max: 0, sum: 0, misses: 0, firstMiss: 0, answers: 0, firstBack: 0, down: null as number | null, outages: 0, downTotal: 0, told: 0, since: Date.now(), samples: [] as (number | null)[] };
      out.innerHTML = `<div class="watch">
          <p class="watch-head"><b class="watch-state" data-w-state></b> <span class="muted" data-i18n-skip>${esc(shown)}</span></p>
          <p class="muted small" data-w-stats></p>
          <svg class="watch-chart" viewBox="0 0 ${WIDTH} 40" preserveAspectRatio="none" aria-hidden="true"></svg>
          <ul class="watch-log" data-w-log></ul>
        </div>`;
      const stateEl = out.querySelector<HTMLElement>("[data-w-state]")!;
      const statsEl = out.querySelector<HTMLElement>("[data-w-stats]")!;
      const chart = out.querySelector<SVGSVGElement>(".watch-chart")!;
      const logEl = out.querySelector<HTMLElement>("[data-w-log]")!;
      // 24-hour hh:mm:ss, the same in every language.
      const time = () => {
        const d = new Date();
        return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
      };
      const log = (text: string) => {
        const li = h("li", {}, `<time>${time()}</time> <span>${esc(text)}</span>`);
        logEl.prepend(li);
        // A long night of flapping stays a readable list.
        while (logEl.children.length > 200) logEl.lastElementChild!.remove();
      };
      // A link that flaps every few seconds tells at most every half minute
      // (the record keeps every change).
      let toldTitle = "";
      const announce = (title: string) => {
        s.told = Date.now();
        toldTitle = title;
        beep();
        requestAttention();
        if (!document.hasFocus() && canOsNotify()) osNotify(tr(title), shown);
      };
      const tell = (title: string) => {
        const wait = 30_000 - (Date.now() - s.told);
        if (wait <= 0) return announce(title);
        // Within half a minute of the last one: told once when it is up, as
        // things stand then, unless that is what was told last.
        if (!later)
          later = window.setTimeout(() => {
            later = 0;
            if (watchId !== id) return;
            const now = s.down !== null ? "응답 없음" : "응답 재개";
            if (now !== toldTitle) announce(now);
          }, wait);
      };
      const render = () => {
        const now = Date.now();
        const last = s.samples[s.samples.length - 1];
        stateEl.textContent =
          s.down !== null ? tr(`응답 없음 · ${clock(now - s.down)}`)
          : !s.samples.length ? tr("보내는 중...")
          : last === null ? tr(`응답을 기다리는 중 (${s.misses}번 놓침)`)
          : tr(`응답 중 · ${last} ms`);
        stateEl.classList.toggle("down", s.down !== null);
        const loss = s.sent ? Math.round((100 * (s.sent - s.got)) / s.sent) : 0;
        const rtt = s.got ? `${s.min}/${Math.round(s.sum / s.got)}/${s.max}` : "-";
        // How often it went down and for how long in all, the outage going
        // on now included (a reload's one, or a link flapping all night).
        const outages = s.outages ? [`끊김 ${s.outages}번`, `끊긴 시간 합계 ${clock(s.downTotal + (s.down !== null ? now - s.down : 0))}`] : [];
        statsEl.textContent = [`보냄 ${s.sent}`, `받음 ${s.got}`, `손실 ${loss}%`, `최소/평균/최대 ${rtt} ms`, ...outages, `경과 ${clock(now - s.since)}`].map((p) => tr(p)).join(" · ");
        const top = Math.max(10, ...s.samples.map((v) => v ?? 0));
        const offset = WIDTH - s.samples.length;
        chart.innerHTML = s.samples
          .map((v, i) => (v === null ? `<rect class="lost" x="${offset + i}" y="0" width="0.8" height="40"/>` : `<rect x="${offset + i}" y="${40 - Math.max(1, (36 * v) / top)}" width="0.8" height="${Math.max(1, (36 * v) / top)}"/>`))
          .join("");
      };
      log(`모니터링 시작: ${userText(shown)}`);
      render();
      unlisten = await on<{ id: string; seq: number; ms: number | null }>("watch-reply", (p) => {
        if (p.id !== id) return;
        s.sent++;
        s.samples.push(p.ms);
        if (s.samples.length > WIDTH) s.samples.shift();
        if (p.ms !== null) {
          s.got++;
          s.min = Math.min(s.min, p.ms);
          s.max = Math.max(s.max, p.ms);
          s.sum += p.ms;
          s.misses = 0;
          // Back once two answers come in a row, not on one stray reply;
          // down until the first of them came, not the second.
          if (s.down !== null && ++s.answers === 1) s.firstBack = Date.now();
          if (s.down !== null && s.answers >= 2) {
            const lasted = s.firstBack - s.down;
            log(`응답 재개 (끊긴 시간 ${clock(lasted)})`);
            tell("응답 재개");
            s.downTotal += lasted;
            s.down = null;
          }
        } else {
          s.answers = 0;
          // The first unanswered echo went out a wait (1 s) before its result came.
          if (++s.misses === 1) s.firstMiss = Date.now() - 1000;
          if (s.misses === LOST_AFTER && s.down === null) {
            s.down = s.firstMiss;
            s.outages++;
            log("응답 없음");
            tell("응답 없음");
            // Its tabs, by the name or the address it was given as.
            markDevice(target);
            if (ip !== target) markDevice(ip);
          }
        }
        render();
      });
      if (watchId !== id) return;
      watchStarted = true;
      await api.netWatch(id, ip, 1000);
      log("모니터링 중지");
    } catch (err) {
      out.innerHTML = `<p class="danger-text">${esc(errorText(err))}</p>`;
    } finally {
      unlisten();
      busy = false;
      clearTimeout(later);
      if (watchId === id) watchId = null;
      watchStarted = false;
      run.innerHTML = label;
      copyBtn.hidden = !out.querySelector(".watch");
    }
  };

  /** The route to a host (nettools.rs net_trace): each hop as it answers,
   * three round trips each ("*": none in time), its name (DNS) filled in
   * once looked up; an address opens what to do with it, as in the sweep. */
  const runTrace = async (target: string) => {
    busy = true;
    copyBtn.hidden = true;
    const label = run.innerHTML;
    run.innerHTML = `${icon("Square", 14)}중지`;
    out.innerHTML = `<p class="muted"><span class="spinner sm"></span> 주소를 확인하는 중...</p>`;
    let unlisten = () => {};
    const id = crypto.randomUUID();
    traceId = id;
    try {
      // The echoes are IPv4: a name is looked up first, its first IPv4 address used.
      const ip = await ipv4Of(target);
      if (!ip) throw new Error(`${userText(target)}의 IPv4 주소를 찾을 수 없습니다`);
      // Stopped while the name was looked up: nothing was sent.
      if (traceId !== id) return void (out.innerHTML = `<p class="muted">중지했습니다.</p>`);
      const maxHops = Math.min(64, Math.max(1, Math.trunc(Number(extra.value)) || 30));
      const shown = ip === target ? ip : `${target} (${ip})`;
      out.innerHTML = `<p class="muted small"><span data-i18n-skip>${esc(shown)}</span> · <span>${esc(`최대 ${maxHops}홉`)}</span></p>
        <table class="nettools-table"><thead><tr><th>홉</th><th>주소</th><th>이름</th><th>응답</th></tr></thead><tbody></tbody></table>
        <p class="muted small" data-trace-state><span class="spinner sm"></span> <span>추적하는 중...</span></p>`;
      const body = out.querySelector("tbody")!;
      const stateEl = out.querySelector<HTMLElement>("[data-trace-state]")!;
      const time = (v: number | null) => (v === null ? "*" : v === 0 ? "&lt;1 ms" : `${v} ms`);
      unlisten = await on<{ id: string; ttl: number; addrs: string[]; ms: (number | null)[] }>("trace-hop", (p) => {
        if (p.id !== id) return;
        const row = document.createElement("tr");
        // Several addresses at one hop: routers sharing the load.
        row.innerHTML = `<td class="mono">${p.ttl}</td><td class="mono">${
          p.addrs.length
            ? p.addrs.map((a) => `<button type="button" class="sweep-link" data-ip="${esc(a)}" title="Ping, 포트 확인, 새 세션 만들기"><span data-i18n-skip>${esc(a)}</span></button>`).join("<br>")
            : `<span class="muted">*</span>`
        }</td><td class="sweep-name" data-i18n-skip>${p.addrs.length ? "…" : ""}</td><td class="muted mono">${p.ms.map(time).join(" · ")}</td>`;
        body.appendChild(row);
        if (!p.addrs.length) return;
        const cell = row.querySelector<HTMLElement>(".sweep-name")!;
        // A hop with no DNS or hosts name: its saved session's name, set apart
        // (muted), as the sweep's names (a router on the way is often a saved device).
        const fill = (names: (string | null)[]) => {
          const saved = savedNames();
          const shown = p.addrs.map((_, i) => names[i] ?? null);
          const fromSessions = shown.every((n) => !n) && p.addrs.some((a) => saved.has(a.toLowerCase()));
          cell.textContent = fromSessions
            ? p.addrs.flatMap((a) => saved.get(a.toLowerCase()) ?? []).join(", ")
            : shown.filter((n): n is string => !!n).join(", ");
          cell.classList.toggle("muted", fromSessions);
        };
        api.netNames(p.addrs).then(fill, () => fill([]));
      });
      if (traceId !== id) return void (out.innerHTML = `<p class="muted">중지했습니다.</p>`);
      traceStarted = true;
      const end = await api.netTrace(id, ip, maxHops);
      stateEl.innerHTML = end.reached
        ? `<span>${esc(`목적지에 도달했습니다 (${end.hops}홉)`)}</span>`
        : end.unreachable !== null
          ? `<span>라우터가 목적지에 닿을 수 없다고 응답했습니다</span> · <span>${esc(UNREACHABLE[end.unreachable] ?? `IP 상태 ${end.unreachable}`)}</span>`
          : `<span>${esc(`${end.hops}홉 안에 도달하지 못했습니다`)}</span> · <span>방화벽이 응답을 막는 구간은 *로 보입니다</span>`;
    } catch (err) {
      const msg = errorText(err);
      // The hops found so far stay; the end line says what happened.
      const stateEl = out.querySelector<HTMLElement>("[data-trace-state]");
      if (stateEl) {
        stateEl.classList.toggle("danger-text", msg !== "CANCELLED");
        stateEl.innerHTML = msg === "CANCELLED" ? `<span>중지했습니다.</span>` : `<span>${esc(msg)}</span>`;
      } else out.innerHTML = msg === "CANCELLED" ? `<p class="muted">중지했습니다.</p>` : `<p class="danger-text">${esc(msg)}</p>`;
    } finally {
      unlisten();
      busy = false;
      if (traceId === id) traceId = null;
      traceStarted = false;
      run.innerHTML = label;
      copyBtn.hidden = !out.querySelector("table.nettools-table tbody tr");
    }
  };

  /** The names of a sweep's addresses into their cells (kept with the results
   * when another tool is opened meanwhile); none when the lookup fails. */
  const showNames = async (ips: string[], cells: HTMLElement[]) => {
    let names: (string | null)[] = [];
    try {
      names = await api.netNames(ips);
    } catch {
      // Shown as no name.
    }
    // No DNS or hosts name: a saved session's name for the address, set apart (muted).
    const saved = savedNames();
    cells.forEach((c, i) => {
      const session = names[i] ? undefined : saved.get(ips[i]);
      c.textContent = names[i] ?? session ?? "";
      c.classList.toggle("muted", !!session);
    });
  };
  /** Ping or check the ports of an address from the sweep's results. */
  const runOn = (t: "ping" | "trace" | "ports", ip: string) => {
    if (busy) return;
    setTool(t);
    host.value = ip;
    form.requestSubmit();
  };
  /** The TLS certificate of host:port, under the port table (one at a time). */
  let tlsAsked = 0;
  const showCertificate = async (target: string, port: number) => {
    const box = out.querySelector<HTMLElement>("[data-tls-out]");
    if (!box) return;
    const asked = ++tlsAsked;
    box.innerHTML = `<p class="muted"><span class="spinner sm"></span> ${esc(`${userText(`${target}:${port}`)} 인증서를 읽는 중...`)}</p>`;
    try {
      const t = await api.netTls(target, port);
      if (asked !== tlsAsked || !box.isConnected) return;
      box.innerHTML = certificateTable(`${target}:${port}`, t);
    } catch (err) {
      if (asked === tlsAsked && box.isConnected) box.innerHTML = `<p class="danger-text">${esc(errorText(err))}</p>`;
    }
  };
  /** The first line the service on host:port sends, under the port table (where a certificate is shown too). */
  const showBanner = async (target: string, port: number) => {
    const box = out.querySelector<HTMLElement>("[data-tls-out]");
    if (!box) return;
    const asked = ++tlsAsked;
    box.innerHTML = `<p class="muted"><span class="spinner sm"></span> ${esc(`${userText(`${target}:${port}`)} 배너를 읽는 중...`)}</p>`;
    try {
      const line = await api.netBanner(target, port);
      if (asked !== tlsAsked || !box.isConnected) return;
      // A table row, as the certificate's: "Copy result" passes a cell through
      // sheetCell, so a server's line starting with "=" stays text in a spreadsheet.
      box.innerHTML = `<p class="muted small"><span class="mono" data-i18n-skip>${esc(`${target}:${port}`)}</span></p>
        <table class="nettools-table subnet-table"><tbody><tr><th>${esc("배너")}</th><td class="mono" data-i18n-skip>${esc(line)}</td></tr></tbody></table>`;
    } catch (err) {
      if (asked === tlsAsked && box.isConnected) box.innerHTML = `<p class="danger-text">${esc(errorText(err))}</p>`;
    }
  };
  out.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>(".sweep-link");
    if (!b || busy) return;
    if (b.dataset.tlsPort) return void showCertificate(b.dataset.tlsHost ?? "", Number(b.dataset.tlsPort));
    if (b.dataset.bannerPort) return void showBanner(b.dataset.bannerHost ?? "", Number(b.dataset.bannerPort));
    if (b.dataset.webUrl) return void openExternal(b.dataset.webUrl).catch((err) => toast(errorText(err), "error"));
    // Under the address, by mouse or by keyboard (Enter on it).
    const r = b.getBoundingClientRect();
    // A MAC: copied in the notation the next tool or switch wants.
    const mac = b.dataset.mac;
    if (mac) return void contextMenu(r.left, r.bottom + 2, macFormats(mac).map((m) => ({ label: m.text, icon: "Copy", hint: m.style, action: () => void writeClipboard(m.text) })));
    const ip = b.dataset.ip;
    if (!ip) return;
    // An open port found by the port check: a connection of its kind to that
    // port, now (not saved: one click, one connection) or as a session made
    // in the editor first.
    const port = Number(b.dataset.port);
    const protocol = PORT_PROTOCOL[port];
    if (protocol)
      return void contextMenu(r.left, r.bottom + 2, [
        ...(quickConnect ? [{ label: "바로 연결 (저장하지 않음)", icon: "Zap", hint: `${PROTOCOLS[protocol].label} :${port}`, action: () => (closeAll(), quickConnect?.({ protocol, host: ip, port })) }] : []),
        { label: "이 포트로 새 세션 만들기…", icon: "Plus", hint: `${PROTOCOLS[protocol].label} :${port}`, action: () => newSession?.({ protocol, host: ip, port }, closeAll) },
        ...deviceItems(ip, closeAll),
      ]);
    contextMenu(r.left, r.bottom + 2, [
      // Each says which ping it is: the "Keep sending" box set to match.
      { label: "Ping", icon: "Activity", action: () => ((cont.checked = false), runOn("ping", ip)) },
      { label: "연속 ping으로 지켜보기", icon: "Activity", action: () => ((cont.checked = true), runOn("ping", ip)) },
      { label: "경로 추적", icon: "Waypoints", action: () => runOn("trace", ip) },
      { label: "포트 확인", icon: "Unplug", action: () => runOn("ports", ip) },
      ...deviceItems(ip, closeAll),
      ...(newSession ? [{ label: "이 주소로 새 세션 만들기…", icon: "Plus", action: () => newSession?.({ protocol: "ssh" as const, host: ip }, closeAll) }] : []),
      { label: "주소 복사", icon: "ClipboardList", action: () => void writeClipboard(ip) },
    ]);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (tool === "subnet") return calculate(true);
    if (tool === "sweep") return busy ? void stopSweep() : void runSweep();
    if (busy) return void (traceId ? stopTrace() : watchId ? stopWatch() : stopPing());
    // "root@10.0.0.1:22" or "https://server.lan/admin" pasted: the tools take a
    // host, so use the host part (as Quick connect reads it) and show it.
    const raw = host.value.trim();
    const parsed = parseTarget(raw);
    const target = parsed?.host ?? raw;
    if (target !== raw) host.value = target;
    // "10.0.0.1:2222" in the port check: that port is the one meant, unless
    // the port list was already changed from its default.
    if (tool === "ports" && parsed?.port && extra.value === DEFAULT_PORTS) extra.value = String(parsed.port);
    // Run with nothing in the box: said where, not a click that does nothing.
    if (!target) {
      flagField(host);
      return void toast("호스트를 입력하세요", "warn", 2500);
    }
    rememberHost(target);
    hostList.innerHTML = savedHostOptions();
    shown = { host: target, extra: extra.value };
    if (tool === "ping" && cont.checked) return void runWatch(target);
    if (tool === "trace") return void runTrace(target);
    busy = true;
    copyBtn.hidden = true;
    const label = run.innerHTML;
    if (tool === "ping") run.innerHTML = `${icon("Square", 14)}중지`;
    else run.disabled = true;
    out.innerHTML = `<p class="muted"><span class="spinner sm"></span> ${tool === "ping" ? "ping 보내는 중..." : "확인하는 중..."}</p>`;
    try {
      if (tool === "ping") {
        // A whole count the backend takes (1-20): "-3", "2.5" or "1e10" would be refused raw.
        const count = Math.min(20, Math.max(1, Math.trunc(Number(extra.value)) || 4));
        pingId = crypto.randomUUID();
        const text = await api.netPing(pingId, target, count);
        out.innerHTML = `<pre class="mono" data-i18n-skip>${esc(text)}</pre>`;
      } else if (tool === "ports") {
        const ports = parsePorts(extra.value);
        if (!ports) throw new Error("포트 형식: 22, 80, 8000-8010 또는 ssh, https 같은 서비스 이름 (1~65535, 한 번에 64개까지)");
        const res = await api.netPorts(target, ports);
        const openCount = res.filter((r) => r.open).length;
        // The well-known service of a port, in a column of its own (the port
        // column stays a number when the table is pasted elsewhere); last, so
        // the state stays the second column its colour is set on.
        const named = res.some((r) => WELL_KNOWN_PORTS[r.port]);
        out.innerHTML = `<p class="muted small">${esc(`${res.length}개 중 ${openCount}개 열림`)}</p><table class="nettools-table"><thead><tr><th>포트</th><th>상태</th><th>응답</th>${named ? "<th>서비스</th>" : ""}</tr></thead><tbody>${res
          .map(
            (r) => `<tr class="${r.open ? "open" : "closed"}"><td class="mono">${
              // An open port of a kind of session the app has: a new session to it.
              r.open && PORT_PROTOCOL[r.port] && newSession
                ? `<button type="button" class="sweep-link" data-ip="${esc(target)}" data-port="${r.port}" title="바로 연결하거나 세션으로 저장">${r.port}</button>`
                : r.port
            }</td>
              <td>${r.open ? icon("Check", 13) : icon("X", 13)} ${esc(r.open ? "열려 있음" : r.detail)}${
                // Its TLS certificate (expiry, names, trust), read on demand.
                r.open && !NOT_TLS.has(r.port) ? ` <button type="button" class="sweep-link tls-cert-btn" data-tls-host="${esc(target)}" data-tls-port="${r.port}" title="이 포트의 TLS 인증서 확인">인증서</button>` : ""
              }${
                // A service that greets first (SSH, FTP, SMTP, POP3, IMAP): its first line.
                r.open && SPEAKS_FIRST.has(r.port) ? ` <button type="button" class="sweep-link tls-cert-btn" data-banner-host="${esc(target)}" data-banner-port="${r.port}" title="서버가 먼저 보내는 첫 줄(종류·버전) 읽기">배너</button>` : ""
              }${
                // A web server (a device's management page): its page in the browser.
                r.open && webUrl(target, r.port) ? ` <button type="button" class="sweep-link tls-cert-btn" data-web-url="${esc(webUrl(target, r.port)!)}" title="${esc(webUrl(target, r.port)!)}">브라우저에서 열기</button>` : ""
              }${
                // A port of a kind of session the app has: said in words, not
                // only on its number (the same menu: connect now, or save).
                r.open && PORT_PROTOCOL[r.port] && newSession ? ` <button type="button" class="sweep-link tls-cert-btn" data-ip="${esc(target)}" data-port="${r.port}" title="바로 연결하거나 세션으로 저장">연결…</button>` : ""
              }</td><td class="muted">${r.ms != null ? `${r.ms} ms` : ""}</td>${
                named ? `<td class="muted mono" data-i18n-skip>${WELL_KNOWN_PORTS[r.port] ?? ""}</td>` : ""
              }</tr>`,
          )
          .join("")}</tbody></table><div data-tls-out></div>`;
        // Many ports (a range): sorted by state or round trip with a click.
        const portTable = out.querySelector<HTMLTableElement>("table.nettools-table");
        if (portTable) sortableTable(portTable);
      } else {
        // One kind of record (MX, TXT, SRV…): a table of what the name has.
        // An address has no MX or TXT of its own: whatever kind is picked, its
        // name is looked up (PTR, below), not a message to pick another kind.
        if (dnsType.value && !(isIPv4(target) || target.includes(":"))) {
          // "모두": the kinds a name usually has, asked at once, in one table
          // (SRV is under its own _service._proto names, so not among them).
          const all = dnsType.value === "ALL";
          const kinds = all ? ["A", "AAAA", "CNAME", "NS", "MX", "TXT", "SOA"] : [dnsType.value];
          const started = performance.now();
          const got = await Promise.allSettled(kinds.map((k) => api.netDnsRecords(target, k)));
          // Every kind failed (a name not in DNS says so for each): said once, as for one kind.
          const failed = got.flatMap((g, i) => (g.status === "rejected" ? [{ kind: kinds[i], why: errorText(g.reason) }] : []));
          if (failed.length === kinds.length) throw (got[0] as PromiseRejectedResult).reason;
          // A record once: an alias's CNAME comes with each kind asked of it.
          const seen = new Set<string>();
          const answered = got.flatMap((g) => (g.status === "fulfilled" ? [g.value] : []));
          const records = answered
            .flatMap((a) => a.records)
            .filter((r) => {
              const key = `${r.kind}\n${r.name.toLowerCase()}\n${r.data}`;
              return !seen.has(key) && !!seen.add(key);
            });
          // One kind: the resolver's own time. Several side by side: how long
          // all of them took (a kind that timed out, failed, counts too).
          const ms = all ? Math.round(performance.now() - started) : answered[0].ms;
          const failedHtml = failed.map((f) => `<p class="danger-text small"><span class="mono" data-i18n-skip>${f.kind}</span> ${esc(f.why)}</p>`).join("");
          out.innerHTML = records.length
            ? `<table class="nettools-table dns-table"><thead><tr><th>종류</th><th>이름</th><th>TTL</th><th>값</th></tr></thead><tbody>${records
                .map((r) => `<tr><td class="mono" data-i18n-skip>${esc(r.kind)}</td><td class="mono" data-i18n-skip>${esc(r.name)}</td><td class="mono muted" data-i18n-skip>${r.ttl}</td><td class="mono dns-data" data-i18n-skip${all && (r.kind === "A" || r.kind === "AAAA") ? ` data-ptr="${esc(r.data)}"` : ""}>${esc(r.data)}</td></tr>`)
                .join("")}</tbody></table>${failedHtml}<p class="muted small">${ms} ms</p>`
            : `<p class="muted">${esc(all ? `${userText(target)}에 레코드가 없습니다.` : `${userText(target)}에 ${dnsType.value} 레코드가 없습니다.`)}</p>${failedHtml}`;
          // "모두": each address's own name (its PTR) beside it, filled in as
          // they come: a mail server's forward and reverse names agreeing
          // (FCrDNS) is what receivers check. At most 8, side by side.
          if (all) {
            for (const cell of [...out.querySelectorAll<HTMLElement>("[data-ptr]")].slice(0, 8)) {
              void api
                .netDns(cell.dataset.ptr!)
                .then((r) => (r.reverse ? r.name : null))
                .catch(() => undefined)
                .then((name) => {
                  // Another lookup drew the box meanwhile: not this one's.
                  if (!cell.isConnected || name === undefined) return;
                  cell.insertAdjacentHTML("beforeend", ` <span class="muted dns-ptr">→ ${esc(name ?? tr("PTR 없음"))}</span>`);
                });
            }
          }
          return;
        }
        const res = await api.netDns(target);
        // Each address or name found: the next step from it (ping, its ports,
        // a session), as an address in the sweep or a trace's hop.
        const link = (a: string) => `<li class="mono"><button type="button" class="sweep-link" data-ip="${esc(a)}" title="Ping, 포트 확인, 새 세션 만들기"><span data-i18n-skip>${esc(a)}</span></button></li>`;
        // An address: what it is called (its PTR record), or that it has no name.
        if (res.reverse) {
          out.innerHTML = res.name
            ? `<p class="muted small">${esc(userText(target))}의 이름 (PTR)</p><ul class="nettools-list">${link(res.name)}</ul><p class="muted small">${res.ms} ms</p>`
            : `<p class="muted">${esc(userText(target))}에 등록된 이름(PTR)이 없습니다.</p>`;
          return;
        }
        out.innerHTML = res.addresses.length
          ? `<ul class="nettools-list">${res.addresses.map(link).join("")}</ul><p class="muted small">${res.ms} ms</p>`
          : `<p class="muted">주소가 없습니다.</p>`;
      }
    } catch (err) {
      const msg = errorText(err);
      out.innerHTML = msg === "CANCELLED" ? `<p class="muted">중지했습니다.</p>` : `<p class="danger-text">${esc(msg)}</p>`;
    } finally {
      busy = false;
      pingId = null;
      run.innerHTML = label;
      run.disabled = false;
      // Offer "copy result" only when there is an actual result, not a spinner,
      // an error or the "cancelled" note.
      copyBtn.hidden = !out.querySelector("pre, table.nettools-table, ul.nettools-list");
    }
  });
  // The prefix read next to the address in terminal output, not /24.
  if (initialPrefix !== null) ownPrefix = String(initialPrefix);
  if (continuous && initialTool === "ping") cont.checked = true;
  setTool(initialTool);
  if (startNow && initialHost.trim()) form.requestSubmit();
  // An address handed in (the tab's, one picked in output): Enter runs on it,
  // typing replaces it.
  else if (initialHost) host.select();
}

/** Several devices watched at once with a continuous ping each (the session
 * list's multi-selection): after a maintenance window, which of ten
 * switches are back. A row per device (whether it answers now and since
 * when, the loss, how often it went down), the changes in a list below; a
 * change is told with a sound and, when the app is not in front, a Windows
 * notification (at most every half minute). Down is three echoes in a row
 * unanswered, back two answers in a row, as in the single continuous ping.
 * Each ping stops when the dialog closes. */
/** The devices openMultiWatch would watch of `sessions`: each address once, in
 * the order given; a serial port has none. (Menus count by it too.) */
export function watchTargets(sessions: { name: string; host: string; protocol?: Session["protocol"] }[]): { name: string; host: string }[] {
  const seen = new Set<string>();
  const all: { name: string; host: string }[] = [];
  for (const s of sessions) {
    const host = s.host.trim();
    const key = host.toLowerCase();
    if (!host || s.protocol === "serial" || seen.has(key)) continue;
    seen.add(key);
    all.push({ name: s.name || host, host });
  }
  return all;
}

/** The devices watched last (openMultiWatch), to watch again from the tools
 * menu: a morning check of the same switches, without picking them again.
 * Kept in this PC's storage only; a damaged value is no list. */
const LAST_WATCH = "bx.lastWatch";
export function lastWatchList(): { name: string; host: string }[] {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_WATCH) ?? "[]");
    if (!Array.isArray(v)) return [];
    // Named as the sessions are now (one renamed since keeps up), else as kept.
    const names = savedNames();
    return v
      .filter((x) => x && typeof x.name === "string" && typeof x.host === "string" && x.host.trim())
      .slice(0, 32)
      .map((x: { name: string; host: string }) => ({ name: names.get(x.host.toLowerCase()) || x.name, host: x.host }));
  } catch {
    return [];
  }
}
function rememberWatch(list: { name: string; host: string }[]) {
  try {
    // All taken out: no list left to offer.
    if (list.length) localStorage.setItem(LAST_WATCH, JSON.stringify(list.map(({ name, host }) => ({ name, host }))));
    else localStorage.removeItem(LAST_WATCH);
  } catch {
    // Storage full or off: the tools menu just has no list.
  }
}

/** A device's last minute as bars, the newest on the right: an echo answered
 * is a bar as tall as it was slow (to the slowest shown, 10 ms at least, so
 * a quiet LAN of 1 ms reads flat), one unanswered a full red bar. Flapping
 * and a link growing slow show here, not in a loss percentage. */
function sparkline(history: (number | null)[]): string {
  if (!history.length) return "";
  const N = 60;
  const top = Math.max(10, ...history.map((v) => v ?? 0));
  const bars = history
    .map((v, i) => {
      const x = N - history.length + i;
      if (v === null) return `<rect class="miss" x="${x}" y="0" width="0.8" height="16"/>`;
      const h = 2 + Math.round(14 * Math.min(1, v / top));
      return `<rect x="${x}" y="${16 - h}" width="0.8" height="${h}"/>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${N} 16" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
}

/** `closeUnder`: closes the windows this one was opened from (Syslog, the
 * network tools), as going to a device's tab or connecting closes this one. */
export function openMultiWatch(sessions: { name: string; host: string; protocol?: Session["protocol"] }[], closeUnder?: () => void, remember = false) {
  const MAX = 32;
  const LOST_AFTER = 3;
  const all = watchTargets(sessions);
  if (!all.length) return void toast("지켜볼 주소가 없습니다", "info");
  // Its notices need the permission, asked from a user action: this one.
  ensureNotifyPermission();
  const targets = all.slice(0, MAX);
  type Row = {
    name: string;
    host: string;
    id: string;
    ip: string | null;
    started: boolean;
    problem: string;
    /** Its ping ended by itself (a day is its limit). */
    ended: boolean;
    sent: number;
    got: number;
    last: number | null;
    misses: number;
    firstMiss: number;
    answers: number;
    firstBack: number;
    down: number | null;
    outages: number;
    changed: number;
    /** The last minute's echoes, oldest first: the time each took, or null (none). */
    history: (number | null)[];
    el: HTMLTableRowElement;
  };
  const rows: Row[] = targets.map((t) => ({ ...t, id: crypto.randomUUID(), ip: null, started: false, problem: "", ended: false, sent: 0, got: 0, last: null, misses: 0, firstMiss: 0, answers: 0, firstBack: 0, down: null, outages: 0, changed: 0, history: [], el: document.createElement("tr") }));
  let closed = false;
  /** The replies are listened to: a row added from now on starts at once. */
  let listening = false;
  let unlisten = () => {};
  const m = modal({
    title: "여러 장비 지켜보기",
    icon: "Activity",
    width: 820,
    body: `<p class="muted small" data-mw-summary></p>
      ${all.length > MAX ? `<p class="muted small">${esc(`처음 ${MAX}개만 지켜봅니다`)}</p>` : ""}
      <div class="mw-scroll"><table class="nettools-table mw-table"><thead><tr><th>이름</th><th>주소</th><th>상태</th><th>손실</th><th title="최근 60번의 응답 시간 (막대가 높을수록 느림, 빨강은 응답 없음)">최근 1분</th><th>끊김</th><th>마지막 변화</th></tr></thead><tbody></tbody></table></div>
      <div class="mw-add"><input data-add class="list-search" spellcheck="false" autocomplete="off" placeholder="주소 추가 (예: 10.0.0.5)" list="mw-hosts"/><datalist id="mw-hosts">${savedHostOptions()}</datalist><button type="button" class="btn btn-sm" data-add-go>${icon("Plus", 13)}추가</button></div>
      <ul class="watch-log" data-mw-log></ul>`,
    footer: `<button class="btn" data-copy-log>${icon("ClipboardList", 14)}변화 기록 복사</button><button class="btn" data-copy>${icon("Copy", 14)}결과 복사</button><button class="btn btn-primary" data-close>닫기</button>`,
    onClose: () => {
      closed = true;
      clearTimeout(later);
      unlisten();
      for (const r of rows) if (r.started) void api.netWatchStop(r.id).catch(() => {});
    },
  });
  const body = m.root.querySelector("tbody")!;
  const summary = m.root.querySelector<HTMLElement>("[data-mw-summary]")!;
  const logEl = m.root.querySelector<HTMLElement>("[data-mw-log]")!;
  const time = (ms = Date.now()) => {
    const d = new Date(ms);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  };
  const log = (text: string) => {
    const at = Date.now();
    logEl.prepend(h("li", { "data-at": String(at) }, `<time>${time(at)}</time> <span>${esc(text)}</span>`));
    while (logEl.children.length > 300) logEl.lastElementChild!.remove();
  };
  // The changes for an outage report: oldest first, each with its date and
  // second, the words as shown (the screen language), cells kept as text in a
  // spreadsheet; the marks that keep a device name apart in the text go.
  m.root.querySelector("[data-copy-log]")!.addEventListener("click", () => {
    const items = [...logEl.querySelectorAll<HTMLElement>("li[data-at]")].reverse();
    if (!items.length) return void toast("복사할 기록이 없습니다", "info");
    const day = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const lines = items.map((li) => {
      const at = Number(li.dataset.at);
      const text = (li.querySelector("span")?.textContent ?? "").replace(/[⁦-⁩]/g, "").replace(/[\t\r\n]+/g, " ").trim();
      return `${sheetCell(`${day(at)} ${time(at)}`)}\t${sheetCell(text)}`;
    });
    void writeClipboard(lines.join("\n"));
    toast(`변화 기록 ${lines.length}줄을 복사했습니다`, "success", 2000);
  });
  // Told at most every half minute (a rack coming back is one notice, not ten).
  // A change within the half minute is not dropped: told once it is up, as
  // things stand then (which devices are down), unless that was told last.
  let toldAt = 0;
  let toldKey = "";
  let later = 0;
  const standing = () => {
    const down = rows.filter((r) => r.down !== null && !r.ended);
    return down.length
      ? { title: "응답 없음", who: down.map((r) => r.name).join(", ") }
      : // Every one not down counts as answering: a single echo missed is
        // not news (down takes three in a row).
        { title: "응답 재개", who: tr(`응답 ${rows.filter((r) => r.sent > 0 && !r.problem && !r.ended).length}대`) };
  };
  const announce = (title: string, who: string) => {
    toldAt = Date.now();
    toldKey = `${title}\u0000${who}`;
    beep();
    requestAttention();
    if (!document.hasFocus() && canOsNotify()) osNotify(tr(title), who);
  };
  const tell = (title: string, who: string) => {
    const wait = 30_000 - (Date.now() - toldAt);
    if (wait <= 0) return announce(title, who);
    if (!later)
      later = window.setTimeout(() => {
        later = 0;
        if (closed) return;
        const now = standing();
        if (`${now.title}\u0000${now.who}` !== toldKey) announce(now.title, now.who);
      }, wait);
  };
  const draw = (r: Row) => {
    const now = Date.now();
    const status = r.problem
      ? `<span class="danger-text">${esc(r.problem)}</span>`
      : r.ended
        ? `<span class="muted">${esc(tr("모니터링 중지"))}</span>`
      : r.down !== null
        ? `<span class="danger-text">${esc(tr(`응답 없음 · ${clock(now - r.down)}`))}</span>`
        : !r.sent
          ? `<span class="muted">${esc(tr("보내는 중..."))}</span>`
          : r.last === null
            ? `<span class="muted">${esc(tr(`응답을 기다리는 중 (${r.misses}번 놓침)`))}</span>`
            : `<span class="ok-text">${esc(tr(`응답 중 · ${r.last} ms`))}</span>`;
    const loss = r.sent ? `${Math.round((100 * (r.sent - r.got)) / r.sent)}%` : "-";
    r.el.classList.toggle("down", (r.down !== null && !r.ended) || !!r.problem);
    // The cells are made once and only their contents change: a row
    // rebuilt every second would lose a click whose press and release
    // fell on either side of the redraw.
    if (!r.el.cells.length)
      r.el.innerHTML = `<td><button type="button" class="sweep-link" data-row="${r.id}" title="이 장비의 탭으로 이동, 연결, 주소 복사"><span data-i18n-skip>${esc(r.name)}</span></button><span data-dot></span></td><td data-i18n-skip></td><td></td><td></td><td class="mw-spark"></td><td></td><td></td>`;
    const [, addr, st, lossCell, spark, downs, changed] = r.el.cells;
    const set = (el: HTMLElement, html: string) => {
      if (el.innerHTML !== html) el.innerHTML = html;
    };
    set(r.el.querySelector<HTMLElement>("[data-dot]")!, openTabDot(r.host));
    set(addr, esc(r.ip && r.ip !== r.host ? `${r.host} (${r.ip})` : r.host));
    set(st, status);
    set(lossCell, loss);
    // Redrawn when the minute changed (the browser writes the bars back in
    // another form, so their markup cannot be compared).
    const sparkKey = r.history.join(",");
    if (spark.dataset.key !== sparkKey) {
      spark.dataset.key = sparkKey;
      spark.innerHTML = sparkline(r.history);
    }
    // The bars' numbers, on hover: that minute's times and loss.
    const times = r.history.filter((v): v is number => v !== null);
    const minute = r.history.length
      ? [
          tr("최근 1분"),
          ...(times.length ? [tr(`최소/평균/최대 ${Math.min(...times)}/${Math.round(times.reduce((a, b) => a + b, 0) / times.length)}/${Math.max(...times)} ms`)] : []),
          tr(`손실 ${Math.round((100 * (r.history.length - times.length)) / r.history.length)}%`),
        ].join(" · ")
      : "";
    if (spark.title !== minute) spark.title = minute;
    // Copied as its numbers ("최소/평균/최대 1/3/5 ms · 손실 2%"), not "58/60",
    // which a spreadsheet reads as a date.
    spark.dataset.copy = minute ? minute.split(" · ").slice(1).join(" · ") : "-";
    set(downs, String(r.outages || "-"));
    set(changed, r.changed ? time(r.changed) : "-");
  };
  const drawSummary = () => {
    // A row whose ping ended counts as neither.
    const down = rows.filter((r) => r.down !== null && !r.ended).length;
    const up = rows.filter((r) => r.down === null && r.last !== null && !r.problem && !r.ended).length;
    const failed = rows.filter((r) => !!r.problem).length;
    summary.innerHTML = [`<span>${esc(`응답 ${up}대`)}</span>`, `<span>${esc(`응답 없음 ${down}대`)}</span>`, ...(failed ? [`<span>${esc(`시작 못 함 ${failed}대`)}</span>`] : [])].join(" · ");
    reorder();
  };
  // The ones not answering on top (then those that could not start), each
  // group in the order given: of 32, the few down are seen without scrolling.
  // Rows move only when the order changes (a state change), not each second.
  let drawnOrder = "";
  const reorder = () => {
    const rank = (r: Row) => (r.down !== null && !r.ended ? 0 : r.problem ? 1 : 2);
    const order = rows.map((r, i) => [r, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]);
    const key = order.map(([, i]) => i).join(",");
    if (key === drawnOrder) return;
    drawnOrder = key;
    // A row moved out and back loses the keyboard focus inside it: given back.
    const focused = document.activeElement as HTMLElement | null;
    for (const [r] of order) body.appendChild(r.el);
    if (focused && focused !== document.activeElement && body.contains(focused)) focused.focus();
  };
  for (const r of rows) {
    body.appendChild(r.el);
    draw(r);
  }
  drawSummary();
  // Only a list the user put together (sessions, a folder, the last list
  // again) is offered again: a one-off watch of a scan's or Syslog's
  // devices does not replace the daily one.
  const keep = () => remember && rememberWatch(rows);
  keep();
  // The "응답 없음 · 1:23" clocks move on between replies too.
  const tick = window.setInterval(() => {
    if (closed) return clearInterval(tick);
    for (const r of rows) if (r.down !== null && !r.ended) draw(r);
  }, 1000);
  // A device back: its tab to go to, or its saved session to connect (one
  // click, one connection; this window closes first, so the tab is not
  // left behind it), or its address.
  body.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-row]");
    // By its id, not its place: rows come and go (added, taken out).
    const r = b && rows.find((x) => x.id === b.dataset.row);
    if (!b || !r) return;
    const trace = r.ip ?? (isIPv4(r.host) ? r.host : null);
    const at = b.getBoundingClientRect();
    contextMenu(at.left, at.bottom + 2, [
      ...deviceItems(r.host, () => (m.close(), closeUnder?.())),
      { label: "주소 복사", icon: "ClipboardList", hint: r.host, userHint: true, action: () => void writeClipboard(r.host) },
      // Not answering: where on the way it stops (this window keeps watching
      // under the tools). The address its pings go to; IPv4 only, as the trace.
      ...(trace ? [{ label: "경로 추적", icon: "Waypoints", hint: trace, userHint: true, action: () => openNetworkTools(trace, "trace", null, true) }] : []),
      "-",
      // No longer of interest (back and fine, or added by mistake): its pings stop, its row goes.
      { label: "지켜보기에서 빼기", icon: "X", action: () => remove(r) },
    ]);
  });
  const remove = (r: Row) => {
    const i = rows.indexOf(r);
    if (i < 0) return;
    rows.splice(i, 1);
    if (r.started) void api.netWatchStop(r.id).catch(() => {});
    r.el.remove();
    log(`${userText(r.name)}: 지켜보기에서 뺌`);
    keep();
    drawSummary();
  };
  m.root.querySelector("[data-copy]")!.addEventListener("click", () => {
    // As shown: in the table's order (those not answering on top), the cells
    // in the screen language, a name starting with "=" kept as text.
    const cell = (s: string) => sheetCell(s.replace(/[\t\r\n]+/g, " ").trim());
    const head = ["이름", "주소", "상태", "손실", "최근 1분", "끊김", "마지막 변화"].map((t) => cell(tr(t))).join("\t");
    // The last minute as its answered count ("58/60"), not its bars.
    const lines = [...body.rows].map((row) => [...row.cells].map((td) => cell(td.dataset.copy ?? td.textContent ?? "")).join("\t"));
    void writeClipboard([head, ...lines].join("\n"));
    toast("결과를 복사했습니다", "success", 1500);
  });
  void (async () => {
    unlisten = await on<{ id: string; seq: number; ms: number | null }>("watch-reply", (p) => {
      const r = rows.find((x) => x.id === p.id);
      if (!r || closed) return;
      r.sent++;
      r.last = p.ms;
      r.history.push(p.ms);
      if (r.history.length > 60) r.history.shift();
      if (p.ms !== null) {
        r.got++;
        r.misses = 0;
        if (r.down !== null && ++r.answers === 1) r.firstBack = Date.now();
        if (r.down !== null && r.answers >= 2) {
          log(`${userText(r.name)}: 응답 재개 (끊긴 시간 ${clock(r.firstBack - r.down)})`);
          r.down = null;
          r.changed = Date.now();
          tell("응답 재개", r.name);
        }
      } else {
        r.answers = 0;
        if (++r.misses === 1) r.firstMiss = Date.now() - 1000;
        if (r.misses === LOST_AFTER && r.down === null) {
          r.down = r.firstMiss;
          r.outages++;
          r.changed = Date.now();
          log(`${userText(r.name)}: 응답 없음`);
          tell("응답 없음", r.name);
          markDevice(r.host);
          if (r.ip && r.ip !== r.host) markDevice(r.ip);
        }
      }
      draw(r);
      drawSummary();
    });
    if (closed) return unlisten();
    log(`모니터링 시작: ${rows.length}대`);
    listening = true;
    for (const r of rows) start(r);
  })();
  /** One device: its address (a name looked up, its first IPv4 address), then its pings. */
  function start(r: Row) {
      void (async () => {
        try {
          const ip = await ipv4Of(r.host);
          if (!ip) throw new Error(`${userText(r.host)}의 IPv4 주소를 찾을 수 없습니다`);
          // Closed, or taken out while its name was looked up: nothing started.
          if (closed || !rows.includes(r)) return;
          r.ip = ip;
          r.started = true;
          draw(r);
          await api.netWatch(r.id, ip, 1000);
          // Ended by itself (its day is up, or the echoes could not go on):
          // said so, not left looking alive. (Taken out: stopped on purpose.)
          if (closed || !rows.includes(r)) return;
          r.ended = true;
          log(`${userText(r.name)}: 모니터링 중지`);
          draw(r);
          drawSummary();
        } catch (err) {
          if (closed) return;
          r.problem = errorText(err);
          draw(r);
          drawSummary();
        } finally {
          // Nothing left running to stop when the window closes (a stop
          // for an ended ping would leave its flag behind in the backend).
          r.started = false;
        }
      })();
  }
  // An address added while it runs (a device the selection left out): a
  // row of its own, its pings started, up to MAX in all, each address once.
  const addIn = m.root.querySelector<HTMLInputElement>("[data-add]")!;
  const add = () => {
    const host = addIn.value.trim();
    if (!host) return flagField(addIn);
    if (rows.some((r) => r.host.toLowerCase() === host.toLowerCase())) return void toast("이미 지켜보는 주소입니다", "info");
    if (rows.length >= MAX) return void toast(`처음 ${MAX}개만 지켜봅니다`, "info");
    const names = savedNames();
    const r: Row = { name: names.get(host.toLowerCase()) || host, host, id: crypto.randomUUID(), ip: null, started: false, problem: "", ended: false, sent: 0, got: 0, last: null, misses: 0, firstMiss: 0, answers: 0, firstBack: 0, down: null, outages: 0, changed: 0, history: [], el: document.createElement("tr") };
    rows.push(r);
    body.appendChild(r.el);
    draw(r);
    drawSummary();
    addIn.value = "";
    log(`${userText(r.name)}: 지켜보기에 추가`);
    keep();
    if (listening) start(r);
  };
  addIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      add();
    }
  });
  m.root.querySelector("[data-add-go]")!.addEventListener("click", add);
}
