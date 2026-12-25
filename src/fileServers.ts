// Built-in TFTP and HTTP servers (backend: fileservers.rs). Same look as the
// FTP server dialog: share a folder, see addresses and an activity log.

import { api, on, pickFolder, revealInExplorer, type FileServerKind, type FileServerStatus } from "./api";
import { writeClipboard } from "./clipboard";
import { isPublicAddress, logRenderer, type LogEntry } from "./ftpServer";
import { icon } from "./icons";
import { errorText, esc, flagField, modal, toast } from "./ui";
import { userText } from "./i18n";
import { saveLocal } from "./store";

const LOG_MAX = 300;
let logSeq = 0;

const INFO: Record<FileServerKind, { title: string; icon: string; port: number; hint: string }> = {
  tftp: {
    title: "TFTP 서버",
    icon: "Upload",
    port: 69,
    hint: "스위치·라우터 같은 네트워크 장비의 설정 백업이나 펌웨어 올리기에 씁니다. 인증이 없으므로 필요할 때만 켜세요.",
  },
  http: {
    title: "HTTP 서버",
    icon: "Globe",
    port: 8000,
    hint: "웹 브라우저로 폴더의 파일을 내려받게 합니다(읽기 전용). 다른 PC에 공개할 때는 사용자 이름과 비밀번호를 정하세요.",
  },
};

const status: Partial<Record<FileServerKind, FileServerStatus>> = {};
const logs: Record<FileServerKind, LogEntry[]> = { tftp: [], http: [] };
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

export const fileServers = {
  status: (k: FileServerKind) => status[k] ?? null,
  onChange(f: () => void) {
    listeners.add(f);
    return () => listeners.delete(f);
  },
};

const KIND_TEXT: Record<string, [string, string]> = {
  started: ["Play", "서버 시작"],
  stopped: ["Square", "서버 중지"],
  download: ["Download", "다운로드"],
  upload: ["Upload", "업로드"],
  denied: ["ShieldAlert", "거부"],
  error: ["TriangleAlert", "오류"],
};

const now = () => {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
};

export async function initFileServers() {
  await on<{ server: string; kind: string; user: string; detail: string; kept?: string | null }>("file-server-event", (e) => {
    const kind = e.server as FileServerKind;
    if (!logs[kind]) return;
    // A file a device sent (a configuration backup over TFTP): where it was
    // saved, under the folder the server shares ("name (123 bytes)").
    const root = status[kind]?.root;
    const file = e.kind === "upload" && root ? /^(.+) \(\d+ bytes\)$/.exec(e.detail)?.[1] : undefined;
    const saved = file ? `${root!.replace(/[\\/]+$/, "")}\\${file.replace(/^[\\/]+/, "").replace(/\//g, "\\")}` : undefined;
    // The file it replaced, kept beside it under a name of its own (a plain
    // name, in the same folder): "compare with the earlier file".
    const kept = saved && e.kept && !/[\\/]/.test(e.kept) ? `${saved.slice(0, saved.lastIndexOf("\\") + 1)}${e.kept}` : undefined;
    logs[kind].push({ seq: ++logSeq, at: now(), kind: e.kind, user: e.user, detail: e.detail, ...(saved ? { saved } : {}), ...(kept ? { kept } : {}) });
    if (logs[kind].length > LOG_MAX) logs[kind].splice(0, logs[kind].length - LOG_MAX);
    if (e.kind === "started" || e.kind === "stopped") refreshStatus();
    else notify();
  });
  await refreshStatus();
}

/** Re-read which servers run: the backend owns that state. */
async function refreshStatus() {
  const list = await api.fileServerStatus().catch(() => null);
  if (!list) return;
  for (const k of Object.keys(INFO) as FileServerKind[]) delete status[k];
  for (const s of list) status[s.kind] = s;
  notify();
}

/** For the TFTP server on its own port (69) and this PC's network address:
 * the Cisco IOS commands a device runs to use it, the address filled in, to
 * copy (never typed into a terminal from here). Backing a device's
 * configuration up to this PC needs the server to take uploads. */
function deviceCommands(s: FileServerStatus, username: string): string {
  if (s.kind === "http") return httpCommands(s, username);
  if (s.kind !== "tftp" || s.port !== 69) return "";
  const ip = s.addresses.map((a) => /^tftp:\/\/(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(a)?.[1]).find((a) => a && a !== "127.0.0.1");
  if (!ip) return "";
  const noUpload = s.readOnly ? "읽기 전용이라 받을 수 없음 · 읽기/쓰기로 다시 시작" : "";
  // [command, what it does, why it cannot work now, the system it is for].
  // Huawei VRP and H3C Comware take the same user-view command,
  // "tftp server { get | put } file".
  const rows: [string, string, string, string][] = [
    [`copy running-config tftp://${ip}/router-confg`, "장비 설정을 이 PC로 백업", noUpload, "Cisco IOS"],
    [`copy tftp://${ip}/FILE flash:`, "이 PC의 파일을 장비로 (FILE을 파일 이름으로)", "", "Cisco IOS"],
    [`tftp ${ip} put FILE`, "장비의 파일을 이 PC로 (FILE을 파일 이름으로)", noUpload, "Huawei · H3C"],
    [`tftp ${ip} get FILE`, "이 PC의 파일을 장비로 (FILE을 파일 이름으로)", "", "Huawei · H3C"],
  ];
  return commandList(rows, "장비용 명령", "장비에서 쓸 명령 (눌러서 복사)");
}

/** For the HTTP server reachable from other PCs: the commands that fetch a
 * file from it on a device or another PC, this PC's address and port filled
 * in (and the user, when it asks for one: the password is left for the
 * command to ask, or as PASSWORD to put in, as it is not kept). In
 * PowerShell 5.1 "curl" is Invoke-WebRequest: Windows gets curl.exe. */
function httpCommands(s: FileServerStatus, username: string): string {
  const ip = s.addresses.map((a) => /^http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(a)?.[1]).find((a) => a && a !== "127.0.0.1");
  if (!ip) return "";
  const host = `${ip}:${s.port}`;
  const user = s.auth ? (username && !/[:@/\s"']/.test(username) ? username : "USER") : "";
  const curl = user ? `-u ${user} ` : "";
  const rows: [string, string, string, string][] = [
    [`copy http://${user ? `${user}:PASSWORD@` : ""}${host}/FILE flash:`, user ? "이 PC의 파일을 장비로 (PASSWORD와 FILE을 바꿔서)" : "이 PC의 파일을 장비로 (FILE을 파일 이름으로)", "", "Cisco IOS"],
    [`curl ${curl}-O http://${host}/FILE`, "이 PC의 파일을 내려받기 (FILE을 파일 이름으로)", "", "Linux"],
    [`curl.exe ${curl}-O http://${host}/FILE`, "이 PC의 파일을 내려받기 (FILE을 파일 이름으로)", "", "Windows"],
  ];
  return commandList(rows, "내려받는 명령", "다른 장비·PC에서 쓸 명령 (눌러서 복사)");
}

/** Folded until wanted: the running server's window stays its height. Each
 * command on one line with the system it is for, what it does in its
 * tooltip; a reason it cannot work (a read-only server) beside it. */
export function commandList(rows: [string, string, string, string][], label: string, tip: string): string {
  return `<details class="tftp-cmds"><summary class="muted small" title="${esc(tip)}">${icon("SquareTerminal", 13)}<span>${esc(label)}</span></summary>${rows
    .map(
      ([cmd, what, note, system]) =>
        `<button type="button" class="ftpd-addr" data-cmd="${esc(cmd)}" title="${esc(what)}">${icon("Copy", 13)}<code data-i18n-skip>${esc(cmd)}</code><span class="muted small" data-i18n-skip>${esc(system)}</span>${
          note ? `<span class="danger-text small">${esc(note)}</span>` : ""
        }</button>`,
    )
    .join("")}</details>`;
}

export function fileServerBadges(): string {
  return (Object.keys(INFO) as FileServerKind[])
    .filter((k) => status[k])
    .map((k) => `<button class="sb-server" data-file-server="${k}" title="${esc(status[k]!.addresses.join("\n"))}">${icon(INFO[k].icon, 13)}${k.toUpperCase()} :${status[k]!.port}</button>`)
    .join("");
}

type Prefs = { root: string; port: number; lan: boolean; readOnly: boolean; keepPrevious: boolean; username: string };

function loadPrefs(kind: FileServerKind): Prefs {
  const d: Prefs = { root: "", port: INFO[kind].port, lan: kind === "tftp", readOnly: true, keepPrevious: false, username: "" };
  try {
    return { ...d, ...JSON.parse(localStorage.getItem(`bx.${kind}Server`) ?? "{}") };
  } catch {
    return d;
  }
}

/** A device's upload against the file it replaced (kept beside it), line by
 * line; read one after the other, not a binary (a firmware image). Either
 * may have been moved or replaced since: said as the read fails. */
async function compareKept(kept: string, now: string) {
  try {
    const a = await api.readTextFile(kept);
    if (a.includes("\0")) return void toast("텍스트 파일이 아닙니다", "warn");
    const b = await api.readTextFile(now);
    if (b.includes("\0")) return void toast("텍스트 파일이 아닙니다", "warn");
    const name = (p: string) => p.slice(p.lastIndexOf("\\") + 1);
    const d = await import("./diffView");
    d.openDiff({ title: name(kept), text: a }, { title: name(now), text: b });
  } catch (err) {
    toast(errorText(err), "error", 6000);
  }
}

export function openFileServer(kind: FileServerKind) {
  const info = INFO[kind];
  const p = loadPrefs(kind);
  const m = modal({
    title: info.title,
    icon: info.icon,
    width: 620,
    body: `<div class="ftpd">
        <div class="ftpd-state"></div>
        <p class="muted small">${esc(info.hint)}</p>
        <form class="form ftpd-form" autocomplete="off">
          <label class="field"><span>공유할 폴더</span>
            <div class="inline"><input name="root" spellcheck="false" placeholder="${kind === "tftp" ? "예: D:\\tftp" : "예: D:\\공유"}" value="${esc(p.root)}"/>
            <button type="button" class="btn" data-pick>${icon("FolderOpen", 14)}찾아보기</button></div></label>
          <div class="grid-2">
            <label class="field"><span>포트</span><input name="port" type="number" min="1" max="65535" value="${p.port}"/></label>
            ${kind === "http" ? `<label class="field"><span>사용자 이름 (선택)</span><input name="username" spellcheck="false" value="${esc(p.username)}"/></label>` : "<span></span>"}
          </div>
          ${kind === "http" ? `<label class="field"><span>비밀번호 <small class="muted">· 4자 이상, 비우면 인증 없이 공개, 저장하지 않습니다</small></span><input name="password" type="password" autocomplete="new-password"/></label>` : ""}
          <div class="check-grid">
            ${
              kind === "tftp"
                ? `<label class="check block"><input type="checkbox" name="readOnly" ${p.readOnly ? "checked" : ""}/>
                     <span><b>읽기 전용</b><small>끄면 장비가 이 폴더로 파일을 올릴 수 있습니다(설정 백업).</small></span></label>
                   <label class="check block"><input type="checkbox" name="keepPrevious" ${p.keepPrevious ? "checked" : ""}/>
                     <span><b>같은 이름이면 이전 파일 보관</b><small>장비가 같은 이름으로 다시 올리면 있던 파일을 이름 뒤에 날짜·시각을 붙여 남기고, 기록에서 둘을 비교할 수 있습니다.</small></span></label>`
                : ""
            }
            <label class="check block"><input type="checkbox" name="lan" ${p.lan ? "checked" : ""}/>
              <span><b>다른 PC·장비에서 접속 허용</b><small>끄면 이 PC(127.0.0.1)에서만 접속할 수 있습니다.</small></span></label>
          </div>
        </form>
        <section class="ftpd-log-box">
          <header><b>${icon("ScrollText", 14)}활동 기록</b><button type="button" class="btn btn-sm" data-clear>${icon("Eraser", 13)}지우기</button></header>
          <div class="ftpd-log" role="log"></div>
        </section>
      </div>`,
    footer: `<button class="btn" data-close>닫기</button><button class="btn btn-primary" data-toggle></button>`,
    onClose: () => off(),
  });
  const form = m.root.querySelector<HTMLFormElement>(".ftpd-form")!;
  const field = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`);
  const stateBox = m.root.querySelector<HTMLElement>(".ftpd-state")!;
  const logBox = m.root.querySelector<HTMLElement>(".ftpd-log")!;
  const toggle = m.root.querySelector<HTMLButtonElement>("[data-toggle]")!;
  let busy = false;

  // Keeping the previous file is about uploads: with read-only on, nothing is
  // uploaded (the server ignores it then), so it is greyed out and says why.
  const syncKeep = () => {
    const kp = field("keepPrevious");
    if (!kp) return;
    const ro = field("readOnly")!.checked;
    kp.disabled = !!status[kind] || busy || ro;
    kp.closest("label")!.title = ro && !status[kind] ? "읽기 전용을 끄면 쓸 수 있습니다" : "";
  };
  field("readOnly")?.addEventListener("change", syncKeep);

  // Every log event calls render(): the state box and controls are touched
  // only when what they show changed, and only new log rows are added.
  const renderLog = logRenderer(logBox, KIND_TEXT, `<p class="muted ftpd-empty">아직 기록이 없습니다.</p>`, LOG_MAX);
  // A received file, shown where it was saved.
  logBox.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-reveal]");
    if (b?.dataset.reveal) revealInExplorer(b.dataset.reveal).catch((err) => toast(errorText(err), "error"));
    // Or its SHA-256/SHA-512: a device's backup or image checked where it arrived.
    const hash = (e.target as HTMLElement).closest<HTMLElement>("[data-hash]")?.dataset.hash;
    if (hash) void import("./fileHash").then((f) => f.openSavedFileHash(hash));
    // Or the file it replaced, kept beside it: what the device's backup changed.
    const kept = (e.target as HTMLElement).closest<HTMLElement>("[data-kept]");
    if (kept?.dataset.kept && kept.dataset.now) void compareKept(kept.dataset.kept, kept.dataset.now);
  });
  let drawnControls = "";
  let drawnState = "";
  stateBox.addEventListener("click", async (e) => {
    const cmd = (e.target as HTMLElement).closest<HTMLElement>("[data-cmd]");
    if (cmd) {
      await writeClipboard(cmd.dataset.cmd!);
      return void toast("명령을 복사했습니다", "success", 1600);
    }
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-addr]");
    if (!b) return;
    await writeClipboard(b.dataset.addr!);
    toast("주소를 복사했습니다", "success", 1600);
  });
  function render() {
    const s = status[kind];
    const controls = `${!!s}|${busy}`;
    if (controls !== drawnControls) {
      drawnControls = controls;
      form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button").forEach((el) => (el.disabled = !!s || busy));
      syncKeep();
      // Greyed out with no word why: said over the fields.
      form.title = s ? "서버가 실행 중이라 설정을 바꿀 수 없습니다. 바꾸려면 먼저 서버를 중지하세요" : "";
      toggle.disabled = busy;
      toggle.className = `btn ${s ? "btn-danger" : "btn-primary"}`;
      toggle.innerHTML = s ? `${icon("Square", 14)}서버 중지` : `${icon("Play", 14)}서버 시작`;
    }
    const html = s
      ? `<div class="ftpd-on"><span class="sb-dot connected"></span><b>실행 중</b>
           <span class="muted">${esc(userText(s.root))} · ${s.readOnly ? "읽기 전용" : "읽기/쓰기"}${s.keepPrevious ? " · 이전 파일 보관" : ""}${s.auth ? " · 인증 사용" : ""}</span></div>
         <div class="ftpd-addrs">${s.addresses
           .map((a) => `<button type="button" class="ftpd-addr" data-addr="${esc(a)}" title="주소 복사">${icon("Copy", 13)}<code>${esc(a)}</code></button>`)
           .join("")}${deviceCommands(s, field("username")?.value.trim() ?? "")}</div>
         ${s.addresses.some((a) => isPublicAddress(a.replace(/^\w+:/, "ftp:"))) ?`<p class="ftpd-public">${icon("ShieldAlert", 14)}이 PC는 공인 IP를 쓰고 있어 방화벽이 허용하면 인터넷에서 접속을 시도할 수 있습니다.</p>` : ""}`
      : `<div class="ftpd-off"><span class="sb-dot idle"></span><b>중지됨</b><span class="muted">${field("root")?.value.trim() ? "설정을 확인하고 서버 시작을 누르세요." : "폴더를 고르고 서버를 시작하세요."}</span></div>`;
    if (html !== drawnState) {
      drawnState = html;
      stateBox.innerHTML = html;
    }
    renderLog(logs[kind]);
  }
  const off = fileServers.onChange(render);

  m.root.querySelector("[data-pick]")!.addEventListener("click", async () => {
    const dir = await pickFolder("공유할 폴더 선택", field("root")!.value || undefined);
    if (!dir) return;
    field("root")!.value = dir;
    // As if typed: a red mark from starting with no folder goes with it.
    field("root")!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  m.root.querySelector("[data-clear]")!.addEventListener("click", () => {
    logs[kind].length = 0;
    render();
  });
  form.addEventListener("submit", (e) => e.preventDefault());
  // The stopped state's hint follows the folder field (cheap: drawn only when it changed).
  field("root")?.addEventListener("input", () => render());

  toggle.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    render();
    // The field to fix when a value stops the start (marked once the form is enabled again).
    let bad: HTMLInputElement | null = null;
    try {
      if (status[kind]) {
        const active = await api.fileServerActive(kind).catch(() => 0);
        if (active) toast(`진행 중이던 전송 ${active}건이 끊어집니다`, "warn");
        await api.fileServerStop(kind);
        delete status[kind];
      } else {
        const port = Number(field("port")!.value);
        const root = field("root")!.value.trim();
        if (!root) {
          bad = field("root");
          throw new Error("공유할 폴더를 고르세요");
        }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          bad = field("port");
          throw new Error("포트는 1~65535 사이여야 합니다");
        }
        const cfg = {
          kind,
          root,
          port,
          lan: field("lan")!.checked,
          readOnly: field("readOnly")?.checked ?? true,
          keepPrevious: field("keepPrevious")?.checked ?? false,
          username: field("username")?.value.trim() ?? "",
          password: field("password")?.value ?? "",
        };
        // The server refuses a user name without a password (or the other way
        // round) with this same message: the field to fill is pointed at here.
        // Its length is counted in UTF-8 bytes, as the server counts it.
        if (kind === "http" && (cfg.username || cfg.password) && (!cfg.username || new TextEncoder().encode(cfg.password).length < 4)) {
          bad = field(cfg.username ? "password" : "username");
          throw new Error("사용자 이름과 4자 이상의 비밀번호를 함께 정하세요(인증을 쓰지 않으려면 둘 다 비우세요)");
        }
        if (kind === "http" && cfg.lan && !cfg.username)
          toast("인증 없이 다른 PC에 공개합니다. 폴더의 모든 파일을 누구나 내려받을 수 있습니다.", "warn", 6000);
        const { password: _pw, ...prefs } = cfg;
        // Not saved (storage full): said once; the server starts all the same.
        saveLocal(`bx.${kind}Server`, JSON.stringify(prefs));
        status[kind] = await api.fileServerStart(cfg);
        toast(`${info.title}를 시작했습니다 (${status[kind]!.addresses[0]})`, "success");
      }
    } catch (err) {
      toast(errorText(err), "error", 6000);
    } finally {
      busy = false;
      notify();
    }
    flagField(bad);
  });
  render();
}
