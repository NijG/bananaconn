// SSH tunnels: the "SSH gateway" option of RDP/VNC/Telnet sessions and the
// tunnel manager (saved local port forwards started on demand). The backend
// (tunnel.rs) does the forwarding in-process; this module handles the login
// dialogs (host key, password) and the saved tunnel list.

import { api, on, openExternal, type ProxyLogEvent, type TunnelInfo } from "./api";
import { proxyOf } from "./proxy";
import { icon } from "./icons";
import { endpoint, parseTarget, unusableHost, type Session } from "./model";
import { saveLocal, state } from "./store";
import { confirmDialog, confirmDiscard, errorText, esc, flagField, formValues, modal, promptDialog, toast } from "./ui";
import { userText } from "./i18n";
import { forgetHostKey } from "./hostKeys";
import { writeClipboard } from "./clipboard";
import { WEB_PORTS } from "./wellKnownPorts";

// ---- connecting through a gateway -----------------------------------------------------

/** The saved SSH session a session tunnels through, or null if it has none. */
export function gatewayOf(s: Session): Session | null {
  const id = s.options.gateway;
  if (!id) return null;
  const gw = state.sessions.find((x) => x.id === id && x.protocol === "ssh");
  if (!gw) throw new Error("이 세션의 SSH 게이트웨이 세션이 삭제되었습니다. 세션 편집에서 다시 고르세요.");
  return gw;
}

/** Protocols that can reach their server through an SSH gateway session (SSH
 * itself uses a jump host instead). */
export const GATEWAY_PROTOCOLS: ReadonlySet<string> = new Set(["telnet", "rdp", "vnc"]);

/** Whether a tunnel can log in to this session as a gateway: an SSH session
 * that itself goes through no jump host or gateway (openSshTunnel's rule). */
export const canBeGateway = (s: Session) => s.protocol === "ssh" && !String(s.options.jumpHost ?? "").trim() && !s.options.gateway;

/** The user name a gateway logs in with, as tunnel.rs picks it: its own,
 * else its credential's; shown in its prompts (kept as written), "사용자"
 * (app text) when neither has one. */
function gatewayUserText(gw: Session): string {
  const user = gw.username || state.credentials.find((c) => c.id === gw.credentialId)?.username || "";
  return user ? userText(user) : "사용자";
}

/** Saved SSH sessions that can be a gateway, by name; `current` stays listed. */
export function gatewayChoices(current?: unknown): Session[] {
  return state.sessions
    .filter((s) => canBeGateway(s) || (s.protocol === "ssh" && s.id === current))
    .sort((a, b) => a.name.localeCompare(b.name, "ko"));
}

/** Sessions that reach their server through `id` as their SSH gateway, in
 * `sessions` (the saved list, or the list as an edit will leave it). */
export function gatewayUsers(id: string, sessions: Session[] = state.sessions): Session[] {
  return sessions.filter((s) => s.id !== id && s.options.gateway === id && GATEWAY_PROTOCOLS.has(s.protocol));
}

/** A few of `users` by name, then how many more. */
export function gatewayUserList(users: Session[]): string {
  const names = users.slice(0, 6).map((u) => `<li><span data-i18n-skip>${esc(u.name || u.host)}</span></li>`);
  return `<ul class="clash-list">${names.join("")}${users.length > 6 ? `<li>외 ${users.length - 6}개</li>` : ""}</ul>`;
}

/** Ask before saving a gateway session in a form no tunnel can use (with a
 * jump host, or no longer SSH: openSshTunnel refuses it), which leaves
 * `users` unable to connect. */
export function confirmGatewayBreak(users: Session[]): Promise<boolean> {
  return confirmDialog({
    title: "게이트웨이로 쓰이는 세션",
    message: `다른 세션 ${users.length}개가 지금 바꾸는 세션을 SSH 게이트웨이로 씁니다. 점프 호스트를 거치거나 SSH가 아닌 세션은 게이트웨이가 될 수 없어서, 이대로 저장하면 그 세션들은 연결할 수 없습니다.${gatewayUserList(users)}`,
    confirm: "그래도 저장",
    danger: true,
    focusCancel: true,
  });
}

/** Select field listing saved SSH sessions, for the session editor. */
export function gatewayField(current: unknown): string {
  const ssh = gatewayChoices(current);
  return `<label class="field"><span>SSH 게이트웨이 (선택)</span><select name="opt.gateway">
      <option value="">사용 안 함 (직접 연결)</option>
      ${ssh.map((s) => `<option value="${esc(s.id)}" data-i18n-skip ${s.id === current ? "selected" : ""}>${esc(s.name)} · ${esc(endpoint(s))}</option>`).join("")}
    </select></label>
    <p class="muted small">고르면 그 SSH 서버에 먼저 로그인한 다음, 그 서버를 거쳐 대상에 연결합니다(방화벽 뒤의 장비).</p>`;
}

/**
 * Open a tunnel to `targetHost:targetPort` through `gw`, asking for host-key
 * approval and a password when needed. Resolves with the tunnel, or null if
 * the user cancelled.
 */
export async function openSshTunnel(
  gw: Session,
  targetHost: string,
  targetPort: number,
  id: string,
  localPort = 0,
): Promise<TunnelInfo | null> {
  // The tunnel logs in to the gateway itself and cannot go through that
  // session's own jump host or gateway: say so instead of a connect failure.
  if (!canBeGateway(gw))
    throw new Error(`게이트웨이로 고른 세션 "${gw.name || gw.host}"은(는) 점프 호스트나 다른 게이트웨이를 거쳐 접속합니다. 게이트웨이에는 직접 접속할 수 있는 SSH 세션을 고르세요.`);
  const extra: { password?: string; trustedFingerprint?: string } = {};
  let forgot = false;
  for (;;) {
    try {
      return await api.tunnelOpen({
        id,
        gatewayHost: gw.host,
        gatewayPort: gw.port,
        gatewayUsername: gw.username,
        gatewayCredentialId: gw.credentialId,
        targetHost,
        targetPort,
        localPort,
        gatewayProxy: proxyOf(gw),
        ...extra,
      });
    } catch (err) {
      const msg = errorText(err);
      if (msg.startsWith("HOSTKEY_UNKNOWN::")) {
        const fp = msg.slice("HOSTKEY_UNKNOWN::".length);
        const ok = await confirmDialog({
          title: "처음 접속하는 게이트웨이",
          icon: "ShieldCheck",
          message: `게이트웨이 <b data-i18n-skip>${esc(gw.host)}</b>의 호스트 키를 아직 신뢰한 적이 없습니다.<br><br>
            지문: <code class="fp">${esc(fp)}</code><br><br>서버 관리자가 알려 준 지문과 같은지 확인한 다음 신뢰하세요.<br><br><span class="first-hint">이 서버에 처음 연결한다면 이 창이 뜨는 것이 정상입니다. 전에 연결하던 서버인데 이 창이 뜨면 연결하지 말고 관리자에게 확인하세요.</span>`,
          confirm: "신뢰하고 연결",
        });
        if (!ok) return null;
        extra.trustedFingerprint = fp;
        continue;
      }
      if (msg.startsWith("HOSTKEY_MISMATCH::")) {
        const blocked = new Error(`게이트웨이 ${gw.host}의 호스트 키가 바뀌어 연결을 차단했습니다(중간자 공격일 수 있음). ~/.ssh/known_hosts를 확인하세요.`);
        // A reinstalled gateway: forget its old key once; the next attempt then
        // asks to trust the new one (above). Still mismatched after that (a key
        // kept under another name): stop instead of asking again.
        if (forgot) throw blocked;
        const fp = msg.slice("HOSTKEY_MISMATCH::".length);
        const wants = await confirmDialog({
          title: "호스트 키가 바뀌었습니다",
          icon: "ShieldAlert",
          message: `게이트웨이 <b data-i18n-skip>${esc(gw.host)}</b>가 이전과 다른 호스트 키를 보냈습니다. 중간자 공격일 수 있으므로 연결을 차단했습니다.<br><br>
            새 지문: <code class="fp">${esc(fp)}</code>`,
          confirm: "저장된 키 지우기",
          cancel: "닫기",
          focusCancel: true,
        });
        if (!wants || !(await forgetHostKey(gw.host, gw.port || 22, gw.username))) throw blocked;
        forgot = true;
        continue;
      }
      // An encrypted key without its passphrase (checked on this PC, nothing sent).
      if (msg === "NEED_PASSPHRASE" || msg === "BAD_PASSPHRASE") {
        const res = await promptDialog({
          title: msg === "BAD_PASSPHRASE" ? "키 암호가 맞지 않습니다" : "게이트웨이 키 암호",
          label: `${gatewayUserText(gw)}@${userText(gw.host)} 의 개인 키 암호`,
          type: "password",
          icon: "KeyRound",
          confirm: "연결",
        });
        if (!res) return null;
        extra.password = res.value;
        continue;
      }
      if (msg === "NEED_PASSWORD" || /인증에 실패/.test(msg)) {
        const res = await promptDialog({
          title: msg === "NEED_PASSWORD" ? "게이트웨이 비밀번호" : "게이트웨이 비밀번호가 올바르지 않습니다",
          label: `${gatewayUserText(gw)}@${userText(gw.host)} 의 비밀번호`,
          type: "password",
          icon: "KeyRound",
          confirm: "연결",
        });
        if (!res) return null;
        extra.password = res.value;
        continue;
      }
      throw new Error(`SSH 게이트웨이(${gw.host}): ${msg}`);
    }
  }
}

// ---- tunnel manager ------------------------------------------------------------------------

export interface SavedTunnel {
  id: string;
  name: string;
  gatewayId: string;
  localPort: number;
  targetHost: string;
  targetPort: number;
}

const KEY = "bx.tunnels";

/** A saved tunnel as stored or restored from a backup, or null when any
 * field is not what it must be (ports are whole numbers 1-65535). */
export function parseTunnel(raw: unknown): SavedTunnel | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const port = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535 ? (v as number) : null);
  const localPort = port(t.localPort);
  const targetPort = port(t.targetPort);
  if (typeof t.id !== "string" || typeof t.gatewayId !== "string" || typeof t.targetHost !== "string" || !localPort || !targetPort) return null;
  return { id: t.id, name: typeof t.name === "string" ? t.name : "", gatewayId: t.gatewayId, localPort, targetHost: t.targetHost, targetPort };
}

function loadSaved(): SavedTunnel[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(raw) ? raw.flatMap((t) => parseTunnel(t) ?? []) : [];
  } catch {
    return [];
  }
}

/** False when storage is full: the tunnels are read back from storage each
 * time, so a list not saved is not there at all. */
function storeSaved(list: SavedTunnel[]): boolean {
  return saveLocal(KEY, JSON.stringify(list), false);
}

/** Saved tunnels, for the session backup. */
export function savedTunnels(): SavedTunnel[] {
  return loadSaved();
}

/** Add tunnels from a backup that are not here yet (by id): how many were
 * added (0 when they could not be saved). */
export function addSavedTunnels(list: SavedTunnel[]): number {
  const have = loadSaved();
  const ids = new Set(have.map((t) => t.id));
  const added = list.filter((t) => !ids.has(t.id));
  return storeSaved([...have, ...added]) ? added.length : 0;
}

let eventsWired = false;
function wireEvents() {
  if (eventsWired) return;
  eventsWired = true;
  on<{ id: string; kind: string; detail: string }>("tunnel-event", (e) => {
    const name = loadSaved().find((t) => t.id === e.id)?.name;
    toast(`${name ? `터널 ${userText(name)}: ` : "SSH 게이트웨이: "}${e.detail}`, e.kind === "error" ? "error" : "warn", 6000);
  });
}
wireEvents();

const validPort = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;

/** Services a tunnel is often made for: name, the port it listens on, and a
 * local port to suggest (10000 above it, or above 8000 for web ports). */
const TUNNEL_PRESETS: [name: string, port: number, local: number][] = [
  ["PostgreSQL", 5432, 15432],
  ["MySQL", 3306, 13306],
  ["SQL Server", 1433, 11433],
  ["Oracle", 1521, 11521],
  ["Redis", 6379, 16379],
  ["RDP", 3389, 13389],
  ["HTTP", 80, 18080],
  ["HTTPS", 443, 18443],
];

/** `newSsh`: the session editor for a new SSH session (the app's own: one
 * saved to connect also opens), resolving with the saved one; offered when
 * there is no SSH session for a tunnel to go through. */
/** The saved tunnels open now: a port forward left open once the manager is
 * closed stays in sight (the status bar counts it, one click from the
 * manager). Gateway and proxy forwards a tab keeps for itself are not counted. */
let openSaved: string[] = [];
let openSavedTimer = 0;
const openSavedListeners = new Set<() => void>();
export function onOpenTunnels(fn: () => void): void {
  openSavedListeners.add(fn);
  // Once, for tunnels open before this window was loaded (a reload).
  if (openSavedListeners.size === 1) void api.tunnelList().then(noteOpenTunnels, () => {});
}
export function openTunnelCount(): number {
  return openSaved.length;
}
/** Read from the open tunnels: the manager's own look every 2 s, and while
 * any is open a slower one, so a tunnel whose gateway dropped is not counted
 * for long with the manager closed. */
function noteOpenTunnels(running: TunnelInfo[]) {
  const saved = new Set(savedTunnels().map((t) => t.id));
  const next = running.filter((r) => saved.has(r.id)).map((r) => r.id).sort();
  if (next.join() !== openSaved.join()) {
    openSaved = next;
    openSavedListeners.forEach((fn) => fn());
  }
  if (openSaved.length && !openSavedTimer) openSavedTimer = window.setInterval(() => void api.tunnelList().then(noteOpenTunnels, () => {}), 30_000);
  else if (!openSaved.length && openSavedTimer) {
    clearInterval(openSavedTimer);
    openSavedTimer = 0;
  }
}

export function openTunnelManager(newSsh?: () => Promise<Session | null>) {
  let list = loadSaved();
  let running: TunnelInfo[] = [];
  const busy = new Set<string>();
  let timer = 0;

  const m = modal({
    title: "SSH 터널",
    icon: "Waypoints",
    width: 760,
    body: `<div class="tunnels">
        <p class="muted small">내 PC의 포트로 들어온 연결을 SSH 서버를 거쳐 다른 주소로 보냅니다(ssh -L). 터널을 시작한 뒤 다른 프로그램(DB 도구, 브라우저 등)에서 127.0.0.1:내 PC 포트로 접속하세요.</p>
        <div class="tunnel-list"></div>
        <form class="form tunnel-new" autocomplete="off">
          <h4 data-form-title>새 터널</h4>
          <p class="tunnel-no-ssh muted small" data-no-ssh hidden>터널은 저장한 SSH 세션의 서버를 거쳐 갑니다. 아직 SSH 세션이 없습니다.
            <button type="button" class="btn btn-sm" data-new-ssh>${icon("Plus", 13)}새 SSH 세션 만들기…</button></p>
          <div class="tunnel-presets" data-presets><span class="muted small">자주 쓰는 대상:</span>${TUNNEL_PRESETS.map(([name, port, local], i) => `<button type="button" class="btn btn-sm" data-preset="${i}" title="대상 포트 ${port}, 내 PC 포트 ${local}부터">${esc(name)}</button>`).join("")}</div>
          <div class="tunnel-grid">
            <label class="field"><span>이름</span><input name="name" placeholder="사내 DB" spellcheck="false"/></label>
            <label class="field"><span>SSH 서버</span><select name="gateway"></select></label>
            <label class="field"><span>내 PC 포트</span><input name="localPort" type="number" min="1" max="65535" placeholder="15432"/></label>
            <label class="field"><span>대상 호스트 (SSH 서버에서 본 주소)</span><input name="targetHost" placeholder="db.internal" spellcheck="false"/></label>
            <label class="field"><span>대상 포트</span><input name="targetPort" type="number" min="1" max="65535" placeholder="5432"/></label>
          </div>
          <div class="tunnel-route" data-route aria-live="polite"></div>
          <div class="row"><button type="button" class="btn" data-cancel-edit hidden>취소</button><button type="submit" class="btn btn-primary" data-submit>${icon("Plus", 14)}추가</button></div>
        </form>
      </div>`,
    footer: `<button class="btn" data-close>닫기</button>`,
    onClose: () => clearInterval(timer),
    // A new tunnel typed in but not added yet, or a change to one not saved.
    beforeDismiss: () => untouched() || confirmDiscard(),
  });
  const listEl = m.root.querySelector<HTMLElement>(".tunnel-list")!;
  const form = m.root.querySelector<HTMLFormElement>(".tunnel-new")!;
  // Only sessions a tunnel can log in to directly: one through a jump host or
  // another gateway was offered too, and then failed at every start.
  const sshSessions = () => state.sessions.filter(canBeGateway);
  const noSsh = form.querySelector<HTMLElement>("[data-no-ssh]")!;
  /** The SSH server choices; `pick`: one to choose (just saved). */
  const fillGateways = (pick?: string) => {
    const list = sshSessions();
    const select = form.querySelector<HTMLSelectElement>("[name=gateway]")!;
    select.innerHTML = list.length
      ? list.map((s) => `<option value="${esc(s.id)}" data-i18n-skip>${esc(s.name)} · ${esc(endpoint(s))}</option>`).join("")
      : `<option value="">저장된 SSH 세션이 없습니다</option>`;
    if (pick && list.some((s) => s.id === pick)) select.value = pick;
    noSsh.hidden = list.length > 0 || !newSsh;
  };
  fillGateways();
  /** The new-tunnel form as it starts (and as "추가" leaves it). */
  let formEmpty = formValues(form);
  /** The saved tunnel the form is changing (its id kept, so a running one is
   * still known by it), and the form as it was filled: closing asks only
   * when something was changed. Null: the form adds a new one. */
  let editing: { id: string; base: string } | null = null;
  /** The form as a clone filled it: nothing typed yet, so nothing to lose. */
  let cloned: string | null = null;
  /** Nothing typed since the form was emptied, filled for a change or cloned. */
  const untouched = () => formValues(form) === (editing?.base ?? cloned ?? formEmpty);
  const formTitle = form.querySelector<HTMLElement>("[data-form-title]")!;
  const submitBtn = form.querySelector<HTMLButtonElement>("[data-submit]")!;
  const cancelBtn = form.querySelector<HTMLButtonElement>("[data-cancel-edit]")!;
  const field = (n: string) => form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name=${n}]`)!;
  const routeEl = form.querySelector<HTMLElement>("[data-route]")!;
  /** The form read as the way a connection goes, as it is typed: the address
   * another program connects to, the SSH server, the address it reaches.
   * What is not typed yet shows the field's example, dimmed. */
  const drawRoute = () => {
    const part = (v: string, example: string) => `<span class="${v ? "" : "ph"}" data-i18n-skip>${esc(v || example)}</span>`;
    const gw = state.sessions.find((s) => s.id === field("gateway").value);
    const arrow = `<span class="tunnel-arrow" aria-hidden="true">→</span>`;
    routeEl.innerHTML = `<span class="muted small">연결 경로</span>
      <code title="다른 프로그램에서 접속할 주소"><span data-i18n-skip>127.0.0.1:</span>${part(field("localPort").value.trim(), "15432")}</code>${arrow}
      <code title="SSH 서버">${gw ? part(gw.name, "") : `<span class="ph">SSH 서버</span>`}</code>${arrow}
      <code title="SSH 서버가 연결할 주소">${part(field("targetHost").value.trim(), "db.internal")}<span data-i18n-skip>:</span>${part(field("targetPort").value.trim(), "5432")}</code>`;
  };
  form.addEventListener("input", drawRoute);
  form.addEventListener("change", drawRoute);
  // A common service: its port, a local port beside it not taken by another
  // tunnel, and its name when none is typed. The host stays the user's.
  form.querySelector("[data-presets]")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-preset]");
    const preset = b && TUNNEL_PRESETS[Number(b.dataset.preset)];
    if (!preset) return;
    const [name, port, local] = preset;
    const taken = new Set(list.filter((x) => x.id !== editing?.id).map((x) => x.localPort));
    let free = local;
    while (taken.has(free) && free < 65535) free++;
    field("targetPort").value = String(port);
    field("localPort").value = String(free);
    if (!field("name").value.trim()) field("name").value = name;
    drawRoute();
    if (!field("targetHost").value.trim()) field("targetHost").focus();
  });
  const setEditing = (t: SavedTunnel | null) => {
    form.reset();
    cloned = null;
    if (t) {
      field("name").value = t.name;
      // A deleted SSH session is no choice in the list: the field asks for one.
      field("gateway").value = sshSessions().some((s) => s.id === t.gatewayId) ? t.gatewayId : "";
      field("localPort").value = String(t.localPort);
      field("targetHost").value = t.targetHost;
      field("targetPort").value = String(t.targetPort);
    }
    editing = t ? { id: t.id, base: formValues(form) } : null;
    formTitle.textContent = t ? "터널 수정" : "새 터널";
    submitBtn.innerHTML = t ? `${icon("Check", 14)}저장` : `${icon("Plus", 14)}추가`;
    cancelBtn.hidden = !t;
    render();
    drawRoute();
    if (t) field("localPort").focus();
  };
  cancelBtn.addEventListener("click", () => setEditing(null));
  form.querySelector("[data-new-ssh]")!.addEventListener("click", async () => {
    const saved = await newSsh?.();
    if (!saved || !m.root.isConnected) return;
    // Nothing typed yet: the form with the new server is the one to compare
    // with on closing (not a change that asks before it is dropped).
    const wasUntouched = untouched();
    fillGateways(saved.id);
    if (wasUntouched && !editing && cloned === null) formEmpty = formValues(form);
    drawRoute();
    (sshSessions().some((s) => s.id === saved.id) ? field("localPort") : field("gateway")).focus();
  });

  const refresh = async () => {
    running = await api.tunnelList().catch(() => []);
    noteOpenTunnels(running);
    render();
  };

  /** Each row's markup without its connection counters, as last drawn. */
  const drawn = new Map<string, string>();

  /** Called every 2 s: rows are rebuilt only when their state changed, and the
   * counters are updated as text, so a click on 시작/중지/삭제 is not lost to a
   * re-render between mousedown and mouseup. */
  function render() {
    if (!list.length) {
      drawn.clear();
      if (!listEl.querySelector(".tunnel-empty")) listEl.innerHTML = `<p class="muted tunnel-empty">저장된 터널이 없습니다. 아래에서 추가하세요.</p>`;
      return;
    }
    const rows = list.map((t) => {
      const r = running.find((x) => x.id === t.id);
      const gw = state.sessions.find((s) => s.id === t.gatewayId);
      const html = `<div class="tunnel-row${r ? " on" : ""}${editing?.id === t.id ? " editing" : ""}" data-id="${esc(t.id)}">
          <span class="sb-dot ${r ? "connected" : "idle"}" title="${r ? "실행 중" : "중지됨"}"></span>
          <div class="tunnel-main"><b data-i18n-skip>${esc(t.name || `${t.targetHost}:${t.targetPort}`)}</b>
            <span class="mono small"><button type="button" class="tunnel-local" data-copy-local title="주소 복사"><span data-i18n-skip>127.0.0.1:${esc(String(t.localPort))}</span></button><span data-i18n-skip> → ${esc(t.targetHost)}:${esc(String(t.targetPort))}</span></span>
            <span class="muted small">${
              // The session name is the user's: kept out of the "{0} 경유" pattern,
              // whose value the translator would translate too ("삭제" → "Delete").
              gw ? `<span title="SSH 서버">${icon("Server", 12)}</span> <span data-i18n-skip>${esc(gw.name)}</span>` : "SSH 세션이 삭제됨"
            }<span class="tunnel-stats"></span></span></div>
          <button class="btn btn-sm ${r ? "btn-danger" : "btn-primary"}" data-toggle ${busy.has(t.id) || (!gw && !r) ? "disabled" : ""}>
            ${r ? `${icon("Square", 13)}중지` : `${icon("Play", 13)}시작`}</button>
          ${
            // A running tunnel to a web port (a device's management page): opened in the browser.
            r && WEB_PORTS[t.targetPort] ? `<button class="tool" data-open-web title="브라우저에서 열기">${icon("Globe", 14)}</button>` : ""
          }
          <button class="tool" data-clone title="복제 (다른 내 PC 포트로)">${icon("Copy", 14)}</button>
          <button class="tool" data-edit title="${r ? "수정 (실행 중에는 먼저 중지하세요)" : "수정"}" ${r || busy.has(t.id) ? "disabled" : ""}>${icon("Pencil", 14)}</button>
          <button class="tool" data-del title="${r ? "삭제 (실행 중에는 먼저 중지하세요)" : "삭제"}" ${r || busy.has(t.id) ? "disabled" : ""}>${icon("Trash2", 14)}</button>
        </div>`;
      // Said in words as well as by the dot's colour: a stopped one too.
      return { id: t.id, html, stats: r ? ` · 연결 ${r.active}개 / 누적 ${r.total}` : " · 중지됨" };
    });
    let els = [...listEl.querySelectorAll<HTMLElement>(".tunnel-row")];
    if (els.length !== rows.length || els.some((el, i) => el.dataset.id !== rows[i].id)) {
      // Tunnels added or removed: draw the list again.
      listEl.innerHTML = rows.map((r) => r.html).join("");
      drawn.clear();
      for (const r of rows) drawn.set(r.id, r.html);
      els = [...listEl.querySelectorAll<HTMLElement>(".tunnel-row")];
    }
    rows.forEach((r, i) => {
      let el = els[i];
      if (drawn.get(r.id) !== r.html) {
        el.outerHTML = r.html;
        el = listEl.querySelectorAll<HTMLElement>(".tunnel-row")[i];
        drawn.set(r.id, r.html);
      }
      const stats = el.querySelector(".tunnel-stats")!;
      if (stats.textContent !== r.stats) stats.textContent = r.stats;
    });
  }

  listEl.addEventListener("click", async (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-id]");
    const t = row && list.find((x) => x.id === row.dataset.id);
    if (!t) return;
    if ((e.target as HTMLElement).closest("[data-open-web]")) {
      const scheme = WEB_PORTS[t.targetPort];
      if (scheme) void openExternal(`${scheme}://127.0.0.1:${t.localPort}/`).catch((err) => toast(errorText(err), "error"));
      return;
    }
    // The local end, to paste into a browser or a database client.
    if ((e.target as HTMLElement).closest("[data-copy-local]")) {
      void writeClipboard(`127.0.0.1:${t.localPort}`);
      return void toast("주소를 복사했습니다", "success", 1600);
    }
    // The same SSH server and target into the form as a new tunnel, its local
    // port left to choose (one port takes one tunnel).
    if ((e.target as HTMLElement).closest("[data-clone]")) {
      if (!untouched() && !(await confirmDiscard("입력 중인 내용이 있습니다. 버리고 이 터널을 복제할까요?", "버리고 복제"))) return;
      setEditing(null);
      // Its SSH session deleted: none chosen (as a change does), not the
      // list's first one in its place.
      field("gateway").value = sshSessions().some((s) => s.id === t.gatewayId) ? t.gatewayId : "";
      field("targetHost").value = t.targetHost;
      field("targetPort").value = String(t.targetPort);
      cloned = formValues(form);
      drawRoute();
      return void field("localPort").focus();
    }
    // Its values into the form below, to change and save in place.
    if ((e.target as HTMLElement).closest("[data-edit]")) {
      if (busy.has(t.id) || running.some((r) => r.id === t.id)) return;
      // The one already being changed: what is typed stays.
      if (editing?.id === t.id) return void field("localPort").focus();
      if (!untouched() && !(await confirmDiscard("입력 중인 내용이 있습니다. 버리고 이 터널을 수정할까요?", "버리고 수정"))) return;
      return setEditing(t);
    }
    if ((e.target as HTMLElement).closest("[data-del]")) {
      if (busy.has(t.id) || running.some((r) => r.id === t.id)) return;
      const ok = await confirmDialog({
        title: "터널 삭제",
        message: `<b data-i18n-skip>${esc(t.name || `${t.targetHost}:${t.targetPort}`)}</b>을(를) 삭제합니다.`,
        confirm: "삭제",
        danger: true,
      });
      // While the dialog was open the tunnel may have been deleted or opened.
      if (!ok || !list.some((x) => x.id === t.id) || busy.has(t.id) || running.some((r) => r.id === t.id)) return;
      const next = list.filter((x) => x.id !== t.id);
      if (!storeSaved(next)) return;
      list = next;
      // The one being changed is gone: the form adds a new one again.
      if (editing?.id === t.id) return setEditing(null);
      return render();
    }
    if (!(e.target as HTMLElement).closest("[data-toggle]") || busy.has(t.id)) return;
    busy.add(t.id);
    render();
    try {
      if (running.some((r) => r.id === t.id)) {
        await api.tunnelClose(t.id);
      } else {
        const gw = state.sessions.find((s) => s.id === t.gatewayId);
        if (!gw) throw new Error("SSH 세션이 삭제되었습니다");
        const info = await openSshTunnel(gw, t.targetHost, t.targetPort, t.id, t.localPort);
        if (info) toast(`터널을 열었습니다: 127.0.0.1:${info.localPort} → ${userText(info.target)}`, "success");
      }
    } catch (err) {
      toast(errorText(err), "error", 7000);
    } finally {
      busy.delete(t.id);
      await refresh();
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = (n: string) => form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name=${n}]`)!.value.trim();
    // Said, with the field to fix marked and focused (checked in the form's order).
    const refuse = (n: string, msg: string) => {
      flagField(form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name=${n}]`));
      toast(msg, "warn");
    };
    // "db.internal:5432", "[fe80::1]:22" or "http://db:8080/" pasted into the
    // host field: split off the port (the port field, if filled, wins), as
    // the SSH server would otherwise be asked for a host named "db.internal:5432".
    // A forward has no user, so "root@db:22" is refused here rather than saved
    // as a tunnel that can never open.
    let targetHost = val("targetHost");
    let targetPort = val("targetPort");
    const parsed = parseTarget(targetHost);
    if (parsed?.username) return refuse("targetHost", "호스트 이름이 올바르지 않습니다");
    if (parsed) {
      targetHost = parsed.host;
      targetPort ||= parsed.port ? String(parsed.port) : "";
    }
    const t: SavedTunnel = {
      // A change keeps the tunnel's id (its place in the list, and a start's record).
      id: editing?.id ?? crypto.randomUUID(),
      name: val("name"),
      gatewayId: val("gateway"),
      localPort: Number(val("localPort")),
      targetHost,
      targetPort: Number(targetPort),
    };
    // None chosen (a change or a clone of a tunnel whose session is gone) while there are some.
    if (!t.gatewayId) return sshSessions().length ? refuse("gateway", "SSH 서버를 고르세요") : toast("먼저 SSH 세션을 저장하세요", "warn");
    // Left empty: which one to fill in, before the range a wrong number gets.
    if (!val("localPort")) return refuse("localPort", "내 PC 포트를 입력하세요");
    if (!validPort(t.localPort)) return refuse("localPort", "포트는 1부터 65535 사이의 정수여야 합니다");
    if (!t.targetHost) return refuse("targetHost", "대상 호스트를 입력하세요");
    if (unusableHost(t.targetHost)) return refuse("targetHost", "호스트 이름이 올바르지 않습니다");
    if (!targetPort) return refuse("targetPort", "대상 포트를 입력하세요");
    if (!validPort(t.targetPort)) return refuse("targetPort", "포트는 1부터 65535 사이의 정수여야 합니다");
    if (list.some((x) => x.id !== t.id && x.localPort === t.localPort)) return refuse("localPort", `내 PC 포트 ${t.localPort}을(를) 쓰는 터널이 이미 있습니다`);
    if (editing) {
      // Started (or deleted) since the form was filled: a running tunnel keeps
      // what it was opened with, so it is not changed under it.
      if (running.some((r) => r.id === t.id) || busy.has(t.id)) return toast("실행 중인 터널은 중지한 뒤 수정하세요", "warn");
      const at = list.findIndex((x) => x.id === t.id);
      if (at < 0) return setEditing(null);
      const next = list.map((x, i) => (i === at ? t : x));
      // Not saved (storage full, said by storeSaved): the list stays as stored, the form as typed.
      if (!storeSaved(next)) return;
      list = next;
      toast("터널을 수정했습니다", "success", 2000);
      return setEditing(null);
    }
    if (!storeSaved([...list, t])) return;
    list.push(t);
    form.reset();
    cloned = null;
    render();
    drawRoute();
  });

  timer = window.setInterval(refresh, 2000);
  refresh();
  drawRoute();
}

/** The tunnel one tab keeps to its session's gateway, reused across reconnects
 * of the tab (so a wrong RDP password does not mean a new gateway login). */
export class GatewayLink {
  readonly id = `gw-${crypto.randomUUID()}`;
  private info: TunnelInfo | null = null;
  /** Local port of the session's proxy forward (no gateway), once open. */
  private proxyPort: number | null = null;
  private unlisten: (() => void) | null = null;
  /** The proxy-log subscription was requested (on() resolves later). */
  private listening = false;
  /** The proxy forward being opened; a second caller waits for it. */
  private forwarding: Promise<number> | null = null;
  /** The login in progress; a second caller waits for it instead of opening another. */
  private opening: Promise<TunnelInfo | null> | null = null;
  private closed = false;

  /** `viaProxy`: without a gateway, reach a proxied session through a local
   * proxy forward (RDP, VNC); Telnet and SSH hand the proxy to term_open. */
  constructor(
    private session: Session,
    private defaultPort: number,
    private viaProxy = true,
  ) {}

  /** Local port to connect to: undefined without a gateway or proxy, null if the user cancelled. */
  async port(): Promise<number | null | undefined> {
    const gw = gatewayOf(this.session);
    if (!gw) return this.viaProxy ? this.proxyForward() : undefined;
    if (this.closed) return null;
    if (this.info && (await api.tunnelList()).some((t) => t.id === this.id)) return this.info.localPort;
    if (!this.opening) {
      this.opening = openSshTunnel(gw, this.session.host, this.session.port ?? this.defaultPort, this.id).finally(() => (this.opening = null));
    }
    const info = await this.opening;
    // Closed while the login was in progress: do not leave the tunnel behind.
    if (this.closed) {
      if (info) api.tunnelClose(this.id).catch(() => {});
      return null;
    }
    this.info = info;
    return info?.localPort ?? null;
  }

  private async proxyForward(): Promise<number | null | undefined> {
    const proxy = proxyOf(this.session);
    if (!proxy) return undefined;
    if (this.closed) return null;
    if (this.proxyPort) return this.proxyPort;
    // Each proxied connection is dialled when the view connects: its failure
    // arrives as an event, said here (the view only sees a closed connection).
    // Marked before on() resolves, so concurrent callers subscribe once.
    if (!this.listening) {
      this.listening = true;
      const id = this.id;
      on<ProxyLogEvent>("proxy-log", (e) => {
        if (e.id === id && e.error) toast(`프록시: ${e.line}`, "error", 8000);
      }).then((u) => (this.closed ? u() : (this.unlisten = u)));
    }
    // A second caller waits for the forward being opened instead of opening another.
    if (!this.forwarding) {
      this.forwarding = api
        .proxyForwardOpen(this.id, this.session.host, this.session.port ?? this.defaultPort, proxy)
        .finally(() => (this.forwarding = null));
    }
    const port = await this.forwarding;
    // Closed while the forward was opening: close() saw no port, so close it here.
    if (this.closed) {
      api.proxyForwardClose(this.id).catch(() => {});
      return null;
    }
    this.proxyPort = port;
    return port;
  }

  close() {
    this.closed = true;
    api.tunnelClose(this.id).catch(() => {});
    if (this.proxyPort) api.proxyForwardClose(this.id).catch(() => {});
    this.unlisten?.();
    this.info = null;
    this.proxyPort = null;
  }
}
