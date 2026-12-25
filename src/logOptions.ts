// Terminal log settings (SecureCRT style): a file name template with
// substitutions, write mode, per-line prefix, midnight rollover and custom
// text on connect/disconnect. App-wide defaults live in Settings; a session can
// use its own (options.logCustom === "session"). The backend (termlog.rs)
// fills in the time tokens; the session tokens are filled in here.

import { pickSavePath } from "./api";
import { icon } from "./icons";
import { newSession, type Session } from "./model";
import { state } from "./store";
import { esc } from "./ui";

export type LogMode = "append" | "overwrite" | "unique";

export interface LogConfig {
  path: string;
  mode: LogMode;
  linePrefix: string;
  midnight: boolean;
  onConnect: string;
  onDisconnect: string;
  /** Start logging as soon as the session connects. */
  auto: boolean;
}

const LOG_TOKENS = ["%S 세션 이름", "%H 호스트", "%U 사용자", "%P 포트", "%Y 연", "%M 월", "%D 일", "%h 시", "%m 분", "%s 초", "%t 밀리초", "%% 기호 %"];

/** The placeholders of log names and lines, each a button that puts its code
 * at the cursor of the log field last typed in (beside it: the log settings'
 * fields, or the file name box of the "start logging" prompt). */
export function logTokens(): string {
  installTokenClicks();
  return `<div class="log-tokens"><span class="muted small">치환 문자 (누르면 커서 위치에 넣습니다):</span>${LOG_TOKENS.map(
    (t) => `<button type="button" class="log-token" data-token="${t.slice(0, 2)}">${t}</button>`,
  ).join("")}</div>`;
}
// Where the buttons put their code: the fields beside them.
const TOKEN_SCOPE = ".log-fields, form";
let lastLogField: HTMLInputElement | null = null;
let tokenClicks = false;
function installTokenClicks() {
  if (tokenClicks) return;
  tokenClicks = true;
  document.addEventListener("focusin", (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type === "text" && t.closest(TOKEN_SCOPE)?.querySelector(".log-tokens")) lastLogField = t;
  });
  // Pressing a button keeps the field focused, its cursor where it was.
  document.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).closest?.(".log-token")) e.preventDefault();
  });
  document.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest?.<HTMLElement>(".log-token");
    const scope = b?.closest(TOKEN_SCOPE);
    if (!b || !scope) return;
    const input = lastLogField && scope.contains(lastLogField) ? lastLogField : scope.querySelector<HTMLInputElement>('input:not([type]), input[type="text"]');
    if (!input) return;
    const v = input.value;
    let at = input.selectionStart ?? v.length;
    let end = input.selectionEnd ?? at;
    // All of it selected is how a dialog opens the box, not a choice to replace
    // the name: the code goes in at its end, before a ".log".
    if (v && at === 0 && end === v.length) at = end = /\.[A-Za-z0-9]{1,5}$/.exec(v)?.index ?? v.length;
    input.setRangeText(b.dataset.token!, at, end, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
}

/** A log file name Windows would run (the backend refuses those, see
 * remote.rs runs_when_opened): said when saving, not at the next connect. */
export function runnableLogName(template: string): boolean {
  const ext = template.trim().split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
  return template.includes(".") && RUNNABLE.has(ext);
}
const RUNNABLE = new Set("exe com bat cmd vbs vbe js jse wsf wsh msc ps1 psm1 hta lnk url scr msi msp pif cpl reg jar application appref-ms gadget inf scf".split(" "));

/** The log settings that apply to a session. */
export function logConfig(s: Session): LogConfig {
  const o = s.options;
  const g = state.settings;
  if (o.logCustom === "session") {
    return {
      path: String(o.logPath ?? "") || g.logTemplate,
      mode: (o.logMode as LogMode) || "append",
      linePrefix: String(o.logLinePrefix ?? ""),
      midnight: !!o.logMidnight,
      onConnect: String(o.logOnConnect ?? ""),
      onDisconnect: String(o.logOnDisconnect ?? ""),
      auto: !!o.logAuto || g.autoLog,
    };
  }
  return {
    path: g.logTemplate,
    mode: g.logMode,
    linePrefix: g.logLinePrefix,
    midnight: g.logMidnight,
    onConnect: g.logOnConnect,
    onDisconnect: g.logOnDisconnect,
    auto: g.autoLog,
  };
}

/** Fill in %S %H %U %P. In file names the values lose characters Windows
 * forbids; '%' in a value is escaped so the backend keeps it literal. */
export function fillSession(template: string, s: Session, forFileName: boolean): string {
  const clean = (v: unknown) => {
    const text = String(v ?? "");
    return (forFileName ? text.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") : text).replace(/%/g, "%%");
  };
  const values: Record<string, string> = {
    S: clean(s.name || s.host),
    H: clean(s.host),
    U: clean(s.username),
    P: clean(s.port ?? ""),
  };
  return template.replace(/%([SHUP%])/g, (_m, k: string) => (k === "%" ? "%%" : values[k]));
}

/** What the backend gets: session tokens filled, time tokens left for it. */
export function backendLogOptions(c: LogConfig, s: Session) {
  return {
    path: fillSession(c.path, s, true),
    mode: c.mode,
    linePrefix: fillSession(c.linePrefix, s, false),
    midnight: c.midnight,
    onConnect: fillSession(c.onConnect, s, false),
    onDisconnect: fillSession(c.onDisconnect, s, false),
  };
}

/** Preview of a template with every token filled in for now (as a file
 * name: characters Windows forbids in a value replaced; else as a line). */
function previewPath(template: string, s: Session, now = new Date(), forFileName = true): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const time: Record<string, string> = {
    Y: String(now.getFullYear()),
    M: two(now.getMonth() + 1),
    D: two(now.getDate()),
    h: two(now.getHours()),
    m: two(now.getMinutes()),
    s: two(now.getSeconds()),
    t: String(now.getMilliseconds()).padStart(3, "0"),
  };
  return fillSession(template, s, forFileName).replace(/%([YMDhmst%])/g, (_m, k: string) => (k === "%" ? "%" : time[k]));
}

/** The file name part as termlog.rs safe_file_name leaves it: characters
 * Windows refuses become "_", trailing blanks and dots go. */
function safeFileName(path: string): string {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1;
  const name = path.slice(cut).replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[ .]+$/, "");
  return path.slice(0, cut) + (name || "log.txt");
}

/** Where the log will be written, as the backend names it: the template filled
 * in for now, a relative one under `folder` (the default logs folder, when known). */
export function previewLogPath(template: string, s: Session, folder: string): string {
  const p = safeFileName(previewPath(template, s));
  return folder && !/^([a-z]:[\\/]|[\\/]{2})/i.test(p) ? `${folder}\\${p}` : p;
}

/** A stand-in session so Settings can preview the default template. */
const SAMPLE_SESSION: Session = { ...newSession("ssh"), name: "myserver", host: "10.0.0.5", username: "admin", port: 22 };

/** Preview the app-wide default template (Settings) with placeholder values. */
export function previewDefaultPath(template: string, folder = ""): string {
  return previewLogPath(template, SAMPLE_SESSION, folder);
}

/** A few lines as the log file reads with these settings (termlog.rs): the
 * start line, two output lines each with its prefix, the end line; filled in
 * for now and the sample session. Empty when none of the three is set. */
export function previewLogLines(c: Pick<LogConfig, "linePrefix" | "onConnect" | "onDisconnect">, now = new Date()): string {
  if (!c.linePrefix && !c.onConnect && !c.onDisconnect) return "";
  const line = (t: string) => previewPath(t, SAMPLE_SESSION, now, false);
  const prefix = line(c.linePrefix);
  const output = [`${SAMPLE_SESSION.username}@${SAMPLE_SESSION.name}:~$ hostname`, SAMPLE_SESSION.name].map((l) => prefix + l);
  return [...(c.onConnect ? [line(c.onConnect)] : []), ...output, ...(c.onDisconnect ? [line(c.onDisconnect)] : [])].join("\n");
}

/** Form fields for log settings; `name` maps a field key to its form name. */
export function logFields(c: Omit<LogConfig, "auto"> & { auto?: boolean }, name: (key: string) => string, autoLabel?: string): string {
  const modes: [LogMode, string][] = [
    ["append", "이어 쓰기 (같은 파일이 있으면 끝에 추가)"],
    ["overwrite", "덮어쓰기"],
    ["unique", "새 파일 (같은 이름이 있으면 -2, -3 …)"],
  ];
  return `<div class="log-fields">
      <label class="field"><span>로그 파일 이름</span>
        <div class="inline"><input name="${name("path")}" value="${esc(c.path)}" spellcheck="false" autocomplete="off" placeholder="%S_%Y%M%D_%h%m%s.log"/>
        <button type="button" class="btn" data-log-browse title="폴더 고르기">${icon("FolderOpen", 14)}</button></div>
        <small class="muted">상대 경로는 문서\\BananaConn\\logs 아래에 만듭니다. 예: D:\\점검\\CRT_Log\\%S (%H)_%Y%M%D.log</small></label>
      <div class="grid-2">
        <label class="field"><span>파일이 이미 있으면</span><select name="${name("mode")}">
          ${modes.map(([v, l]) => `<option value="${v}" ${v === c.mode ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        <label class="field"><span>각 줄 앞에</span><input name="${name("linePrefix")}" value="${esc(c.linePrefix)}" spellcheck="false" placeholder="예: [%h:%m:%s] "/></label>
        <label class="field"><span>기록을 시작할 때</span><input name="${name("onConnect")}" value="${esc(c.onConnect)}" spellcheck="false" placeholder="예: ===== %S 접속 %Y-%M-%D %h:%m:%s ====="/></label>
        <label class="field"><span>기록을 끝낼 때</span><input name="${name("onDisconnect")}" value="${esc(c.onDisconnect)}" spellcheck="false" placeholder="예: ===== 종료 %h:%m:%s ====="/></label>
      </div>
      <label class="check"><input type="checkbox" name="${name("midnight")}" ${c.midnight ? "checked" : ""}/> 자정이 지나면 새 파일로 이어서 기록 (파일 이름에 %D가 있어야 합니다)</label>
      <small class="key-issue" data-log-midnight-note hidden>${icon("TriangleAlert", 12)}<span>파일 이름에 %D(일)가 없어 자정이 지나도 같은 파일에 이어서 기록합니다.</span></small>
      ${autoLabel ? `<label class="check"><input type="checkbox" name="${name("auto")}" ${c.auto ? "checked" : ""}/> ${autoLabel}</label>` : ""}
      ${logTokens()}
      <div class="log-lines" data-log-lines-box hidden><span class="muted small">기록되는 내용 예시:</span><pre class="log-lines-preview" data-log-lines data-i18n-skip></pre></div>
    </div>`;
}

/** The log fields' own behaviour: the folder button, the midnight note and
 * the lines' example, kept in step with what is typed. */
export function wireLogFields(root: HTMLElement, name: (key: string) => string) {
  wireLogBrowse(root, name);
  wireLogMidnightNote(root, name);
  wireLogLines(root, name);
}

/** The example of the lines under the fields, redrawn as the prefix and the
 * start and end lines are typed (a token button types too). */
function wireLogLines(root: HTMLElement, name: (key: string) => string) {
  const box = root.querySelector<HTMLElement>("[data-log-lines-box]");
  const pre = box?.querySelector<HTMLElement>("[data-log-lines]");
  const field = (k: string) => root.querySelector<HTMLInputElement>(`[name="${name(k)}"]`);
  const inputs = [field("linePrefix"), field("onConnect"), field("onDisconnect")];
  if (!box || !pre || inputs.some((i) => !i)) return;
  const [linePrefix, onConnect, onDisconnect] = inputs as HTMLInputElement[];
  const draw = () => {
    const text = previewLogLines({ linePrefix: linePrefix.value, onConnect: onConnect.value, onDisconnect: onDisconnect.value });
    box.hidden = !text;
    pre.textContent = text;
  };
  for (const i of inputs) i!.addEventListener("input", draw);
  draw();
}

/** The midnight rollover checked with a file name that has no day in it:
 * said beside the box (the same file goes on; termlog.rs keeps it open). */
function wireLogMidnightNote(root: HTMLElement, name: (key: string) => string) {
  const path = root.querySelector<HTMLInputElement>(`[name="${name("path")}"]`);
  const box = root.querySelector<HTMLInputElement>(`[name="${name("midnight")}"]`);
  const note = root.querySelector<HTMLElement>("[data-log-midnight-note]");
  if (!path || !box || !note) return;
  // An empty name is the settings' template (as logConfig reads it).
  const sync = () => (note.hidden = !box.checked || (path.value.trim() || state.settings.logTemplate).includes("%D"));
  path.addEventListener("input", sync);
  box.addEventListener("change", sync);
  sync();
}

/** "Browse" next to the path field: keep the file name template, pick the folder. */
function wireLogBrowse(root: HTMLElement, name: (key: string) => string) {
  root.querySelectorAll<HTMLButtonElement>("[data-log-browse]").forEach((b) =>
    b.addEventListener("click", async () => {
      const input = root.querySelector<HTMLInputElement>(`[name="${name("path")}"]`)!;
      const current = input.value.trim() || state.settings.logTemplate;
      const fileName = current.split(/[\\/]/).pop() || "%S_%Y%M%D_%h%m%s.log";
      const picked = await pickSavePath(fileName.replace(/%/g, "_"), [{ name: "로그", extensions: ["log", "txt"] }]);
      if (!picked) return;
      // The dialog cannot keep %-tokens in a name: keep the folder it chose
      // with the template's own file name.
      const folder = picked.replace(/[\\/][^\\/]*$/, "");
      input.value = `${folder}\\${fileName}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }),
  );
}
