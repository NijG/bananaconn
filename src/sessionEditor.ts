// Create / edit session dialog.

import { icon } from "./icons";
import { proxyFields, proxyOptions, proxyProblem } from "./proxy";
import { BAUD_RATES, badForwardLine, commandTarget, vncTarget, defaultPort, isProduction, jumpHop, jumpHostOk, newSession, normalizeFolder, normalizeJumpHost, parseTarget, PROTOCOL_ORDER, PROTOCOLS, schemeProtocol, unusableHost, serialSettings, type Protocol, type Session } from "./model";
import { allFolders, state, upsertSession } from "./store";
import { api } from "./api";
import { confirmDiscard, errorText, esc, flagField, h, modal, toast } from "./ui";
import { canBeGateway, confirmGatewayBreak, gatewayField, gatewayUsers } from "./tunnels";
import { logFields, runnableLogName, wireLogFields } from "./logOptions";
import { credentialCheck, openVault, protectKeyFile } from "./vault";
import { checkReachable, recentSweepHosts } from "./nettools";
import { syslogSenderList } from "./syslog";
import { tr, userText } from "./i18n";

const VNC_QUALITY: [string, string][] = [
  ["fast", "빠르게 (기본: 화질을 낮추고 최대한 압축)"],
  ["balanced", "보통"],
  ["sharp", "선명하게 (빠른 사내망용)"],
];

const RESOLUTIONS = ["", "1280x720", "1366x768", "1600x900", "1920x1080", "2560x1440"];

/** Addresses this PC has seen that no saved session uses yet, offered in the
 * host box: devices that sent Syslog messages, then those the last IP scans
 * found (a new device to set up, its address not typed again). */
function seenHostsList(): string {
  const saved = new Set(state.sessions.map((s) => s.host.trim().toLowerCase()));
  const seen = new Map<string, string>();
  for (const ip of syslogSenderList()) if (!saved.has(ip.toLowerCase())) seen.set(ip, "Syslog");
  for (const ip of recentSweepHosts()) if (!saved.has(ip.toLowerCase()) && !seen.has(ip)) seen.set(ip, "IP 스캔");
  const options = [...seen].slice(0, 300).map(([ip, from]) => `<option value="${esc(ip)}" label="${esc(tr(from))}"></option>`);
  return `<datalist id="seen-hosts" data-i18n-skip>${options.join("")}</datalist>`;
}

/** The saved SSH sessions as a jump host is written ("user@host:port"),
 * offered in the jump host box: a bastion already saved is picked, not typed
 * again. Built once when the editor opens. */
function jumpHostList(): string {
  const seen = new Set<string>();
  const options: string[] = [];
  for (const s of state.sessions) {
    if (s.protocol !== "ssh" || !s.host.trim()) continue;
    const hop = jumpHop(s);
    if (seen.has(hop)) continue;
    seen.add(hop);
    options.push(`<option value="${esc(hop)}" label="${esc(s.name || s.host)}"></option>`);
    if (options.length >= 500) break;
  }
  return `<datalist id="jump-hosts" data-i18n-skip>${options.join("")}</datalist>`;
}

/** "운영 서버로 표시": the session shown in red wherever it is open (model.ts isProduction). */
const productionCheck = (s: Session) =>
  `<label class="check block span-2"><input type="checkbox" name="opt.production" ${isProduction(s) ? "checked" : ""}/>
    <span><b>운영 서버로 표시</b><small>탭·화면 테두리·세션 목록·상태 표시줄에 빨간 표시를 붙여, 시험용 서버와 헷갈려 명령을 잘못 보내지 않게 합니다</small></span></label>`;

/** A Telnet or serial host's character set (charset.rs Charset::parse); "" is UTF-8. */
const CHARSETS: [string, string][] = [
  ["", "UTF-8 (기본)"],
  ["euc-kr", "EUC-KR (한국어 · CP949)"],
  ["shift_jis", "Shift_JIS (일본어)"],
  ["gbk", "GBK (중국어 간체)"],
  ["big5", "Big5 (중국어 번체)"],
];

/** Under the port forwards box, what each line will do, as it is typed: the
 * format's example (the placeholder) is gone once there is text, and a typo
 * shows here with its line instead of only at saving (badForwardLine, which
 * saving and connecting use, decides what is malformed). */
function forwardPreview(text: string): string {
  const out: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    if (badForwardLine(line)) {
      out.push(`<span class="fwd-bad">${icon("TriangleAlert", 12)}${esc(tr(`${i + 1}번째 줄: 형식이 올바르지 않습니다 (예: L 8080:localhost:80)`))}</span>`);
      return;
    }
    const [, kind, rest] = /^([LRD])\s+(.*)$/i.exec(line)!;
    const spec = rest.trim();
    // [bind:]port[:host:hostport], an IPv6 address in brackets.
    const m = /^(?:(\[[^\]]*\]|[^:\s]*):)?(\d+)(?::(\[[^\]]*\]|[^:\s]+):(\d+))?$/.exec(spec);
    const listen = m ? (m[1] ? `${m[1]}:${m[2]}` : m[2]) : "";
    const target = m?.[3] ? `${m[3]}:${m[4]}` : "";
    const k = kind.toUpperCase();
    const say =
      k === "D" && m && !target
        ? tr(`SOCKS 프록시: 내 PC ${userText(listen)}`)
        : k === "L" && target
          ? tr(`로컬: 내 PC ${userText(listen)} → 서버 쪽 ${userText(target)}`)
          : k === "R" && target
            ? tr(`원격: 서버 ${userText(listen)} → 내 PC 쪽 ${userText(target)}`)
            : // Another form ssh takes (a socket path): as written.
              `${k} ${userText(spec)}`;
    out.push(`<span>${esc(say)}</span>`);
  });
  return out.join("");
}

function optionsFields(p: Protocol, o: Record<string, unknown>): string {
  const check = (name: string, label: string, on: boolean) =>
    `<label class="check"><input type="checkbox" name="opt.${name}" ${on ? "checked" : ""}/> ${label}</label>`;
  // Commands run automatically right after this session connects (one per line).
  const startup = () =>
    `<label class="field"><span>접속 후 자동 실행 명령 (한 줄에 하나)</span>
      <textarea name="opt.onConnectCmds" rows="3" spellcheck="false" placeholder="예: sudo su -&#10;cd /var/log&#10;export TERM=xterm">${esc(o.onConnectCmds ?? "")}</textarea></label>`;
  // Wake-on-LAN: the PC's network card MAC, so it can be powered on before connecting.
  const wol = () =>
    `<label class="field"><span>Wake-on-LAN MAC 주소 (선택) — 꺼진 PC를 켠 뒤 접속</span>
      <input name="opt.wolMac" value="${esc(o.wolMac ?? "")}" placeholder="AA:BB:CC:DD:EE:FF" spellcheck="false" autocomplete="off"/></label>
    <label class="field"><span>브로드캐스트 주소 (선택, 다른 서브넷이면 지정)</span>
      <input name="opt.wolBroadcast" value="${esc(o.wolBroadcast ?? "")}" placeholder="192.168.1.255" spellcheck="false" autocomplete="off"/></label>`;
  // The terminal type the server is told. A type the server has no terminfo
  // entry for (AIX: xterm-256color) leaves vi and other full-screen programs
  // in line mode. A stored type that is not in the list stays selectable.
  const termType = () => {
    const now = String(o.termType ?? "");
    const types = ["", "xterm", "vt220", "vt100"];
    if (!types.includes(now)) types.push(now);
    return `<label class="field"><span>터미널 종류 (TERM)</span><select name="opt.termType">
        ${types.map((t) => `<option value="${esc(t)}" ${t === now ? "selected" : ""}>${t ? esc(t) : "자동 (xterm-256color)"}</option>`).join("")}
      </select></label>
      <p class="muted small">서버가 모르는 종류면 vi 같은 전체 화면 프로그램이 한 줄씩 나옵니다. AIX 같은 서버에서는 xterm이나 vt100을 고르세요.</p>`;
  };
  // The host's character set when it is not UTF-8 (an old UNIX server in
  // EUC-KR). Telnet and serial: ssh.exe decodes SSH output itself.
  const charset = () => {
    const now = String(o.charset ?? "");
    return `<label class="field"><span>문자 인코딩</span><select name="opt.charset">
        ${CHARSETS.map(([v, l]) => `<option value="${v}" ${v === now ? "selected" : ""}>${l}</option>`).join("")}
      </select></label>
      <p class="muted small">한글 등이 깨져 보이면 서버가 쓰는 인코딩을 고르세요. 오래된 한국어 유닉스 서버는 대부분 EUC-KR입니다.</p>`;
  };
  switch (p) {
    case "ssh":
      return `${keyModeField(o.keyMode, o.backspace)}<div class="grid-2">
          <label class="field"><span>점프 호스트 (선택)</span>
            <input name="opt.jumpHost" value="${esc(o.jumpHost ?? "")}" placeholder="user@bastion:22" spellcheck="false" autocomplete="off" list="jump-hosts"/>${jumpHostList()}
            <small class="muted">이 서버에 바로 닿지 않을 때 먼저 거쳐 가는 SSH 서버입니다. 저장한 SSH 세션에서 고르거나 user@호스트:포트로 적고, 여러 개는 쉼표로 잇습니다.</small></label>
          <label class="field"><span>연결 유지 간격 (초)</span>
            <input name="opt.keepalive" type="number" min="0" max="3600" value="${esc(o.keepalive ?? 30)}" placeholder="30" title="비우거나 0이면 기본값 30초를 씁니다"/></label>
        </div>
        <label class="field"><span>포트 포워딩 (한 줄에 하나)</span>
          <textarea name="opt.forwards" rows="3" spellcheck="false" placeholder="L 8080:localhost:80    로컬 8080 → 원격의 localhost:80&#10;R 9000:localhost:3000  원격 9000 → 내 PC의 3000&#10;D 1080                 SOCKS 프록시">${esc(o.forwards ?? "")}</textarea>
          <small class="fwd-preview" data-fwd-preview aria-live="polite">${forwardPreview(String(o.forwards ?? ""))}</small></label>
        <div class="check-grid">
          ${check("compression", "압축 사용 (느린 회선)", !!o.compression)}
          ${check("agentForward", "SSH 에이전트 전달", !!o.agentForward)}
        </div>
        ${termType()}
        <p class="muted small">한글이 깨져 보이면 서버의 언어 설정을 UTF-8로 맞추세요(예: export LANG=ko_KR.UTF-8). 문자 인코딩 선택은 Telnet·시리얼 세션에 있습니다.</p>
        ${startup()}
        ${wol()}`;
    case "sftp":
    case "ftp":
    case "ftps":
      return `${
        p === "ftps"
          ? `<label class="field"><span>TLS 방식</span><select name="opt.ftpsMode">
               <option value="explicit" ${o.ftpsMode !== "implicit" ? "selected" : ""}>명시적 FTPS (AUTH TLS, 기본 포트 21)</option>
               <option value="implicit" ${o.ftpsMode === "implicit" ? "selected" : ""}>암시적 FTPS (처음부터 TLS, 기본 포트 990)</option>
             </select></label>`
          : ""
      }
        <label class="field"><span>시작 폴더 (비우면 홈 폴더)</span>
        <input name="opt.startPath" value="${esc(o.startPath ?? "")}" placeholder="/var/www" spellcheck="false"/></label>
        ${p !== "sftp" ? check("activeMode", "액티브 모드 사용 (기본은 패시브)", !!o.activeMode) : ""}
        ${
          p === "ftps"
            ? `${check("allowInvalidCert", "신뢰할 수 없는 인증서 허용 (자체 서명 인증서 서버)", !!o.allowInvalidCert)}
               <p class="muted small">이 옵션을 켜면 서버 인증서의 신뢰 여부를 확인하지 않습니다. 내부망의 자체 서명 서버에만 사용하세요.</p>`
            : ""
        }`;
    case "rdp": {
      const external = o.openMode === "external";
      return `<label class="field"><span>열기 방식</span><select name="opt.openMode" data-rerender>
          <option value="embedded" ${!external ? "selected" : ""}>앱 안의 탭에서 열기 (내장)</option>
          <option value="external" ${external ? "selected" : ""}>Windows 원격 데스크톱(mstsc) 창으로 열기</option>
        </select></label>
        <div class="grid-2">
          <label class="field"><span>도메인 (선택)</span><input name="opt.domain" value="${esc(o.domain ?? "")}" placeholder="CORP" spellcheck="false"/></label>
          <label class="field"><span>해상도</span><select name="opt.resolution">
            ${RESOLUTIONS.map((r) => `<option value="${r}" ${o.resolution === r ? "selected" : ""}>${r ? r.replace("x", " × ") : external ? "자동" : "자동 (탭 크기에 맞춤)"}</option>`).join("")}
          </select></label>
        </div>
        ${
          external
            ? `<div class="check-grid">
                 ${check("fullscreen", "전체 화면", !!o.fullscreen)}
                 ${check("multimon", "다중 모니터", !!o.multimon)}
                 ${check("clipboard", "클립보드 공유", o.clipboard !== false)}
                 ${check("drives", "내 PC 드라이브 공유", !!o.drives)}
               </div>`
            : `<p class="muted small">내장 모드는 탭 크기가 바뀌면 원격 해상도도 따라 바뀝니다. 클립보드는 툴바의 "클립보드 입력"으로 텍스트를 보낼 수 있습니다.</p>`
        }
        ${wol()}
        ${gatewayField(o.gateway)}`;
    }
    case "vnc":
      return `<div class="check-grid">
          ${check("scale", "창 크기에 맞추기", o.scale !== false)}
          ${check("viewOnly", "보기 전용으로 시작", !!o.viewOnly)}
        </div>
        <label class="field"><span>화질</span><select name="opt.vncQuality">
          ${VNC_QUALITY.map(([v, l]) => `<option value="${v}" ${v === (o.vncQuality ?? "fast") ? "selected" : ""}>${l}</option>`).join("")}
        </select></label>
        ${wol()}
        ${gatewayField(o.gateway)}`;
    case "telnet":
      return `${keyModeField(o.keyMode, o.backspace)}
        ${check("pacedPaste", "콘솔 서버 연결 (여러 줄을 장비가 받아들이는 대로 한 줄씩 보냄)", !!o.pacedPaste)}
        ${termType()}
        ${charset()}
        ${startup()}
        ${wol()}
        ${gatewayField(o.gateway)}`;
    case "tftp":
      return `<p class="muted small">TFTP는 로그인과 폴더 목록이 없습니다. 탭에서 서버의 파일 이름을 적어 받거나 보냅니다. 사용자 이름은 쓰지 않습니다.</p>`;
    case "serial": {
      const st = serialSettings(o);
      const sel = (name: string, values: [string | number, string][], current: string | number) =>
        `<select name="opt.${name}">${values.map(([v, l]) => `<option value="${v}" ${String(v) === String(current) ? "selected" : ""}>${l}</option>`).join("")}</select>`;
      return `<div class="grid-2">
          <label class="field"><span>속도 (baud)</span>${sel("baud", BAUD_RATES.map((b) => [b, String(b)]), st.baud)}</label>
          <label class="field"><span>데이터 비트</span>${sel("dataBits", [[8, "8"], [7, "7"], [6, "6"], [5, "5"]], st.dataBits)}</label>
          <label class="field"><span>패리티</span>${sel("parity", [["none", "없음"], ["even", "짝수 (Even)"], ["odd", "홀수 (Odd)"]], st.parity)}</label>
          <label class="field"><span>정지 비트</span>${sel("stopBits", [[1, "1"], [2, "2"]], st.stopBits)}</label>
          <label class="field span-2"><span>흐름 제어</span>${sel("flow", [["none", "없음 (대부분의 장비 콘솔)"], ["hardware", "하드웨어 (RTS/CTS)"], ["software", "소프트웨어 (XON/XOFF)"]], st.flow)}</label>
          <label class="field span-2"><span>Enter 키가 보내는 것</span>${sel("enter", [["cr", "CR (대부분의 장비 콘솔)"], ["crlf", "CR+LF"], ["lf", "LF"]], st.enter)}</label>
        </div>
        ${check("localEcho", "로컬 에코 (입력한 글자를 화면에도 표시 · 장비가 되돌려 보내지 않을 때)", !!o.localEcho)}
        ${keyModeField(o.keyMode ?? "network", o.backspace)}
        ${charset()}
        ${startup()}
        <p class="muted small">Cisco 등 장비 콘솔의 일반 설정은 9600 · 8 · 없음 · 1 · 흐름 제어 없음입니다. 툴바의 Break 버튼으로 Break 신호를 보낼 수 있습니다.</p>`;
    }
    default:
      return `<p class="muted small">이 프로토콜은 추가 옵션이 없습니다.</p>`;
  }
}

/** Form name of a per-session log field: path → opt.logPath. */
const logName = (k: string) => `opt.log${k[0].toUpperCase()}${k.slice(1)}`;

/** Log settings for terminal sessions: the app defaults, or this session's own. */
function logSection(s: Session): string {
  if (PROTOCOLS[s.protocol].view !== "terminal") return "";
  const o = s.options;
  const g = state.settings;
  const own = o.logCustom === "session";
  return `<details class="advanced" ${own ? "open" : ""}><summary>로그</summary>
      <label class="field"><span>로그 설정</span><select name="opt.logCustom">
        <option value="" ${own ? "" : "selected"}>기본 설정 사용 (설정 → 로그)</option>
        <option value="session" ${own ? "selected" : ""}>이 세션 전용으로 지정</option></select></label>
      <div class="log-session">${logFields(
        {
          path: String(o.logPath ?? "") || g.logTemplate,
          mode: (o.logMode as "append" | "overwrite" | "unique") || "append",
          linePrefix: String(o.logLinePrefix ?? ""),
          midnight: !!o.logMidnight,
          onConnect: String(o.logOnConnect ?? ""),
          onDisconnect: String(o.logOnDisconnect ?? ""),
          auto: !!o.logAuto,
        },
        logName,
        "이 세션은 연결하면 자동으로 기록",
      )}</div>
    </details>`;
}

/** How Delete/Home/End are sent: VT sequences, or the control keys network
 * gear (Cisco IOS and others) understands; and what Backspace sends. */
function keyModeField(current: unknown, backspace: unknown): string {
  const network = current === "network";
  const bs = backspace === "ctrl-h" || backspace === "del" ? backspace : "";
  return `<div class="grid-2">
      <label class="field"><span>키 입력 방식</span>${explained("opt.keyMode", network ? "network" : "standard", [
        ["standard", "표준 (리눅스·유닉스 서버)", "Delete·Home·End 키를 표준 터미널 신호로 보냅니다"],
        ["network", "네트워크 장비 (Cisco IOS 등)", "Delete=Ctrl-D, Home=Ctrl-A, End=Ctrl-E 로 보냅니다"],
      ])}</label>
      <label class="field"><span>Backspace 키</span>${explained("opt.backspace", bs, [
        ["", "자동 (서버 종류에 맞춤)", "AIX·HP-UX는 ^H, 그 밖에는 DEL(^?)을 보냅니다"],
        ["del", "DEL (^?)", "리눅스 서버와 네트워크 장비에 맞습니다"],
        ["ctrl-h", "Ctrl-H (^H)", "AIX·HP-UX 등: 지울 때 ^? 가 찍히면 이것을 고르세요"],
      ])}</label>
    </div>`;
}

/** A select whose options are short, with what the chosen one does in a line
 * under it (kept in step by the form's change listener): long option text is
 * cut off in a half-width box. */
function explained(name: string, current: string, options: [value: string, label: string, note: string][]): string {
  const chosen = options.find(([v]) => v === current) ?? options[0];
  return `<select name="${name}" data-explain>${options
    .map(([v, label, note]) => `<option value="${v}" data-note="${esc(note)}" ${v === chosen[0] ? "selected" : ""}>${esc(label)}</option>`)
    .join("")}</select><small class="muted" data-choice-note>${esc(chosen[2])}</small>`;
}

/** Session fields the editor form sets; the rest (id, createdAt, lastUsed) it never touches. */
const EDITED_FIELDS = ["name", "protocol", "host", "port", "username", "credentialId", "folder", "notes"] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `current` with the changes made in the form (`before` → `after`) applied:
 * a field or option the user left alone keeps whatever is stored now. */
function applyEdits(before: Session, after: Session, current: Session): Session {
  const out = structuredClone(current);
  for (const k of EDITED_FIELDS) if (!same(before[k], after[k])) Object.assign(out, { [k]: after[k] });
  for (const k of new Set([...Object.keys(before.options), ...Object.keys(after.options)])) {
    if (same(before.options[k], after.options[k])) continue;
    if (k in after.options) out.options[k] = after.options[k];
    else delete out.options[k];
  }
  return out;
}

/** Open the editor. Resolves with the saved session and whether to connect now. */
export function editSession(
  existing: Session | null,
  defaults: Partial<Session> = {},
  /** The field to start on (its name, "opt.baud"), for an editor opened to
   * change one setting; the name or the host otherwise. */
  focus?: string,
): Promise<{ session: Session; connect: boolean } | null> {
  return new Promise((resolve) => {
    const s: Session = existing ? structuredClone(existing) : { ...newSession(defaults.protocol ?? "ssh"), ...defaults };
    /** The record as the form first showed it; save compares against it. */
    const original = existing ? structuredClone(existing) : null;
    let result: { session: Session; connect: boolean } | null = null;
    /** The protocol options start folded for a new session (the defaults
     * connect; the first form shows only what must be filled in) and open for
     * an existing one; the user's own fold or unfold then stays across redraws. */
    let optsOpen = !!existing;
    const optsSection = (label: string) =>
      `<details class="advanced proto-opts" ${optsOpen ? "open" : ""}><summary><span>${label} 옵션</span><span class="sum-hint">선택 사항 · 그대로 두면 기본값</span></summary>${optionsFields(s.protocol, s.options)}</details>`;

    const m = modal({
      title: existing ? "세션 편집" : "새 세션",
      icon: existing ? "Pencil" : "Plus",
      width: 720,
      body: `<div class="editor">
          <nav class="proto-pick">${PROTOCOL_ORDER.map((p) => {
            const info = PROTOCOLS[p];
            return `<button type="button" data-proto="${p}" style="--proto:${info.color}">
              <span class="pp-icon">${icon(info.icon, 18)}</span>
              <span class="pp-text"><b>${info.label}</b><small>${info.desc}</small></span></button>`;
          }).join("")}</nav>
          <form class="form editor-form" autocomplete="off"></form>
        </div>`,
      footer: `<button class="btn" data-check title="이 PC에서 호스트의 포트에 바로 접속해 봅니다">${icon("Activity", 14)}연결 확인</button>
               <span class="grow check-result" data-check-result role="status" aria-live="polite"></span>
               <button class="btn" data-close>취소</button>
               <button class="btn" data-save>저장</button>
               <button class="btn btn-primary" data-connect>${icon("Play", 14)}저장 후 연결</button>`,
      onClose: () => resolve(result),
      // Esc or a click outside with unsaved edits: ask before they are lost.
      beforeDismiss: () => snapshot() === initial || confirmDiscard("이 세션에서 바꾼 내용을 저장하지 않고 닫을까요?"),
    });
    const form = m.root.querySelector<HTMLFormElement>(".editor-form")!;

    /** Saved sessions that already reach this address (same protocol, host,
     * port and user), named under Host. Only said: copies on purpose (another
     * folder, other options) stay possible. */
    function showDuplicate() {
      const line = form.querySelector<HTMLElement>(".dup-hint");
      if (!line) return;
      const value = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)?.value.trim() ?? "";
      const host = value("host").toLowerCase();
      const port = Number(value("port")) || defaultPort(s.protocol, s.options);
      const user = value("username");
      const same = host
        ? state.sessions.filter(
            (o) =>
              o.id !== existing?.id &&
              o.protocol === s.protocol &&
              o.host.trim().toLowerCase() === host &&
              (o.port || defaultPort(o.protocol, o.options)) === port &&
              o.username.trim() === user,
          )
        : [];
      line.hidden = !same.length;
      const names = same.slice(0, 3).map((o) => userText(o.folder ? `${o.folder}/${o.name}` : o.name)).join(", ");
      line.innerHTML = same.length
        ? `${icon("Info", 12)}<span>${esc(`같은 주소의 세션이 이미 있습니다: ${names}${same.length > 3 ? ", …" : ""}`)}</span>`
        : "";
    }

    const render = () => {
      const info = PROTOCOLS[s.protocol];
      // A COM port or TFTP (UDP) has no TCP port to try: no button that could
      // only answer "cannot be checked".
      m.root.querySelector<HTMLElement>("[data-check]")!.hidden = s.protocol === "serial" || s.protocol === "tftp";
      m.root.querySelectorAll<HTMLElement>("[data-proto]").forEach((b) => b.classList.toggle("on", b.dataset.proto === s.protocol));
      const creds = state.credentials;
      const serial = s.protocol === "serial";
      form.innerHTML = serial
        ? `
        <div class="grid-2">
          <label class="field span-2"><span>세션 이름</span>
            <input name="name" value="${esc(s.name)}" placeholder="예: 코어 스위치 콘솔 (비우면 COM 포트 이름)" /></label>
          <label class="field span-2"><span>COM 포트 <em>*</em></span>
            <div class="inline"><input name="host" value="${esc(s.host)}" list="com-list" placeholder="COM3" spellcheck="false" required />
              <datalist id="com-list"></datalist>
              <button type="button" class="btn" data-scan>${icon("RefreshCw", 14)}포트 찾기</button></div>
            <small class="muted com-found"></small></label>
          <input type="hidden" name="port" value="" />
          <label class="field span-2"><span>폴더</span>
            <input name="folder" value="${esc(s.folder)}" list="folder-list" placeholder="예: 운영/웹서버 (슬래시로 하위 폴더)" />
            <datalist id="folder-list">${allFolders().map((f) => `<option value="${esc(f)}">`).join("")}</datalist></label>
          ${productionCheck(s)}
        </div>
        ${optsSection(info.label)}
        ${logSection(s)}
        <label class="field"><span>메모</span><textarea name="notes" rows="2" placeholder="이 장비에 대한 메모">${esc(s.notes)}</textarea></label>`
        : `
        <div class="grid-2">
          <label class="field span-2"><span>세션 이름</span>
            <input name="name" value="${esc(s.name)}" placeholder="예: 운영 웹서버 (비우면 호스트 주소)" /></label>
          <label class="field span-2"><span>호스트 <em>*</em></span>
            <input name="host" value="${esc(s.host)}" placeholder="192.168.0.10 또는 server.example.com" spellcheck="false" required list="seen-hosts" />
            ${seenHostsList()}
            <small class="key-issue dup-hint" hidden></small></label>
          <label class="field"><span>포트</span>
            <input name="port" type="number" min="1" max="65535" value="${esc(s.port ?? info.port)}" placeholder="${esc(`비우면 기본 포트 ${defaultPort(s.protocol, s.options)}`)}" /></label>
          ${
            // TFTP has no login, so Username/Credential would do nothing — hide
            // them (the options help already says TFTP uses no account).
            s.protocol === "tftp"
              ? ""
              : `<label class="field"><span>사용자 이름</span>
            <input name="username" value="${esc(s.username)}" placeholder="${s.protocol === "ftp" || s.protocol === "ftps" ? "비우면 anonymous" : s.protocol === "rdp" ? "Administrator 또는 DOMAIN\\사용자" : "root"}" spellcheck="false" /></label>
          <label class="field span-2"><span>자격 증명</span>
            <div class="inline">
              <select name="credentialId">
                <option value="">사용 안 함 (접속할 때 입력)</option>
                ${creds.map((c) => `<option value="${c.id}" data-i18n-skip title="${esc(tr(c.kind === "key" ? "키" : "비밀번호"))}${c.username ? ` · ${esc(c.username)}` : ""}" ${c.id === s.credentialId ? "selected" : ""}>${esc(c.name)}</option>`).join("")}
              </select>
              <button type="button" class="btn" data-vault>${icon("KeyRound", 14)}관리</button>
            </div>
            <small class="key-issue" hidden></small></label>`
          }
          <label class="field span-2"><span>폴더</span>
            <input name="folder" value="${esc(s.folder)}" list="folder-list" placeholder="예: 운영/웹서버 (슬래시로 하위 폴더)" />
            <datalist id="folder-list">${allFolders().map((f) => `<option value="${esc(f)}">`).join("")}</datalist></label>
          ${productionCheck(s)}
        </div>
        ${optsSection(info.label)}
        ${proxyFields(s)}
        ${logSection(s)}
        <label class="field"><span>메모</span><textarea name="notes" rows="2" placeholder="이 서버에 대한 메모">${esc(s.notes)}</textarea></label>`;
      wireLogFields(form, logName);
      form.querySelector<HTMLDetailsElement>(".proto-opts")?.addEventListener("toggle", (e) => (optsOpen = (e.currentTarget as HTMLDetailsElement).open));
      const custom =form.querySelector<HTMLSelectElement>("[name='opt.logCustom']");
      const syncLog = () => form.querySelector<HTMLElement>(".log-session")?.toggleAttribute("hidden", custom?.value !== "session");
      custom?.addEventListener("change", syncLog);
      syncLog();
      form.querySelector("[data-vault]")?.addEventListener("click", async () => {
        collect();
        await openVault();
        render();
      });
      // A key credential whose file the login cannot use: said here, before
      // the connection asks for a password instead.
      const credSelect = form.querySelector<HTMLSelectElement>("[name=credentialId]");
      const showCredIssue = async () => {
        const line = form.querySelector<HTMLElement>(".key-issue");
        if (!credSelect || !line) return;
        const id = credSelect.value;
        const { issue, fixable } = await credentialCheck(state.credentials.find((c) => c.id === id));
        if (!line.isConnected || credSelect.value !== id) return;
        line.hidden = !issue;
        line.innerHTML = issue ? `${icon("TriangleAlert", 12)}<span>${esc(issue)}</span>` : "";
        // Fixable here, as in the vault: only this user may read the file afterwards.
        if (fixable) {
          const fix = h("button", { type: "button", class: "btn btn-sm" });
          fix.textContent = "권한 고치기";
          fix.addEventListener("click", async () => {
            if (await protectKeyFile(fixable)) showCredIssue();
          });
          line.appendChild(fix);
        }
      };
      credSelect?.addEventListener("change", showCredIssue);
      showCredIssue();
      showDuplicate();
      // Serial: list the COM ports present now.
      const scan = async () => {
        const found = form.querySelector<HTMLElement>(".com-found");
        const list = form.querySelector<HTMLElement>("#com-list");
        if (!found || !list) return;
        try {
          const ports = await api.serialPorts();
          list.innerHTML = ports.map((p) => `<option value="${esc(p.name)}">${esc(p.description)}</option>`).join("");
          found.textContent = ports.length
            ? `이 PC의 포트: ${userText(ports.map((p) => p.name + (p.description ? ` (${p.description})` : "")).join(", "))}`
            : "찾은 COM 포트가 없습니다. USB 콘솔 케이블과 드라이버를 확인하세요.";
          const host = form.querySelector<HTMLInputElement>("[name=host]")!;
          if (!host.value && ports.length === 1) {
            // Filled by the app, not typed: an untouched form stays untouched.
            const untouched = snapshot() === initial;
            host.value = ports[0].name;
            if (untouched) initial = snapshot();
          }
        } catch (err) {
          found.textContent = errorText(err);
        }
      };
      form.querySelector("[data-scan]")?.addEventListener("click", scan);
      if (serial) scan();
      // Options that change which other fields apply.
      form.querySelectorAll<HTMLSelectElement>("[data-rerender]").forEach((el) =>
        el.addEventListener("change", () => {
          collect();
          render();
        }),
      );
      // FTPS: keep the port in step with explicit (21) / implicit (990) TLS.
      form.querySelector<HTMLSelectElement>("[name='opt.ftpsMode']")?.addEventListener("change", (e) => {
        const mode = (e.target as HTMLSelectElement).value;
        const portInput = form.querySelector<HTMLInputElement>("[name=port]")!;
        const previous = defaultPort("ftps", { ftpsMode: mode === "implicit" ? "explicit" : "implicit" });
        if (Number(portInput.value) === previous) portInput.value = String(defaultPort("ftps", { ftpsMode: mode }));
        portInput.placeholder = `비우면 기본 포트 ${defaultPort("ftps", { ftpsMode: mode })}`;
      });
    };

    /** Set by collect() when the port field holds something that is not a port. */
    let badPort = false;
    /** What the form holds now (read into `s`), to tell whether anything changed. */
    const snapshot = () => {
      collect();
      return JSON.stringify(s);
    };
    let initial = "";
    const collect = () => {
      const data = new FormData(form);
      s.name = String(data.get("name") ?? "").trim();
      s.host = String(data.get("host") ?? "").trim();
      const rawPort = String(data.get("port") ?? "").trim();
      const port = Number(rawPort);
      badPort = rawPort !== "" && !(Number.isInteger(port) && port >= 1 && port <= 65535);
      s.username = String(data.get("username") ?? "").trim();
      s.credentialId = String(data.get("credentialId") ?? "") || null;
      s.folder = normalizeFolder(data.get("folder"));
      s.notes = String(data.get("notes") ?? "");
      // Start from the stored options: the form shows only some of them (the
      // TFTP tab keeps its block size here, RDP hides drive/monitor options in
      // external mode), and those must survive an edit.
      const opts: Record<string, unknown> = { ...s.options };
      form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[name^='opt.']").forEach((el) => {
        const key = el.name.slice(4);
        if (el instanceof HTMLInputElement && el.type === "checkbox") opts[key] = el.checked;
        else if (el instanceof HTMLInputElement && el.type === "number") {
          // Whole numbers within the field's own limits (the backend expects u32/u16).
          const n = Math.trunc(Number(el.value)) || 0;
          const min = el.min === "" ? -Infinity : Number(el.min);
          const max = el.max === "" ? Infinity : Number(el.max);
          opts[key] = Math.min(max, Math.max(min, n));
        } else opts[key] = el.value;
      });
      s.options = opts;
      s.port = rawPort === "" || badPort ? defaultPort(s.protocol, s.options) : port;
    };

    const hostOf = { serial: "", net: "" };
    m.root.querySelectorAll<HTMLElement>("[data-proto]").forEach((b) =>
      b.addEventListener("click", () => {
        collect();
        const next = b.dataset.proto as Protocol;
        // Swap a default port (including FTPS implicit 990) for the new protocol's default.
        if (s.port === defaultPort(s.protocol, s.options)) s.port = PROTOCOLS[next].port;
        // The proxy and the SSH gateway are not tied to the protocol (the gateway
        // is shared by RDP/VNC/Telnet): keep both across a protocol switch.
        if (next !== s.protocol) {
          const kept = proxyOptions(s.options);
          if (s.options.gateway !== undefined) kept.gateway = s.options.gateway;
          s.options = kept;
        }
        // The host field holds a COM port for serial and an address for the
        // rest: across that line each keeps its own ("COM3" stayed in a VNC
        // session's host), and switching back brings the typed one back.
        const wasSerial = s.protocol === "serial";
        if (wasSerial !== (next === "serial")) {
          hostOf[wasSerial ? "serial" : "net"] = s.host;
          s.host = hostOf[wasSerial ? "net" : "serial"];
        }
        s.protocol = next;
        render();
      }),
    );

    /** Focus a field the save check found wrong, opening its folded section first. */
    /** The field that stopped a save or check: shown (its section opened),
     * marked red until typed in, and focused. */
    const focusField = (selector: string) => {
      const el = form.querySelector<HTMLInputElement>(selector);
      el?.closest("details")?.setAttribute("open", "");
      flagField(el);
    };

    const save = async (connect: boolean) => {
      collect();
      if (badPort) {
        toast("포트는 1부터 65535 사이의 정수여야 합니다", "warn");
        focusField("[name=port]");
        return;
      }
      const proxyIssue = proxyProblem(s);
      if (proxyIssue) {
        toast(proxyIssue, "warn");
        focusField("[name='opt.proxyHost'], [name='opt.proxyLocalCommand']");
        return;
      }
      // The Wake-on-LAN MAC, checked as the backend's parse_mac reads it (12 hex
      // digits, any separators), so a typo shows now, not when waking.
      const mac = String(s.options.wolMac ?? "").trim();
      if (mac && (mac.match(/[0-9a-f]/gi) ?? []).length !== 12) {
        toast("MAC 주소가 올바르지 않습니다 (예: AA:BB:CC:DD:EE:FF)", "warn");
        focusField("[name='opt.wolMac']");
        return;
      }
      // Port forwards, checked as connecting reads them, so a typo shows now
      // instead of stopping the connection.
      const badForward = s.protocol === "ssh" ? badForwardLine(String(s.options.forwards ?? "")) : null;
      if (badForward) {
        toast(`포트 포워딩 줄의 형식이 올바르지 않습니다 (예: L 8080:localhost:80): ${userText(badForward)}`, "warn", 6000);
        focusField("[name='opt.forwards']");
        return;
      }
      const jump = s.protocol === "ssh" ? normalizeJumpHost(String(s.options.jumpHost ?? "")) : "";
      // Kept normalized: a value of spaces alone is no jump host anywhere, and an
      // ssh:// URI is written as the same hop in the form the check takes.
      if (s.protocol === "ssh" && s.options.jumpHost !== undefined) s.options.jumpHost = jump;
      if (jump && !jumpHostOk(jump)) {
        toast("점프 호스트 값이 올바르지 않습니다 (예: user@bastion:22, 여러 개는 쉼표로 구분)", "warn", 6000);
        focusField("[name='opt.jumpHost']");
        return;
      }
      if (s.protocol === "serial") {
        s.host = s.host.toUpperCase();
        s.port = null;
        s.username = "";
        s.credentialId = null;
        if (!/^COM\d{1,3}$/.test(s.host)) {
          toast("COM 포트 이름을 입력하세요 (예: COM3)", "warn");
          focusField("[name=host]");
          return;
        }
      }
      if (!s.host) {
        toast("호스트를 입력하세요", "warn");
        focusField("[name=host]");
        return;
      }
      if (unusableHost(s.host)) {
        toast("호스트 이름이 올바르지 않습니다", "warn");
        focusField("[name=host]");
        return;
      }
      // A per-session log path must pass the same runnable-extension guard as the
      // global one in Settings, so logging can't be used to write a .bat/.exe.
      if (s.options.logCustom === "session" && runnableLogName(String(s.options.logPath ?? ""))) {
        toast("로그 파일 이름에 실행되는 확장자(.bat, .exe 등)는 쓸 수 없습니다", "warn");
        focusField("[name='opt.logPath']");
        return;
      }
      if (!s.name) s.name = s.host;
      let saved = s;
      if (original) {
        // The stored record may have changed while the dialog was open (a
        // credential linked from a tab, a certificate accepted, lastUsed) or
        // been deleted: apply only what was edited here, and never revive it.
        const current = state.sessions.find((x) => x.id === original.id);
        if (!current) {
          toast("편집하는 동안 삭제된 세션이라 저장하지 않았습니다", "warn");
          m.close();
          return;
        }
        saved = applyEdits(original, s, current);
        // A gateway of other sessions this edit leaves unusable as one.
        const users = canBeGateway(current) && !canBeGateway(saved) ? gatewayUsers(saved.id) : [];
        if (users.length && !(await confirmGatewayBreak(users))) return;
      }
      await upsertSession(saved);
      result = { session: saved, connect };
      m.close();
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      save(true);
    });
    // Reachability before saving: a direct TCP connect to host:port (the network
    // tools' port check). Not for serial/TFTP (no TCP port), and not through a
    // proxy, jump host or gateway, where a direct check would mislead.
    const checkBtn = m.root.querySelector<HTMLButtonElement>("[data-check]")!;
    checkBtn.addEventListener("click", async () => {
      collect();
      if (badPort) {
        toast("포트는 1부터 65535 사이의 정수여야 합니다", "warn");
        return focusField("[name=port]");
      }
      // Said here, not by the check: it points at the empty field as Save does.
      if (!s.host && s.protocol !== "serial" && s.protocol !== "tftp") {
        toast("호스트를 입력하세요", "warn");
        return focusField("[name=host]");
      }
      checkBtn.disabled = true;
      try {
        // Beside the button, until the next check or a change of the address.
        await checkReachable(s, (kind, text) => {
          checkOut.dataset.kind = kind;
          checkOut.textContent = text;
          checkOut.title = text;
        });
      } finally {
        checkBtn.disabled = false;
      }
    });
    const checkOut = m.root.querySelector<HTMLElement>("[data-check-result]")!;
    // An answer about another address or port is no answer.
    form.addEventListener("input", (e) => {
      const name = (e.target as HTMLInputElement).name;
      if (name === "host" || name === "port" || name.startsWith("opt.proxy") || name === "opt.jumpHost") {
        checkOut.textContent = "";
        checkOut.removeAttribute("title");
        delete checkOut.dataset.kind;
      }
    });
    // "root@10.0.0.1:2222" or "ssh://host:22/" pasted into Host: spread it over
    // Host, Port and User (a filled User is kept, said with a way to replace it), as Quick connect reads it,
    // and so is a command ("ssh -p 2222 admin@host", "telnet host 2323",
    // "host 2222"). Delegated: render() redraws the fields when the protocol changes.
    form.addEventListener("change", (e) => {
      const input = e.target as HTMLInputElement;
      if (input.name !== "host" || s.protocol === "serial") return;
      // "host:1" for VNC: display 1, port 5901 (not port 1).
      const vnc = s.protocol === "vnc" ? vncTarget(input.value) : null;
      if (vnc) {
        input.value = vnc.host;
        const port = form.querySelector<HTMLInputElement>("[name=port]");
        if (port) port.value = String(vnc.port);
        if (vnc.display !== null) toast(`VNC 디스플레이 :${vnc.display} → 포트 ${vnc.port}`, "info");
        return;
      }
      const command = commandTarget(input.value);
      const raw = command?.text ?? input.value.trim();
      const t = parseTarget(raw);
      if (!t || (t.host === raw && !t.port && !t.username)) return;
      if (command?.skipped.length) toast(`명령 중 세션에 넣지 않은 부분: ${command.skipped.join(", ")}`, "info", 8000);
      input.value = t.host;
      // A scheme naming another protocol ("telnet://10.0.0.5" typed in an SSH
      // session) picks it, its default port too, as quick connect does.
      const named = schemeProtocol(raw);
      if (named && named !== s.protocol) {
        m.root.querySelector<HTMLElement>(`[data-proto="${named}"]`)?.click();
        toast(`주소에 적힌 대로 ${PROTOCOLS[named].label} 프로토콜로 바꿨습니다`, "info");
      }
      const port = form.querySelector<HTMLInputElement>("[name=port]");
      if (t.port && port) port.value = String(t.port);
      const user = form.querySelector<HTMLInputElement>("[name=username]");
      if (t.username && user && !user.value.trim()) user.value = t.username;
      // A User already filled is kept, but not in silence: the address named
      // another one ("root@" pasted over "admin"), one click puts it in.
      else if (t.username && user && user.value.trim() !== t.username) {
        const named = t.username;
        toast(`사용자 이름 칸에 적힌 이름을 그대로 두었습니다: ${user.value.trim()} (주소: ${named})`, "info", 8000, {
          label: "주소의 이름으로 바꾸기",
          run: () => {
            if (!user.isConnected) return;
            user.value = named;
            showDuplicate();
          },
        });
      }
    });
    form.addEventListener("input", (e) => {
      const name = (e.target as HTMLInputElement).name;
      if (name === "host" || name === "port" || name === "username") showDuplicate();
      if (name === "opt.forwards") {
        const preview = form.querySelector<HTMLElement>("[data-fwd-preview]");
        if (preview) preview.innerHTML = forwardPreview((e.target as HTMLTextAreaElement).value);
      }
    });
    // After the change handler above has spread a pasted "user@host:port".
    form.addEventListener("change", () => showDuplicate());
    // A choice's note under its box (see explained()).
    form.addEventListener("change", (e) => {
      const sel = e.target as HTMLSelectElement;
      if (!sel.matches("select[data-explain]")) return;
      const note = sel.parentElement?.querySelector("[data-choice-note]");
      if (note) note.textContent = sel.selectedOptions[0]?.dataset.note ?? "";
    });
    m.root.querySelector("[data-save]")!.addEventListener("click", () => save(false));
    m.root.querySelector("[data-connect]")!.addEventListener("click", () => save(true));
    render();
    // The form as first shown, read the way save reads it.
    initial = snapshot();
    setTimeout(() => {
      const wanted = focus ? form.querySelector<HTMLElement>(`[name="${CSS.escape(focus)}"]`) : null;
      wanted?.closest("details")?.setAttribute("open", "");
      (wanted ?? form.querySelector<HTMLInputElement>(s.host ? "[name=name]" : "[name=host]"))?.focus();
    }, 40);
  });
}
