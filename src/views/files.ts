// Dual-pane file browser for SFTP and FTP sessions: local disk on the left,
// remote server on the right, with a transfer queue at the bottom.

import { api, on, openWithDefaultApp, revealInExplorer, type FileEntry, type TransferProgress } from "../api";
import { lacksExecute, modeOf, SCRIPT_NAME, withExecute } from "../remotePerm";
import { proxyOf } from "../proxy";
import { writeClipboard } from "../clipboard";
import { icon } from "../icons";
import { actionFor, keyHint, withKey } from "../keymap";
import { defaultPort, DRAG_FROM_THIS_APP, endpoint, endpointParts, PROTOCOLS, REMOTE_PATHS_DRAG, type Session } from "../model";
import { natural } from "../sessionOrder";
import { patchSession, reloadCredentials, saveLocal, state as store, takeSavedSession } from "../store";
import { forgetHostKey } from "../hostKeys";
import { canOsNotify, choiceDialog, filterClear, ensureNotifyPermission, confirmDialog, contextMenu, errorText, esc, formatBytes, formatDate, h, markTerms, matchesTerms, modal, osNotify, promptDialog, requestAttention, searchTerms, timestamp, toast, setPressed, type MenuItem, viewEndpointHtml } from "../ui";
import { shellQuote } from "../shellQuote";
import { archiveCommands } from "../archiveCommands";
import { STATE_TEXT, type StatusInfo, type View, type ViewState, type Workspace } from "../workspace";
import type { EditorHost, EditorView } from "./editor";
import { onLanguageApplied, tr, userText } from "../i18n";
import { hasPendingDiff, openDiff, pendingTitle, takeForDiff, type DiffSide } from "../diffView";

/** The file last taken for a comparison (Pane.fileKey), to tell it from another of the same name. */
let takenKey: string | null = null;
import { notesButton } from "../sessionNotes";
import { installFor, statusUnitOf, unitReloadFor } from "../shebang";
import { fileTabName, fileTabServer } from "../transfer";
import { askGrep, GREP_PUT } from "../grepPrompt";
import { grepUnsupported } from "../grepCommand";

type Side = "local" | "remote";
type ConnectExtra = { password?: string; trustedFingerprint?: string; allowInvalidCert?: boolean; trustedCert?: string };
type SortKey = "name" | "size" | "modified";

interface Job {
  id: string;
  direction: "download" | "upload";
  name: string;
  src: string;
  dest: string;
  isDir: boolean;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  done: number;
  total: number;
  filesDone: number;
  skipped?: number;
  error?: string;
  /** Interrupted by a reconnect: run again on the new connection. */
  requeue?: boolean;
  /** The speed while running (bytes per second, a moving average over
   * half-second steps; 0 until the first step) and the step's start. */
  rate?: number;
  rateAt?: number;
  rateDone?: number;
  /** When its last progress came (or it started). */
  seenAt?: number;
  /** When its (last) run started and when it finished: the time it took. */
  startedAt?: number;
  finishedAt?: number;
  el: HTMLElement;
}

/** An archive's menu items (archiveCommands): its listing and its unpacking
 * beside it, each put on the SSH terminal's input line by `offer`. */
function archiveItems(path: string, kind: string | undefined, offer: (command: string, said: string) => void): MenuItem[] {
  const c = archiveCommands(path, kind);
  if (!c) return [];
  return [
    { label: "압축 파일 내용 보기", icon: "FileSearch", hint: c.tool, action: () => offer(c.list, "터미널에 내용 보기 명령을 넣었습니다. Enter를 눌러 실행하세요") },
    {
      label: "같은 폴더에 압축 풀기",
      icon: "FolderOpen",
      hint: c.tool,
      action: () =>
        offer(
          c.extract,
          c.tool === "tar"
            ? "터미널에 압축 풀기 명령을 넣었습니다. Enter를 누르면 같은 폴더에 풉니다 (이미 있는 파일은 바꾸지 않습니다)"
            : "터미널에 압축 풀기 명령을 넣었습니다. Enter를 누르면 같은 폴더에 풉니다 (이미 있는 파일은 바꿀지 묻습니다)",
        ),
    },
  ];
}

/** No progress for this long: the speed and time left give way to how long it has been still. */
const STALL_MS = 5000;

/** A Unix server's kernel views, passed over by a folder walk met on its way (walkSkips). */
const PSEUDO_FS = new Set(["/proc", "/sys", "/dev"]);
const stalledFor = (j: Job) => (j.seenAt === undefined ? 0 : Date.now() - j.seenAt);

/** The time left at `rate` bytes per second: "0:42", "1:05:00". */
function timeLeft(bytes: number, rate: number): string {
  const s = Math.max(0, Math.ceil(bytes / rate));
  const mmss = `${Math.floor((s % 3600) / 60)}:${String(s % 60).padStart(2, "0")}`;
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mmss.padStart(5, "0")}` : mmss;
}

/** What a finished transfer took: " · 0:42 · 38.2 MB/s" (the time, and the
 * average speed over it), or "" for one done within a second or of no size. */
function doneTook(j: Job): string {
  if (j.startedAt === undefined || j.finishedAt === undefined) return "";
  const ms = j.finishedAt - j.startedAt;
  const bytes = j.total || j.done;
  if (ms < 1000 || !bytes) return "";
  // The time it took to the nearest second (timeLeft rounds up, as a time to wait should).
  return ` · ${timeLeft(Math.round(ms / 1000), 1)} · ${formatBytes(Math.round((bytes / ms) * 1000))}/s`;
}

/** A progress report for a running job: its speed brought up to date. */
function measure(j: Job, done: number) {
  const now = Date.now();
  const stalled = stalledFor(j) >= STALL_MS;
  j.seenAt = now;
  // Started (again: a reconnect runs it from the start), or moving again
  // after standing still: measured afresh, or the still time would hold the
  // speed down long after it is going at full speed again.
  if (j.rateAt === undefined || j.rateDone === undefined || done < j.rateDone || stalled) {
    j.rate = 0;
    j.rateAt = now;
    j.rateDone = done;
    return;
  }
  const dt = now - j.rateAt;
  if (dt < 500) return;
  const step = ((done - j.rateDone) / dt) * 1000;
  j.rate = j.rate ? j.rate * 0.7 + step * 0.3 : step;
  j.rateAt = now;
  j.rateDone = done;
}

/** Same rule as the backend's local_component: one safe Windows path component. */
function isSafeLocalName(name: string): boolean {
  if (!name || name === "." || name === ".." || /[\\/:<>"|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) return false;
  const stem = name.split(".")[0].trimEnd().toUpperCase();
  // Every Windows device name the backend (local_component) rejects: COM0/LPT0
  // and the superscripts ¹²³, and the console streams CONIN$/CONOUT$.
  return !/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/.test(stem);
}

/** Bookmarked remote folders, per server ("sftp://user@host:port", FTP and
 * FTPS as "ftp://…"): a saved session, a quick connection and the SFTP pane
 * of an SSH tab to the same server share them. Kept on this PC. */
const BOOKMARKS = "bx.folderBookmarks";
const MAX_BOOKMARKS = 30;
/** This PC's own bookmarked folders, under the same key: one list for every server. */
const LOCAL_BOOKMARKS = "local";

function bookmarkMap(): Record<string, string[]> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(BOOKMARKS) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    // Only lists of paths survive a damaged or hand-edited entry.
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []]),
    );
  } catch {
    return {};
  }
}

function folderBookmarks(server: string): string[] {
  return bookmarkMap()[server] ?? [];
}

function saveFolderBookmarks(server: string, paths: string[]) {
  const all = bookmarkMap();
  if (paths.length) all[server] = paths.slice(0, MAX_BOOKMARKS);
  else delete all[server];
  try {
    localStorage.setItem(BOOKMARKS, JSON.stringify(all));
  } catch {
    toast("즐겨찾기를 저장하지 못했습니다", "error");
  }
}

/** Server files opened in the built-in editor lately, per server (the same
 * key as BOOKMARKS), the latest first: offered under the bookmark button to
 * open again (the same configuration file, visit after visit). Kept on this PC. */
const RECENT_EDITS = "bx.recentEdits";
const MAX_RECENT_EDITS = 10;

function recentEditMap(): Record<string, string[]> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_EDITS) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, Array.isArray(v) ? v.filter((p): p is string => typeof p === "string") : []]),
    );
  } catch {
    return {};
  }
}

function recentEdits(server: string): string[] {
  return recentEditMap()[server] ?? [];
}

/** `path` read in the editor (put first), or not readable there (gone,
 * refused: `drop`, taken off the list). */
function noteRecentEdit(server: string, path: string, drop = false) {
  const all = recentEditMap();
  const rest = (all[server] ?? []).filter((p) => p !== path);
  all[server] = (drop ? rest : [path, ...rest]).slice(0, MAX_RECENT_EDITS);
  if (!all[server].length) delete all[server];
  try {
    localStorage.setItem(RECENT_EDITS, JSON.stringify(all));
  } catch {
    // A convenience only: storage full or blocked.
  }
}

/** A remote file opened in a local app, watched for saves. */
interface EditWatch {
  remote: string;
  local: string;
  name: string;
  /** Last uploaded (or downloaded) modification time. */
  mtime: number;
  /** A newer mtime seen once, uploaded when it is seen again unchanged. */
  pending: number;
  /** The poll's upload in flight; stopping waits for it before releasing the temp file. */
  upload: Promise<void> | null;
  /** "Stop watching" is in progress (dialog open or final upload): the poll keeps out. */
  stopping: boolean;
  /** mtime whose upload last failed (0 = none), on the connection `failedOn`:
   * told once and not sent again on its own (a new save, "다시 시도" or a
   * reconnect sends it). */
  failedAt: number;
  failedOn: string;
}

/** Folders with more entries than this draw only the rows in view (see drawWindow). */
const VIRTUAL_MIN = 300;
/** .file-row height in px, and rows drawn above and below the view. */
const ROW_H = 28;
const MARGIN = 45;
const jobs = new Map<string, { job: Job; view: FilesView }>();
/** The app's taskbar button shows the transfers of every file tab as one bar
 * (seen with the window minimized): their bytes so far out of their sizes;
 * moving without a size; paused (yellow) while all of them stand still; gone
 * when none runs. Worked out a moment after a change and sent only when it
 * differs, at most four times a second. */
// None at first: main clears a bar a reloaded page left behind as it starts.
let taskbarSent = "none";
let taskbarTimer = 0;
function updateTaskbar() {
  if (taskbarTimer) return;
  taskbarTimer = window.setTimeout(() => {
    taskbarTimer = 0;
    const running = [...jobs.values()].map((e) => e.job).filter((j) => j.status === "running");
    const sized = running.filter((j) => j.total > 0);
    const total = sized.reduce((n, j) => n + j.total, 0);
    const done = sized.reduce((n, j) => n + Math.min(j.done, j.total), 0);
    const still = running.length > 0 && running.every((j) => stalledFor(j) >= STALL_MS);
    const status = !running.length ? "none" : still ? "paused" : sized.length === running.length ? "normal" : "indeterminate";
    const progress = total ? Math.floor((done / total) * 100) : 0;
    const key = `${status}:${status === "none" ? 0 : progress}`;
    if (key === taskbarSent) return;
    taskbarSent = key;
    import("@tauri-apps/api/window")
      .then(({ getCurrentWindow, ProgressBarStatus }) => {
        const s = { none: ProgressBarStatus.None, normal: ProgressBarStatus.Normal, paused: ProgressBarStatus.Paused, indeterminate: ProgressBarStatus.Indeterminate }[status];
        return getCurrentWindow().setProgressBar(status === "none" ? { status: s } : { status: s, progress });
      })
      .catch(() => {});
  }, 250);
}
let progressRouted = false;
function routeProgress() {
  if (progressRouted) return;
  progressRouted = true;
  on<TransferProgress>("transfer-progress", (p) => {
    const entry = jobs.get(p.transferId);
    // Only a running job: a report the cancelled run of a requeued one sent
    // late would put its old progress back on it.
    if (!entry || entry.job.status !== "running") return;
    measure(entry.job, p.done);
    Object.assign(entry.job, { done: p.done, total: p.total, filesDone: p.filesDone });
    entry.view.renderJob(entry.job);
  });
}

/** The pane's footer under a filter: the matches, their files' size, and the folder's count. */
function filteredFoot(vis: FileEntry[], all: number): string {
  const size = vis.reduce((n, e) => (e.isDir ? n : n + e.size), 0);
  return `필터에 맞는 항목 ${vis.length}개${vis.some((e) => !e.isDir) ? ` · ${formatBytes(size)}` : ""} · 전체 ${all}개`;
}

class Pane {
  el: HTMLElement;
  path = "";
  entries: FileEntry[] = [];
  selected = new Set<string>();
  private anchor: string | null = null;
  /** The row the arrow keys move from (the last one clicked or moved to). */
  private cursor: string | null = null;
  private sortKey: SortKey = "name";
  private sortDir = 1;
  private listEl: HTMLElement;
  /** Redraws the visible rows when the list is resized; ended by dispose(). */
  private resizer: ResizeObserver;
  private redrawQueued = false;
  private pathInput: HTMLInputElement;
  private filterInput: HTMLInputElement;
  private filter = "";
  /** The filter's words, as the rows were last picked by them (marked in the names). */
  private filterTerms: string[] = [];
  /** Each load gets a number; only the latest one updates the pane. */
  private loadSeq = 0;
  /** Folder of the newest load request (null once it has finished). */
  private requested: string | null = null;
  private pendingLoads = 0;
  /** Shared by all panes; remembered between sessions. */
  static showHidden = localStorage.getItem("bx.showHidden") === "1";

  constructor(
    readonly side: Side,
    private owner: FilesView,
  ) {
    const remote = side === "remote";
    this.el = h(
      "section",
      { class: `pane pane-${side}`, tabindex: "0" },
      `<header class="pane-head">
         <span class="pane-title">${icon(remote ? "Server" : "HardDrive", 15)}${remote ? "원격 서버" : "내 PC"}</span>
         <div class="pane-tools">
           <button class="tool" data-p="back" title="${esc(withKey("이전 폴더로", "files.back"))}" disabled>${icon("ArrowLeft", 15)}</button>
           <button class="tool" data-p="forward" title="${esc(withKey("다음 폴더로", "files.forward"))}" disabled>${icon("ArrowRight", 15)}</button>
           <button class="tool" data-p="up" title="${esc(withKey("상위 폴더", "files.parent"))}">${icon("ArrowUp", 15)}</button>
           <button class="tool" data-p="home" title="홈 폴더">${icon("House", 15)}</button>
           <button class="tool" data-p="refresh" title="${esc(withKey("새로 고침", "files.refresh"))}">${icon("RefreshCw", 15)}</button>
           <button class="tool" data-p="mkdir" title="새 폴더">${icon("FolderPlus", 15)}</button>
           <button class="btn btn-sm btn-accent" data-p="send" title="${remote ? "선택한 항목을 내 PC로 내려받기" : "선택한 항목을 서버로 올리기"}">
             ${remote ? `${icon("Download", 14)}<span class="btn-label">다운로드</span>` : `<span class="btn-label">업로드</span>${icon("Upload", 14)}`}
           </button>
         </div>
       </header>
       <div class="pane-path">
         <input class="path-input" spellcheck="false" title="경로를 입력하고 Enter를 누르면 그 폴더로 이동합니다 · Esc: 원래 경로로" />
         <label class="pane-filter" title="이름으로 거르기">${icon("Search", 13)}<input placeholder="필터" spellcheck="false" />${filterClear()}</label>
         <button class="tool" data-p="hidden" title="${remote ? "숨김 파일(.으로 시작) 표시" : "숨김 파일(Windows 숨김 속성 또는 .으로 시작) 표시"}">${icon("Eye", 15)}</button>
         <button class="tool" data-p="bookmarks" title="즐겨찾는 폴더">${icon("Star", 15)}</button>
       </div>
       <div class="file-head" style="--cols:${remote ? "var(--cols-remote)" : "var(--cols-local)"}">
         <button data-sort="name" title="누르면 이 열로 정렬 (다시 누르면 반대 순서)">이름</button><button data-sort="size" title="누르면 이 열로 정렬 (다시 누르면 반대 순서)">크기</button>
         <button data-sort="modified" title="누르면 이 열로 정렬 (다시 누르면 반대 순서)">수정한 날짜</button>${remote ? "<span>권한</span>" : ""}
       </div>
       <div class="file-list" style="--cols:${remote ? "var(--cols-remote)" : "var(--cols-local)"}"></div>
       <footer class="pane-foot"></footer>
       <div class="drop-hint" aria-hidden="true">${icon(remote ? "Upload" : "Download", 22)}<span>${remote ? "여기에 놓으면 서버로 올립니다" : "여기에 놓으면 내 PC로 내려받습니다"}</span></div>`,
    );
    this.listEl = this.el.querySelector(".file-list")!;
    const redraw = () => {
      if (this.rows.length <= VIRTUAL_MIN || this.redrawQueued) return;
      this.redrawQueued = true;
      requestAnimationFrame(() => {
        this.redrawQueued = false;
        if (this.rows.length > VIRTUAL_MIN) this.drawWindow();
      });
    };
    this.listEl.addEventListener("scroll", redraw, { passive: true });
    this.resizer = new ResizeObserver(redraw);
    this.resizer.observe(this.listEl);
    this.pathInput = this.el.querySelector(".path-input")!;
    this.filterInput = this.el.querySelector(".pane-filter input")!;
    this.syncHiddenButton();
    this.wire();
  }

  private sep() {
    return this.side === "local" ? "\\" : "/";
  }

  join(dir: string, name: string) {
    const s = this.sep();
    return dir.endsWith(s) || dir === "" ? dir + name : dir + s + name;
  }

  private parent(path: string): string {
    if (this.side === "local") {
      if (/^[A-Za-z]:\\?$/.test(path)) return "";
      const trimmed = path.replace(/\\+$/, "");
      const parent = trimmed.slice(0, trimmed.lastIndexOf("\\"));
      return /^[A-Za-z]:$/.test(parent) ? parent + "\\" : parent;
    }
    if (path === "/" || !path.includes("/")) return "/";
    const trimmed = path.replace(/\/+$/, "");
    const parent = trimmed.slice(0, trimmed.lastIndexOf("/"));
    return parent || "/";
  }

  /** The step the newest load request takes (with `requested`). */
  private requestedNav: "back" | "forward" | undefined;
  /** Folders gone through (as a browser's back and forward), newest last. */
  private back: string[] = [];
  private forward: string[] = [];
  /** A listing has been shown (the first load is not a step to go back to). */
  private visited = false;

  /** Back or forward one folder (Alt+Left/Right, the mouse's side buttons). */
  private goBack() {
    const to = this.back[this.back.length - 1];
    if (to !== undefined) void this.load(to, "back");
  }
  private goForward() {
    const to = this.forward[this.forward.length - 1];
    if (to !== undefined) void this.load(to, "forward");
  }

  /** The folder shown, as the path box shows it. */
  private shownPath() {
    return this.path || (this.side === "local" ? "내 PC (드라이브)" : "/");
  }

  /** `nav`: a step back or forward through the history (others start a new branch). */
  /** True once `path` is the folder shown; false when it could not be read
   * (said) or a later request took its place. */
  async load(path: string, nav?: "back" | "forward"): Promise<boolean> {
    // "C:" alone means the current folder of drive C to Windows, while joins
    // would put files in C: — always use the drive's root.
    // One spelling per folder (bookmarks, history and "same folder" compare
    // strings): no trailing separator, except a drive's root or "/".
    if (this.side === "local") path = path.replace(/\\+$/, "").replace(/^([A-Za-z]:)$/, "$1\\");
    else path = path.replace(/\/+$/, "") || "/";
    // The latest request wins: a refresh after an upload or a reconnect must
    // not be dropped because an older listing is still in flight.
    const seq = ++this.loadSeq;
    this.requested = path;
    this.requestedNav = nav;
    this.pendingLoads++;
    this.el.classList.add("busy");
    try {
      const list =
        this.side === "local" ? await api.localList(path) : await api.remoteList(this.owner.remoteId, path);
      if (seq !== this.loadSeq) return false;
      this.entries = list;
      // Windows names ignore case: "c:\\users" is the folder shown as "C:\\Users".
      const same = this.side === "local" ? path.toLowerCase() === this.path.toLowerCase() : path === this.path;
      if (!same) {
        this.filter = "";
        this.filterInput.value = "";
      }
      // A refresh of the same folder (after a transfer) keeps the selection.
      // Links looked up again for the listing now (a refresh may follow a change).
      this.linkTargets.clear();
      this.linkGen++;
      if (!same) {
        this.selected.clear();
        this.anchor = null;
        this.cursor = null;
        // A new folder starts at its top, not at the old folder's scroll position.
        this.listEl.scrollTop = 0;
      } else {
        const names = new Set(list.map((e) => e.path));
        for (const p of this.selected) if (!names.has(p)) this.selected.delete(p);
      }
      // History changes only once the folder is shown: a refused or failed
      // step leaves it as it was.
      if (this.visited && !same) {
        if (nav === "back") {
          this.back.pop();
          this.forward.push(this.path);
        } else if (nav === "forward") {
          this.forward.pop();
          this.back.push(this.path);
        } else {
          this.back.push(this.path);
          this.forward = [];
        }
        if (this.back.length > 50) this.back.shift();
      }
      this.visited = true;
      this.path = path;
      this.render();
      return true;
    } catch (err) {
      if (seq !== this.loadSeq) return false;
      toast(errorText(err), "error");
      this.pathInput.value = this.shownPath();
      return false;
    } finally {
      if (seq === this.loadSeq) this.requested = null;
      if (--this.pendingLoads === 0) this.el.classList.remove("busy");
    }
  }

  /** A listing is on its way: `path` and `entries` are about to change. */
  get loading() {
    return this.pendingLoads > 0;
  }

  /** Reload the folder being shown, or the one being opened right now. */
  refresh() {
    // A refresh while a back or forward step is loading stays that step.
    return this.requested !== null ? this.load(this.requested, this.requestedNav) : this.load(this.path);
  }

  /** Entries after the hidden-file and name filters. */
  private visible(): FileEntry[] {
    // "log 2025" finds "app-2025-10.log", as the session searches match.
    const terms = (this.filterTerms = searchTerms(this.filter));
    return this.entries.filter((e) => (Pane.showHidden || (!e.name.startsWith(".") && !e.hidden)) && matchesTerms(e.name.toLowerCase(), terms));
  }

  /** Whose bookmarked folders this pane offers: the server's, or this PC's own (one list). */
  private get bookmarkKey(): string {
    return this.side === "remote" ? this.owner.bookmarkKey : LOCAL_BOOKMARKS;
  }

  /** The star in the path bar: bookmark the folder shown (or take it
   * off), and go to any bookmarked folder. */
  private bookmarkMenu() {
    const btn = this.el.querySelector<HTMLElement>('[data-p="bookmarks"]')!;
    const r = btn.getBoundingClientRect();
    const server = this.bookmarkKey;
    const list = folderBookmarks(server);
    const recent = recentEdits(server);
    const here = this.path;
    const save = (paths: string[]) => {
      saveFolderBookmarks(server, paths);
      setPressed(btn, !!here && paths.includes(here));
    };
    contextMenu(r.left, r.bottom + 4, [
      list.includes(here)
        ? { label: "이 폴더를 즐겨찾기에서 빼기", icon: "X", action: () => save(list.filter((p) => p !== here)) }
        : {
            label: "이 폴더를 즐겨찾기에 추가",
            icon: "Star",
            disabled: !here || list.length >= MAX_BOOKMARKS,
            hint: list.length >= MAX_BOOKMARKS ? `${MAX_BOOKMARKS}개까지` : undefined,
            action: () => save([...list, here]),
          },
      "-",
      ...(list.length
        ? list.map((p) => ({ label: p, icon: "Folder", userLabel: true, action: () => void this.load(p) }))
        : [{ label: "즐겨찾는 폴더가 없습니다", disabled: true }]),
      // Files of this server opened in the editor lately: opened again in one click.
      ...(this.side === "remote" && recent.length
        ? ["-" as const, { label: "최근 편집한 파일", icon: "FileText", heading: true }, ...recent.map((p) => ({ label: p, icon: "FileText", userLabel: true, action: () => this.owner.openPath(p) }))]
        : []),
    ]);
  }

  syncHiddenButton() {
    setPressed(this.el.querySelector('[data-p="hidden"]'), Pane.showHidden);
  }

  private sorted(vis: FileEntry[]): FileEntry[] {
    const k = this.sortKey;
    return vis.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      // Natural, locale-aware order (shared with the session tree): "log2"
      // before "log10", Korean and accented names in dictionary order.
      if (k === "name") return natural.compare(a.name, b.name) * this.sortDir;
      const av = a[k] ?? 0;
      const bv = b[k] ?? 0;
      // Equal sizes or times (every folder by size, files copied together)
      // in name order, not the order the server listed them in.
      return (av < bv ? -1 : av > bv ? 1 : 0) * this.sortDir || natural.compare(a.name, b.name);
    });
  }

  render() {
    // Compute the visible set once and reuse it (filter, foot count, sort) — a
    // big folder otherwise filters the whole list several times per render.
    const vis = this.visible();
    // What the filter or hidden-file toggle hides can no longer be selected:
    // it must never be deleted or transferred without being seen.
    const shown = new Set(vis.map((e) => e.path));
    for (const p of [...this.selected]) if (!shown.has(p)) this.selected.delete(p);
    if (this.anchor && !shown.has(this.anchor)) this.anchor = null;
    this.pathInput.value = this.shownPath();
    this.el.querySelector<HTMLButtonElement>('[data-p="back"]')!.disabled = !this.back.length;
    this.el.querySelector<HTMLButtonElement>('[data-p="forward"]')!.disabled = !this.forward.length;
    setPressed(this.el.querySelector('[data-p="bookmarks"]'), !!this.path && folderBookmarks(this.bookmarkKey).includes(this.path));
    this.el.querySelectorAll<HTMLElement>("[data-sort]").forEach((b) => {
      b.classList.toggle("sorted", b.dataset.sort === this.sortKey);
      b.dataset.dir = this.sortDir > 0 ? "asc" : "desc";
    });
    this.rows = this.sorted(vis);
    this.drawn = null;
    if (!this.rows.length) {
      // Not empty, only hidden: by the filter (cleared here) or as dotfiles (shown here).
      const why = !this.entries.length ? "" : this.filter ? `<p>조건에 맞는 항목이 없습니다</p><button type="button" class="btn btn-sm" data-empty-act="filter">${icon("X", 13)}필터 지우기</button>` : `<p>${this.side === "remote" ? "숨김 파일(.으로 시작)만 있습니다" : "숨김 파일만 있습니다"}</p><button type="button" class="btn btn-sm" data-empty-act="hidden">${icon("Eye", 13)}숨김 파일 보기</button>`;
      this.listEl.innerHTML = `<div class="file-empty">${icon("FolderOpen", 26)}${why || "<p>빈 폴더입니다</p>"}</div>`;
    } else if (this.rows.length <= VIRTUAL_MIN) {
      this.listEl.innerHTML = this.rows.map((e) => this.rowHtml(e)).join("");
    } else {
      this.drawWindow();
    }
    this.renderFoot(vis);
  }

  /** Where this folder's links lead, as looked up on hover ("→ releases/v2"),
   * for the listing shown; null while being asked. */
  private linkTargets = new Map<string, string | null>();

  /** A link's "링크" badge; its target on hover once looked up. */
  private linkBadge(path: string): string {
    const known = this.linkTargets.get(path);
    // Kept from the page translation: the title is a server path, which a
    // dictionary phrase in a Korean folder name must not change.
    return `<em data-link data-i18n-skip${known ? ` title="${esc(known)}"` : ""}>${esc(tr("링크"))}</em>`;
  }
  /** Which listing the link targets belong to: an answer for an earlier one
   * (the same folder read again) is not kept. */
  private linkGen = 0;

  /** A link's badge hovered (server side, SFTP): where it leads, asked once
   * per listing, after a short rest so passing over a column asks nothing. */
  private hoverLink(badge: HTMLElement) {
    const row = badge.closest<HTMLElement>(".file-row");
    const path = row?.dataset.path;
    if (!path || this.side !== "remote" || !this.owner.canReadLinks || this.linkTargets.has(path)) return;
    const gen = this.linkGen;
    window.setTimeout(() => {
      if (!badge.matches(":hover") || this.linkTargets.has(path) || this.linkGen !== gen) return;
      this.linkTargets.set(path, null);
      api.remoteLinkTarget(this.owner.remoteId, path).then(
        (t) => {
          if (this.linkGen !== gen) return;
          const text = t.exists ? `→ ${t.target}` : `→ ${t.target} (${tr("대상 없음")})`;
          this.linkTargets.set(path, text);
          // The row may have been drawn again meanwhile: the one there now.
          const shown = [...this.listEl.querySelectorAll<HTMLElement>(".file-row")].find((r) => r.dataset.path === path);
          shown?.querySelector<HTMLElement>("em[data-link]")?.setAttribute("title", text);
        },
        // Not readable: asked again on a later hover (of this listing).
        () => void (this.linkGen === gen && this.linkTargets.delete(path)),
      );
    }, 350);
  }

  private rowHtml(e: FileEntry): string {
    const ico = e.isDir ? (this.path === "" && this.side === "local" ? "HardDrive" : "Folder") : "File";
    return `<div class="file-row${this.selected.has(e.path) ? " selected" : ""}${e.isDir ? " dir" : ""}" draggable="true" data-path="${esc(e.path)}">
          <span class="fname">${icon(ico, 15)}<span data-i18n-skip>${markTerms(e.name, this.filterTerms)}</span>${e.isLink ? this.linkBadge(e.path) : ""}</span>
          <span class="fsize">${e.isDir ? "" : formatBytes(e.size)}</span>
          <span class="fdate">${formatDate(e.modified)}</span>
          ${this.side === "remote" ? `<span class="fperm">${esc(e.perm ?? "")}</span>` : ""}
        </div>`;
  }

  /** Rows of the current listing in display order. */
  private rows: FileEntry[] = [];
  /** Big folders: the range of rows now in the DOM (null: redraw). */
  private drawn: { first: number; last: number } | null = null;

  /** A folder with thousands of entries draws only the rows in view and a
   * margin around them, between two spacers that keep the scroll height:
   * sorting 5000 entries rebuilt 5000 rows (about 0.4 s) before. */
  private drawWindow() {
    const n = this.rows.length;
    const top = this.listEl.scrollTop;
    const view = this.listEl.clientHeight || 800;
    // A list that just got shorter (filter) may still report the old scroll
    // position for a moment: draw its last screen rather than nothing.
    const vFirst = Math.min(Math.floor(top / ROW_H), Math.max(0, n - Math.ceil(view / ROW_H)));
    const vLast = Math.min(n, Math.ceil((top + view) / ROW_H));
    const d = this.drawn;
    if (d && (vFirst >= d.first + MARGIN / 3 || d.first === 0) && (vLast <= d.last - MARGIN / 3 || d.last === n)) return;
    const first = Math.max(0, vFirst - MARGIN);
    const last = Math.min(n, vLast + MARGIN);
    this.drawn = { first, last };
    this.listEl.innerHTML =
      `<div class="file-spacer" style="height:${first * ROW_H}px"></div>` +
      this.rows.slice(first, last).map((e) => this.rowHtml(e)).join("") +
      `<div class="file-spacer" style="height:${(n - last) * ROW_H}px"></div>`;
  }

  private renderFoot(vis = this.visible()) {
    const hidden = this.entries.length - vis.length;
    const files = this.entries.filter((e) => !e.isDir).length;
    const dirs = this.entries.length - files;
    const sel = this.selection();
    const selFiles = sel.filter((e) => !e.isDir);
    const selSize = selFiles.reduce((n, e) => n + e.size, 0);
    // The folder's files together (its subfolders' contents are not listed, so not counted).
    const total = files ? this.entries.reduce((n, e) => (e.isDir ? n : n + e.size), 0) : 0;
    // A folder's size is not in the list (it would read "0 B"): only the
    // files' sizes, and for folders alone where theirs is found.
    // The send button counts what it will send ("업로드 2개"); where to is in its tooltip.
    const word = this.side === "remote" ? "다운로드" : "업로드";
    const label = this.el.querySelector<HTMLElement>('[data-p="send"] .btn-label')!;
    const text = sel.length ? `${word} ${sel.length}개` : word;
    if (label.textContent !== text) label.textContent = text;
    const foot = sel.length
      ? !selFiles.length
        ? `폴더 ${sel.length}개 선택 · 크기는 오른쪽 클릭 → 폴더 크기 계산`
        : selFiles.length < sel.length
          ? `${sel.length}개 선택 · 파일 ${formatBytes(selSize)} (폴더 제외)`
          : `${sel.length}개 선택 · ${formatBytes(selSize)}`
      : this.filterTerms.length
        ? // Filtered: what is shown, of how many (not "3 folders · 8 files ·
          // 11 hidden" above an empty list, the filter's misses counted as hidden).
          filteredFoot(vis, this.entries.length)
        : `폴더 ${dirs}개 · 파일 ${files}개${hidden ? ` · ${hidden}개 숨김` : ""}${files ? ` · ${formatBytes(total)}` : ""}`;
    // Files kept out of the list, said in words with a way to show them (the
    // eye button's toggle, which few find): not for a filter's misses.
    const show = !sel.length && !this.filterTerms.length && hidden ? ` <button type="button" class="foot-link" data-show-hidden>숨김 파일 보기</button>` : "";
    this.el.querySelector(".pane-foot")!.innerHTML = `<span>${esc(foot)}</span>${show}`;
  }

  selection(): FileEntry[] {
    return this.entries.filter((e) => this.selected.has(e.path));
  }

  private entry(path: string) {
    return this.entries.find((e) => e.path === path);
  }

  private select(path: string, e: MouseEvent) {
    // The sorted order is needed for Shift ranges only (a full sort per click
    // is slow in folders with thousands of entries).
    const order = e.shiftKey && this.anchor ? this.sorted(this.visible()).map((x) => x.path) : [];
    if (e.shiftKey && this.anchor && order.includes(this.anchor)) {
      const [a, b] = [order.indexOf(this.anchor), order.indexOf(path)].sort((x, y) => x - y);
      if (!e.ctrlKey) this.selected.clear();
      order.slice(a, b + 1).forEach((p) => this.selected.add(p));
    } else if (e.ctrlKey) {
      if (this.selected.has(path)) this.selected.delete(path);
      else this.selected.add(path);
      this.anchor = path;
    } else {
      this.selected = new Set([path]);
      this.anchor = path;
    }
    this.cursor = path;
    this.listEl.querySelectorAll<HTMLElement>(".file-row").forEach((r) =>
      r.classList.toggle("selected", this.selected.has(r.dataset.path!)),
    );
    this.renderFoot();
  }

  /** Arrow keys, Home and End: move the selection over the rows as shown
   * (Shift: extend it from the anchor), keeping the row in view. */
  private moveCursor(key: string, extend: boolean) {
    const n = this.rows.length;
    if (!n) return;
    const at = this.cursor ? this.rows.findIndex((r) => r.path === this.cursor) : -1;
    const i =
      key === "Home" ? 0 : key === "End" ? n - 1 : at < 0 ? (key === "ArrowUp" ? n - 1 : 0) : Math.max(0, Math.min(n - 1, at + (key === "ArrowDown" ? 1 : -1)));
    const path = this.rows[i].path;
    if (extend && this.anchor) {
      const a = this.rows.findIndex((r) => r.path === this.anchor);
      const [x, y] = a < 0 ? [i, i] : [Math.min(a, i), Math.max(a, i)];
      this.selected = new Set(this.rows.slice(x, y + 1).map((r) => r.path));
    } else {
      this.selected = new Set([path]);
      this.anchor = path;
    }
    this.showCursor(i);
  }

  /** Row `i` is the cursor: scrolled into view, the selection drawn. */
  private showCursor(i: number) {
    this.cursor = this.rows[i].path;
    // Rows are ROW_H high whether all are drawn or only those in view, below
    // the list's own top padding.
    const top = i * ROW_H + (parseFloat(getComputedStyle(this.listEl).paddingTop) || 0);
    if (top < this.listEl.scrollTop) this.listEl.scrollTop = top;
    else if (top + ROW_H > this.listEl.scrollTop + this.listEl.clientHeight) this.listEl.scrollTop = top + ROW_H - this.listEl.clientHeight;
    if (this.rows.length > VIRTUAL_MIN) this.drawWindow();
    this.listEl.querySelectorAll<HTMLElement>(".file-row").forEach((r) => r.classList.toggle("selected", this.selected.has(r.dataset.path!)));
    this.renderFoot();
  }

  /** A link on the server followed: its folder opened, or the folder of the
   * file it leads to with that file selected. Where it leads is said either
   * way (the text as `ls -l` shows it after "->"); a broken link goes nowhere. */
  private async followLink(link: FileEntry) {
    // Another folder opened while the server answered: that one stays.
    const seq = this.loadSeq;
    let t: Awaited<ReturnType<typeof api.remoteLinkTarget>>;
    try {
      t = await api.remoteLinkTarget(this.owner.remoteId, link.path);
    } catch (err) {
      return void toast(errorText(err), "error");
    }
    if (this.loadSeq !== seq) return;
    if (!t.exists) return void toast(`링크가 가리키는 곳이 없습니다: ${userText(t.target)}`, "warn", 6000);
    const dir = t.isDir ? t.resolved : t.resolved.slice(0, t.resolved.lastIndexOf("/")) || "/";
    await this.load(dir);
    // Moved elsewhere meanwhile (another folder asked for): left as it is.
    if (this.path !== dir) return;
    toast(`${userText(link.name)} → ${userText(t.target)}`, "info", 4000);
    if (t.isDir) return;
    const i = this.rows.findIndex((r) => r.path === t.resolved);
    // Hidden (a dot name with hidden files off) or filtered out: the folder only.
    if (i < 0) return;
    this.selected = new Set([t.resolved]);
    this.anchor = t.resolved;
    this.showCursor(i);
  }

  private open(entry: FileEntry) {
    if (entry.isDir) this.load(entry.path);
    // A remote text file opens in the built-in editor.
    else if (this.side === "remote" && entry.size <= EDITOR_MAX) this.owner.openEditor(entry);
    else this.owner.send(this.side, [entry]);
  }

  /** The tab is closing: stop watching the list's size. */
  dispose() {
    this.resizer.disconnect();
  }

  private wire() {
    this.el.querySelector(".pane-tools")!.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-p]")?.dataset.p;
      if (act === "back") this.goBack();
      if (act === "forward") this.goForward();
      if (act === "up") this.load(this.parent(this.path));
      if (act === "home") this.owner.goHome(this.side);
      if (act === "refresh") this.refresh();
      if (act === "mkdir") this.mkdir();
      if (act === "send") {
        const sel = this.selection();
        if (sel.length) this.owner.send(this.side, sel);
        else toast("보낼 파일이나 폴더를 먼저 클릭해 고르세요. 반대쪽 목록으로 끌어다 놓아도 됩니다.", "warn");
      }
    });
    // The send button's tooltip names the folder it sends to (the other pane's,
    // as it is when the pointer or focus comes, so a move there is followed).
    const send = this.el.querySelector<HTMLElement>('[data-p="send"]')!;
    const sendTip = () => {
      const other = this.owner.pane(this.side === "remote" ? "local" : "remote");
      send.title = `${this.side === "remote" ? "선택한 항목을 내 PC로 내려받기" : "선택한 항목을 서버로 올리기"}\n받을 폴더: ${other.shownPath()}`;
    };
    send.addEventListener("pointerenter", sendTip);
    send.addEventListener("focus", sendTip);
    // Typing in the filter re-renders once the keys pause (big folders).
    let filterTimer = 0;
    this.filterInput.addEventListener("input", () => {
      clearTimeout(filterTimer);
      filterTimer = window.setTimeout(() => {
        this.filter = this.filterInput.value.trim();
        this.render();
      }, 120);
    });
    this.filterInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.filterInput.value) {
        e.stopPropagation();
        this.filterInput.value = "";
        this.filter = "";
        this.render();
      }
    });
    this.el.querySelector('[data-p="bookmarks"]')?.addEventListener("click", () => this.bookmarkMenu());
    this.el.querySelector('[data-p="hidden"]')!.addEventListener("click", () => {
      Pane.showHidden = !Pane.showHidden;
      saveLocal("bx.showHidden", Pane.showHidden ? "1" : "0");
      this.owner.onHiddenToggled();
    });
    // The footer's "숨김 파일 보기": the same toggle.
    this.el.querySelector(".pane-foot")!.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest("[data-show-hidden]")) this.el.querySelector<HTMLElement>('[data-p="hidden"]')!.click();
    });
    this.pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        // The drive list's label is no path: Enter on it reloads the list.
        const typed = this.pathInput.value.trim();
        void this.load(typed === this.shownPath() ? this.path : typed);
      }
      if (e.key === "Escape") this.pathInput.value = this.shownPath();
    });
    // A path typed and left (a click on the list) is not the folder shown:
    // put back, unless it is the one being opened (Enter).
    this.pathInput.addEventListener("blur", () => {
      if (this.requested === null) this.pathInput.value = this.shownPath();
    });
    this.el.querySelectorAll<HTMLElement>("[data-sort]").forEach((b) =>
      b.addEventListener("click", () => {
        const key = b.dataset.sort as SortKey;
        this.sortDir = this.sortKey === key ? -this.sortDir : 1;
        this.sortKey = key;
        this.render();
      }),
    );
    this.listEl.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-empty-act]")?.dataset.emptyAct;
      if (act === "filter") {
        this.filterInput.value = "";
        this.filter = "";
        return this.render();
      }
      if (act === "hidden") return this.el.querySelector<HTMLButtonElement>('[data-p="hidden"]')!.click();
      const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row");
      if (row) this.select(row.dataset.path!, e);
      else {
        this.selected.clear();
        this.render();
      }
    });
    this.listEl.addEventListener("dblclick", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row");
      const entry = row && this.entry(row.dataset.path!);
      if (entry) this.open(entry);
    });
    this.listEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row");
      if (row && !this.selected.has(row.dataset.path!)) this.select(row.dataset.path!, e);
      this.menu(e.clientX, e.clientY, row ? this.entry(row.dataset.path!) : undefined);
    });
    // The drag carries its origin in its own data type, so nothing depends on
    // a dragend event (lost when the dragged row is re-rendered) and a tab or
    // any other drag can never be mistaken for a file drag.
    const other = this.side === "local" ? "remote" : "local";
    this.listEl.addEventListener("mouseover", (e) => {
      const badge = (e.target as HTMLElement).closest<HTMLElement>("em[data-link]");
      if (badge) this.hoverLink(badge);
    });
    this.listEl.addEventListener("dragstart", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".file-row");
      if (!row) return;
      if (!this.selected.has(row.dataset.path!)) this.select(row.dataset.path!, e);
      e.dataTransfer!.effectAllowed = "copy";
      e.dataTransfer!.setData(this.owner.dragType(this.side), "1");
      // Dropped on a terminal: their paths typed there (server paths only;
      // this PC's mean nothing to a shell on the server).
      if (this.side === "remote") e.dataTransfer!.setData(REMOTE_PATHS_DRAG, JSON.stringify({ from: DRAG_FROM_THIS_APP, paths: this.selection().map((s) => s.path) }));
    });
    const fromOther = (e: DragEvent) => !!e.dataTransfer?.types.includes(this.owner.dragType(other));
    this.el.addEventListener("dragover", (e) => {
      if (fromOther(e)) {
        e.preventDefault();
        this.el.classList.add("drop-target");
      }
    });
    this.el.addEventListener("dragleave", (e) => {
      if (!this.el.contains(e.relatedTarget as Node)) this.el.classList.remove("drop-target");
    });
    this.el.addEventListener("drop", (e) => {
      this.el.classList.remove("drop-target");
      if (!fromOther(e)) return;
      e.preventDefault();
      e.stopPropagation();
      this.owner.send(other, this.owner.pane(other).selection());
    });
    // The mouse's back and forward buttons, as in a browser or Explorer.
    this.el.addEventListener("mouseup", (e) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.button === 3) this.goBack();
      else this.goForward();
    });
    this.el.addEventListener("keydown", (e) => {
      // Keys on a focused button/field belong to that control, not the selection.
      if ((e.target as HTMLElement).closest("input, textarea, select, button")) return;
      const sel = this.selection();
      // Shortcuts of the file list (keymap.ts; the user can change them).
      const act = actionFor(e, "files");
      if (act === "files.refresh") {
        e.preventDefault();
        this.refresh();
      } else if (act === "files.parent") {
        e.preventDefault();
        this.load(this.parent(this.path));
      } else if (act === "files.back" || act === "files.forward") {
        e.preventDefault();
        if (act === "files.back") this.goBack();
        else this.goForward();
      } else if (act === "files.delete" && sel.length) {
        this.remove(sel);
      } else if (act === "files.rename" && sel.length === 1) {
        e.preventDefault();
        this.rename(sel[0]);
      } else if (act === "files.open" && sel.length === 1) {
        this.open(sel[0]);
      } else if (act === "files.selectAll") {
        e.preventDefault();
        this.selected = new Set(this.visible().map((x) => x.path));
        this.render();
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        this.moveCursor(e.key, e.shiftKey);
      } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key !== " " || this.typing())) {
        e.preventDefault();
        this.typeTo(e.key);
      }
    });
  }

  /** Letters typed on the list: the row whose name starts with them, as in
   * Explorer; the same letter again goes on to the next one starting with it. */
  private typed = "";
  private typedAt = 0;
  private typing = () => performance.now() - this.typedAt < 800;
  private typeTo(ch: string) {
    this.typed = this.typing() ? this.typed + ch.toLowerCase() : ch.toLowerCase();
    this.typedAt = performance.now();
    const n = this.rows.length;
    if (!n) return;
    const repeat = [...this.typed].every((c) => c === this.typed[0]);
    const prefix = repeat ? this.typed[0] : this.typed;
    const at = this.cursor ? this.rows.findIndex((r) => r.path === this.cursor) : -1;
    // A first or repeated letter: from the row after the cursor, round to the
    // top; more letters: the cursor's row may already be the one.
    const from = repeat ? at + 1 : Math.max(0, at);
    for (let k = 0; k < n; k++) {
      const i = (from + k) % n;
      if (!this.rows[i].name.toLowerCase().startsWith(prefix)) continue;
      this.selected = new Set([this.rows[i].path]);
      this.anchor = this.rows[i].path;
      return this.showCursor(i);
    }
  }

  private menu(x: number, y: number, target?: FileEntry) {
    const sel = this.selection();
    const remote = this.side === "remote";
    // The folder a "cd" in the terminal beside goes to: the one clicked, or
    // the one shown.
    const cdTarget = target?.isDir ? target.path : this.path;
    const term = remote ? this.owner.terminal : undefined;
    contextMenu(x, y, [
      ...(target?.isDir ? [{ label: "열기", icon: "FolderOpen", action: () => this.load(target.path) }] : []),
      ...(remote && target && !target.isDir
        ? [
            // Too big for the editor: why it is off (a double-click downloads it then).
            { label: "편집", icon: "FileText", hint: target.size > EDITOR_MAX ? "5MB 이하만" : "더블클릭", disabled: target.size > EDITOR_MAX, action: () => this.owner.openEditor(target) },
            { label: "내 PC 앱으로 열어 편집", icon: "ExternalLink", hint: "저장하면 자동 업로드", action: () => this.owner.editRemote(target) },
            // A dated copy beside it before a change ("cp -p" keeps its mode and
            // time), on the SSH terminal's input line. Not a Windows server's shell.
            ...(this.owner.hasShellBeside && (this.owner.terminal as { device?: { kind?: string } } | undefined)?.device?.kind !== "windows"
              ? [
                  { label: "백업 사본 만들기 (cp -p)", icon: "CopyPlus", hint: ".bak-날짜", action: () => this.backupCopy(target.path) },
                  // A log to watch as it grows, as from a search's result.
                  { label: "터미널에서 끝부분 계속 보기", icon: "SquareTerminal", hint: "tail -f", action: () => this.followInTerminal(target.path) },
                  ...archiveItems(target.path, (this.owner.terminal as { device?: { kind?: string } } | undefined)?.device?.kind, (command, said) => this.owner.offerInTerminal(command, target.path, false, said)),
                ]
              : []),
          ]
        : []),
      {
        label: remote ? "내 PC로 다운로드" : "서버로 업로드",
        icon: remote ? "Download" : "Upload",
        disabled: !sel.length,
        action: () => this.owner.send(this.side, sel),
      },
      "-",
      { label: "이름 바꾸기", icon: "Pencil", hint: keyHint("files.rename"), disabled: sel.length !== 1, action: () => this.rename(sel[0]) },
      { label: "경로 복사", icon: "Copy", disabled: !sel.length, action: () => writeClipboard(sel.map((s) => s.path).join("\n")) },
      // "current -> releases/v2": the real folder, or the file's, opened.
      ...(remote && target?.isLink && this.owner.canReadLinks ? [{ label: "링크가 가리키는 곳으로 이동", icon: "CornerDownLeft", action: () => void this.followLink(target) }] : []),
      this.compareItem(sel),
      // An image checked against its vendor's published value before it goes up.
      ...(!remote && target && !target.isDir ? [{ label: "해시 확인 (SHA-256·SHA-512)…", icon: "ShieldCheck", action: () => void import("../fileHash").then((h) => h.openFileHash(target)) }] : []),
      ...(remote && this.owner.canChmod ? [{ label: "권한 변경…", icon: "LockKeyhole", hint: "chmod", disabled: !sel.length, action: () => this.chmod(sel) }] : []),
      // What the folder items below act on: the folder clicked, else the one
      // shown (a file's right-click too), named over them.
      ...(cdTarget ? ["-" as const, { label: cdTarget.split(/[\\/]/).filter(Boolean).pop() || cdTarget, icon: "Folder", heading: true, userLabel: true }] : []),
      // The folder clicked, else the one shown: which subfolder takes the space.
      // Not on the list of drives (no folder open): that would be every disk.
      { label: "하위 폴더에서 이름으로 찾기…", icon: "Search", disabled: !target?.isDir && !this.path, action: () => void this.findByName(target?.isDir ? target.path : this.path) },
      // What changed lately (before a service broke): newest first, by the server's times.
      // Not over FTP: its listing's times have no time zone (hours off) and
      // may have no year, so "the last hour" cannot be told from them.
      ...(remote && this.owner.isFtp
        ? []
        : [{ label: "하위 폴더에서 최근 바뀐 파일 찾기…", icon: "History", disabled: !target?.isDir && !this.path, action: () => void this.findRecent(target?.isDir ? target.path : this.path) }]),
      // What fills a disk: one by one, the largest first ("폴더 크기" totals per folder).
      { label: "하위 폴더에서 큰 파일 찾기", icon: "HardDrive", disabled: !target?.isDir && !this.path, action: () => void this.findLargest(target?.isDir ? target.path : this.path) },
      // Text inside the files: grep in the SSH shell beside, whose "path:line:"
      // results open at that line when Ctrl+clicked there.
      ...(remote && this.owner.hasShellBeside && !grepUnsupported((this.owner.terminal as { device?: { kind?: string } } | undefined)?.device?.kind)
        ? [{ label: "하위 폴더에서 내용 찾기 (grep)…", icon: "FileSearch", disabled: !target?.isDir && !this.path, action: () => void this.grepIn(target?.isDir ? target.path : this.path) }]
        : []),
      { label: "폴더 크기 계산", icon: "HardDrive", disabled: !target?.isDir && !this.path, action: () => this.folderSize(target?.isDir ? target : { name: this.path.split(/[\\/]/).filter(Boolean).pop() || this.path, path: this.path, isDir: true, isLink: false, size: 0, modified: null, perm: null }) },
      ...(term?.cdTo && cdTarget
        ? [{ label: "터미널에서 이 폴더로 이동 (cd)", icon: "SquareTerminal", hint: cdTarget.split("/").filter(Boolean).pop() || "/", userHint: true, action: () => term.cdTo?.(cdTarget) }]
        : []),
      "-",
      { label: "새 폴더", icon: "FolderPlus", action: () => this.mkdir() },
      ...(remote ? [{ label: "새 파일", icon: "FilePlus", hint: "편집기로 열기", action: () => void this.newFile() }] : []),
      { label: "새로 고침", icon: "RefreshCw", hint: keyHint("files.refresh"), action: () => this.refresh() },
      "-",
      { label: "삭제", icon: "Trash2", hint: keyHint("files.delete"), danger: true, disabled: !sel.length, action: () => this.remove(sel) },
    ]);
  }

  /** A folder's total size, read folder by folder (one listing at a time, so
   * the connection is not flooded), with what is inside it by size: which
   * subfolder takes the space. Links are not followed (a link back up would
   * count forever) and count as nothing. Ends at Stop, on closing, or past
   * LIMIT entries (then said to be at least that). */
  private folderSize(target: FileEntry) {
    const LIMIT = 200_000;
    let stopped = false;
    const m = modal({
      title: "폴더 크기",
      icon: "HardDrive",
      width: 560,
      body: `<p class="muted small mono" data-i18n-skip>${esc(target.path)}</p>
        <p data-fs-state><span class="spinner sm"></span> <span>계산 중...</span></p>
        <div class="fs-list" data-fs-list></div>`,
      footer: `<button class="btn" data-stop>${icon("Square", 14)}중지</button><button class="btn btn-primary" data-close>닫기</button>`,
      onClose: () => (stopped = true),
    });
    const stateEl = m.root.querySelector<HTMLElement>("[data-fs-state]")!;
    const listEl = m.root.querySelector<HTMLElement>("[data-fs-list]")!;
    const stopBtn = m.root.querySelector<HTMLButtonElement>("[data-stop]")!;
    stopBtn.addEventListener("click", () => (stopped = true));
    // A row: the pane goes to that folder (the window closes, the count with
    // it). On the press, not the click: the rows are redrawn as the count
    // goes on, and a click across a redraw would be lost.
    listEl.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const path = (e.target as HTMLElement).closest<HTMLElement>("[data-path]")?.dataset.path;
      if (!path) return;
      e.preventDefault();
      m.close();
      this.load(path);
    });
    const list = (path: string) => (this.side === "local" ? api.localList(path) : api.remoteList(this.owner.remoteId, path));
    // What is directly inside, each with its own total: a subfolder by its
    // name, the files lying in the folder itself together ("").
    const buckets = new Map<string, { bytes: number; files: number; path: string }>();
    let bytes = 0;
    let files = 0;
    let dirs = 0;
    let failed = 0;
    /** Why the walk ended early at a failed listing (walkStopsOnFailure). */
    let cut = "";
    let entries = 0;
    /** Kernel views passed over (walkSkips): not counted, said with the total. */
    const skipped = new Set<string>();
    const counts = () => [tr(`파일 ${files}개`), tr(`폴더 ${dirs}개`), formatBytes(bytes)].join(" · ");
    let shownAt = 0;
    const show = (done: boolean) => {
      const extra = [
        ...(failed ? [tr(`목록을 읽지 못한 폴더 ${failed}개`)] : []),
        ...(entries >= LIMIT ? [tr(`항목 ${LIMIT}개에서 멈췄습니다 (실제는 더 큼)`)] : []),
        ...(skipped.size ? [tr(`가상 파일 시스템은 건너뛰었습니다: ${userText([...skipped].join(", "))}`)] : []),
      ];
      stateEl.innerHTML = done
        ? `<b>${esc(tr(`합계 ${formatBytes(bytes)}`))}</b> <span class="muted">${esc([counts(), ...extra].join(" · "))}</span>`
        : `<span class="spinner sm"></span> <span>${esc(counts())}</span>`;
      const rows = [...buckets].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 15);
      listEl.innerHTML = rows.length
        ? `<table class="nettools-table"><thead><tr><th>${esc(tr("이름"))}</th><th>${esc(tr("크기"))}</th><th></th></tr></thead><tbody>${rows
            .map(
              ([name, b]) => `<tr class="fs-row" data-path="${esc(b.path)}" title="${esc(tr("이 폴더로 이동"))}"><td class="fs-name"${name ? " data-i18n-skip" : ""}>${name ? `${icon("Folder", 13)}<span>${esc(name)}</span>` : esc(tr("이 폴더의 파일"))}</td><td>${formatBytes(b.bytes)}</td><td class="fs-bar"><i style="width:${bytes ? Math.round((100 * b.bytes) / bytes) : 0}%"></i></td></tr>`,
            )
            .join("")}</tbody></table>`
        : "";
    };
    void (async () => {
      const queue: { path: string; bucket: string }[] = [];
      try {
        for (const e of await list(target.path)) {
          entries++;
          if (e.isLink) continue;
          if (e.isDir && this.walkSkips(e.path)) {
            skipped.add(e.path);
            continue;
          }
          if (e.isDir) {
            dirs++;
            buckets.set(e.name, buckets.get(e.name) ?? { bytes: 0, files: 0, path: e.path });
            queue.push({ path: e.path, bucket: e.name });
          } else {
            files++;
            bytes += e.size;
            const b = buckets.get("") ?? { bytes: 0, files: 0, path: target.path };
            b.bytes += e.size;
            b.files++;
            buckets.set("", b);
          }
        }
      } catch (err) {
        stateEl.innerHTML = `<span class="danger-text">${esc(errorText(err))}</span>`;
        stopBtn.hidden = true;
        return;
      }
      while (queue.length && !stopped && entries < LIMIT) {
        const { path, bucket } = queue.shift()!;
        let got: FileEntry[];
        try {
          got = await list(path);
        } catch (err) {
          // Over FTP, or once disconnected: ended here (see walkStopsOnFailure).
          if (this.walkStopsOnFailure()) {
            cut = errorText(err);
            break;
          }
          // No permission to read it (a system folder): counted as not read.
          failed++;
          continue;
        }
        const b = buckets.get(bucket)!;
        for (const e of got) {
          entries++;
          if (e.isLink) continue;
          if (e.isDir && this.walkSkips(e.path)) {
            skipped.add(e.path);
            continue;
          }
          if (e.isDir) {
            dirs++;
            queue.push({ path: e.path, bucket });
          } else {
            files++;
            bytes += e.size;
            b.bytes += e.size;
            b.files++;
          }
        }
        if (Date.now() - shownAt > 200) {
          shownAt = Date.now();
          show(false);
        }
      }
      if (!m.root.isConnected) return;
      stopBtn.hidden = true;
      show(true);
      if (stopped) stateEl.insertAdjacentHTML("beforeend", ` <span class="muted">· ${esc(tr("중지했습니다"))}</span>`);
      if (cut) stateEl.insertAdjacentHTML("beforeend", ` <span class="danger-text">· ${esc(tr(`목록을 읽지 못해 멈췄습니다: ${userText(cut)}`))}</span>`);
    })();
  }

  /** Whether a folder walk (size, find) ends at a listing that failed rather
   * than counting it and going on: over FTP a failed listing may open the
   * connection again (a login), so a lost connection would log in once per
   * folder left; and once this tab is not connected, nothing more can be read. */
  private walkStopsOnFailure(): boolean {
    return this.side !== "local" && (this.owner.isFtp || this.owner.state !== "connected");
  }

  /** Whether a folder walk (size, find) passes over this folder met on the
   * way: a Unix server's kernel views (/proc, /sys, /dev), whose "files" are
   * not on any disk (/proc/kcore reads as about 128 TB) and whose many
   * entries would use up the walk. Only when met inside a walk started above
   * them: one started there lists them. */
  private walkSkips(path: string): boolean {
    // A walk started at "//" lists "//proc": the same folder.
    return this.side !== "local" && PSEUDO_FS.has(path.replace(/\/{2,}/g, "/"));
  }

  /** Whether a file of this pane can be followed with "tail -f" in the
   * terminal beside: a server's, with its SSH shell there, not a Windows
   * one's (no tail there; as the backup copy). */
  private canFollow(): boolean {
    // The shells the terminal puts a command for (its notAShellLine), or one not recognised yet.
    const kind = (this.owner.terminal as { device?: { kind?: string } } | undefined)?.device?.kind;
    return this.side === "remote" && this.owner.hasShellBeside && (!kind || ["linux", "aix", "hpux", "solaris"].includes(kind));
  }

  /** "tail -f" of the file put on the terminal's input line; Enter is the
   * user's. Plain "tail -f" (every Unix's tail has it), "--" before the
   * path as the terminal's own offer writes it. False when it could not go
   * there (said why). */
  private followInTerminal(path: string): boolean {
    return this.owner.offerInTerminal("tail -f -- {}", path, false, "터미널에 tail -f 명령을 넣었습니다. Enter를 누르면 파일 끝부분을 계속 보여 주고, Ctrl+C로 멈춥니다");
  }

  /** "cp -p file file.bak-YYYYMMDD_HHMMSS" on the SSH terminal's input line
   * beside: the copy goes next to the file, keeping its mode and times;
   * Enter (and sudo, where the folder is not the user's) is the user's. The
   * copy's name is the file's own with a safe suffix, so it quotes as safely
   * as the path offerCheck checks. */
  private backupCopy(path: string) {
    this.owner.offerInTerminal(`cp -p {} ${shellQuote(`${path}.bak-${timestamp()}`)}`, path, false, "터미널에 백업 명령을 넣었습니다. Enter를 누르면 같은 폴더에 사본을 만듭니다 (권한이 없으면 앞에 sudo를 붙이세요)");
  }

  /** Text inside the files under a server folder (askGrep), on the SSH
   * terminal's input line beside (Enter is the user's). */
  private async grepIn(folder: string) {
    const command = await askGrep();
    if (command) this.owner.offerInTerminal(command, folder, false, GREP_PUT);
  }

  /** Files and folders under `folder` whose names hold the words asked for
   * (as the pane's filter reads them: every word, any case), walked by
   * walkFind. A result opens its folder with the name in the filter (the
   * editor for a text file is one double-click away there). */
  private async findByName(folder: string) {
    const res = await promptDialog({ title: "이름으로 찾기", label: "찾을 이름 (일부만 써도 되고, 여러 낱말이면 모두 포함)", icon: "Search", confirm: "찾기 시작", validate: (v) => (searchTerms(v).length ? null : "찾을 이름을 입력하세요") });
    const terms = searchTerms(res?.value ?? "");
    if (!terms.length) return;
    await this.walkFind(folder, {
      title: "이름으로 찾기",
      icon: "Search",
      asked: res!.value.trim(),
      match: (e) => matchesTerms(e.name.toLowerCase(), terms),
      mark: (name) => markTerms(name, terms),
    });
  }

  /** The files changed lately under a folder, the newest first: what was
   * touched before a service broke (a configuration, a log that grew). By
   * the server's own times (its clock may differ from this PC's). */
  private async findRecent(folder: string) {
    const periods = [
      // What just changed, a service having gone wrong a moment ago.
      { value: "600", label: "지난 10분" },
      { value: "3600", label: "지난 1시간" },
      { value: "86400", label: "지난 24시간" },
      { value: "604800", label: "지난 7일" },
    ];
    const picked = await choiceDialog({ title: "최근 바뀐 파일 찾기", icon: "History", message: esc("하위 폴더까지 살펴 이 기간에 바뀐 파일을 최근 것부터 보여 줍니다."), choices: periods, width: 620 });
    if (!picked) return;
    const since = Date.now() / 1000 - Number(picked);
    await this.walkFind(folder, {
      title: "최근 바뀐 파일 찾기",
      icon: "History",
      asked: tr(periods.find((p) => p.value === picked)!.label),
      match: (e) => !e.isDir && e.modified !== null && e.modified >= since,
      mark: esc,
      top: "newest",
    });
  }

  /** The largest files under a folder, the largest first: what fills a disk
   * (a log never rotated, a core dump, a forgotten backup). */
  private async findLargest(folder: string) {
    await this.walkFind(folder, {
      title: "큰 파일 찾기",
      icon: "HardDrive",
      asked: tr("크기순"),
      // Links left out: the file they point to is listed where it lies (over
      // SFTP a link carries its target's size, so it would be there twice).
      match: (e) => !e.isDir && !e.isLink,
      mark: esc,
      top: "largest",
    });
  }

  /** Walks a folder's subfolders (breadth first, links not followed) for
   * the entries `match` lets through, shown as they are found; a row goes to
   * its folder with the entry filtered. `top`: the whole tree is walked and
   * only the MAX first by it kept: the latest ("newest", with their times)
   * or the largest. */
  private async walkFind(
    folder: string,
    opts: { title: string; icon: string; asked: string; match: (e: FileEntry) => boolean; mark: (name: string) => string; top?: "newest" | "largest" },
  ) {
    const LIMIT = 200_000;
    const MAX = 500;
    const top = opts.top;
    const newest = top === "newest";
    const rank = (e: FileEntry) => (top === "largest" ? e.size : (e.modified ?? 0));
    let stopped = false;
    const m = modal({
      title: opts.title,
      icon: opts.icon,
      width: 640,
      body: `<p class="muted small mono" data-i18n-skip>${esc(folder)} · ${esc(opts.asked)}</p>
        <p data-fs-state><span class="spinner sm"></span> <span>찾는 중...</span></p>
        <div class="fs-list" data-fs-list></div>`,
      footer: `<button class="btn" data-stop>${icon("Square", 14)}중지</button><button class="btn btn-primary" data-close>닫기</button>`,
      onClose: () => (stopped = true),
    });
    const stateEl = m.root.querySelector<HTMLElement>("[data-fs-state]")!;
    const listEl = m.root.querySelector<HTMLElement>("[data-fs-list]")!;
    const stopBtn = m.root.querySelector<HTMLButtonElement>("[data-stop]")!;
    stopBtn.addEventListener("click", () => (stopped = true));
    // On the press, as in "폴더 크기": the rows are redrawn as the search goes on.
    listEl.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-dir]");
      if (!row) return;
      e.preventDefault();
      goTo(row);
    });
    // A row's menu: its full path copied (a large file to remove or compress
    // in the terminal), or its folder opened as a click does.
    listEl.addEventListener("contextmenu", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-dir]");
      if (!row) return;
      e.preventDefault();
      const path = row.dataset.path!;
      // A file on a server with its SSH terminal beside (a log found changing,
      // or growing): "tail -f" put on that terminal's input line, the window
      // closed; Enter is the user's. Plain "tail -f": every Unix's tail has it.
      const follow = this.canFollow() && row.hasAttribute("data-file");
      contextMenu(e.clientX, e.clientY, [
        { label: "경로 복사", icon: "Copy", hint: row.dataset.name, userHint: true, action: () => void writeClipboard(path) },
        { label: "이 폴더로 이동", icon: "FolderOpen", action: () => goTo(row) },
        ...(follow
          ? [
              {
                label: "터미널에서 끝부분 계속 보기",
                icon: "SquareTerminal",
                hint: "tail -f",
                // The results kept when it could not go to the terminal (a busy
                // prompt, a "!" in the name). Once there, the window closed and
                // the keyboard left with the terminal (closing gives it back to
                // the file list), so Enter runs it.
                action: () => {
                  if (!this.followInTerminal(path)) return;
                  m.close();
                  // Again on the next frame: the tab switch may settle focus after this.
                  const term = this.owner.terminal as { focus?(): void } | undefined;
                  term?.focus?.();
                  requestAnimationFrame(() => term?.focus?.());
                },
              },
            ]
          : []),
      ]);
    });
    const goTo = (row: HTMLElement) => {
      m.close();
      // Once there (a new folder's listing clears the filter first), and
      // only if it is there: not on the folder shown when it could not be read.
      const name = row.dataset.name!;
      void this.load(row.dataset.dir!).then((shown) => {
        if (!shown) return;
        this.filterInput.value = name;
        this.filter = name;
        // A hidden one (".bashrc") would not be listed: hidden files shown, as the button does.
        if (name.startsWith(".") && !Pane.showHidden) {
          Pane.showHidden = true;
          try {
            localStorage.setItem("bx.showHidden", "1");
          } catch {
            // The choice is a convenience only.
          }
          this.owner.onHiddenToggled();
        }
        this.render();
      });
    };
    const list = (path: string) => (this.side === "local" ? api.localList(path) : api.remoteList(this.owner.remoteId, path));
    const found: { entry: FileEntry; dir: string }[] = [];
    /** All that matched (with `top`: more than the MAX kept). */
    let matched = 0;
    /** Kernel views passed over (walkSkips), said with the result. */
    const skipped = new Set<string>();
    let entries = 0;
    let failed = 0;
    /** Why the walk ended early at a failed listing (walkStopsOnFailure). */
    let cut = "";
    let shownAt = 0;
    const show = (done: boolean) => {
      const extra = [
        ...(failed ? [tr(`목록을 읽지 못한 폴더 ${failed}개`)] : []),
        ...(!top && found.length >= MAX ? [tr(`찾은 항목 ${MAX}개에서 멈췄습니다`)] : []),
        ...(newest && matched > MAX ? [tr(`가장 최근 ${MAX}개만 보여 줍니다`)] : []),
        ...(top === "largest" && matched > MAX ? [tr(`가장 큰 ${MAX}개만 보여 줍니다`)] : []),
        // What the files listed take in all: what removing or compressing them frees.
        ...(top === "largest" && found.length ? [tr(`보이는 파일 합계 ${formatBytes(found.reduce((n, f) => n + f.entry.size, 0))}`)] : []),
        ...(entries >= LIMIT ? [tr(`항목 ${LIMIT}개까지 살펴보고 멈췄습니다`)] : []),
        ...(skipped.size ? [tr(`가상 파일 시스템은 건너뛰었습니다: ${userText([...skipped].join(", "))}`)] : []),
      ];
      const count = tr(`찾은 항목 ${matched}개`);
      stateEl.innerHTML = done
        ? `<b>${esc(count)}</b>${extra.length ? ` <span class="muted">${esc(extra.join(" · "))}</span>` : ""}`
        : `<span class="spinner sm"></span> <span>${esc(count)}</span>`;
      listEl.innerHTML = found.length
        ? `<table class="nettools-table"><tbody>${found
            .map(
              ({ entry, dir }) =>
                `<tr class="fs-row" data-dir="${esc(dir)}" data-name="${esc(entry.name)}" data-path="${esc(entry.path)}"${entry.isDir ? "" : " data-file"} title="${esc(tr("이 폴더로 이동"))}"><td class="fs-name" data-i18n-skip>${icon(entry.isDir ? "Folder" : "FileText", 13)}<span>${opts.mark(entry.name)}</span></td><td class="muted small mono" data-i18n-skip>${esc(dir)}</td>${
                  newest ? `<td class="muted small mono fs-when" data-i18n-skip>${formatDate(entry.modified)}</td>` : ""
                }<td>${entry.isDir ? "" : formatBytes(entry.size)}</td></tr>`,
            )
            .join("")}</tbody></table>`
        : done
          ? `<p class="muted">${esc(tr("찾은 항목이 없습니다"))}</p>`
          : "";
    };
    const queue = [folder];
    // The first MAX by `top` of all matched: sorted and cut now and then, not per entry.
    const keepTop = () => {
      found.sort((a, b) => rank(b.entry) - rank(a.entry) || a.entry.path.localeCompare(b.entry.path));
      if (found.length > MAX) found.length = MAX;
    };
    while (queue.length && !stopped && entries < LIMIT && (top || found.length < MAX)) {
      const dir = queue.shift()!;
      let got: FileEntry[];
      try {
        got = await list(dir);
      } catch (err) {
        // The folder asked for itself: said; one inside it: counted.
        if (dir === folder) {
          stateEl.innerHTML = `<span class="danger-text">${esc(errorText(err))}</span>`;
          stopBtn.hidden = true;
          return;
        }
        // Over FTP, or once disconnected: ended here (see walkStopsOnFailure).
        if (this.walkStopsOnFailure()) {
          cut = errorText(err);
          break;
        }
        failed++;
        continue;
      }
      for (const e of got) {
        entries++;
        if (opts.match(e) && (top || found.length < MAX)) {
          matched++;
          found.push({ entry: e, dir });
          if (top && found.length >= MAX * 2) keepTop();
        }
        if (e.isDir && !e.isLink) {
          if (this.walkSkips(e.path)) skipped.add(e.path);
          else queue.push(e.path);
        }
      }
      if (Date.now() - shownAt > 200) {
        shownAt = Date.now();
        if (top) keepTop();
        show(false);
      }
    }
    if (!m.root.isConnected) return;
    stopBtn.hidden = true;
    if (top) keepTop();
    show(true);
    if (stopped) stateEl.insertAdjacentHTML("beforeend", ` <span class="muted">· ${esc(tr("중지했습니다"))}</span>`);
    if (cut) stateEl.insertAdjacentHTML("beforeend", ` <span class="danger-text">· ${esc(tr(`목록을 읽지 못해 멈췄습니다: ${userText(cut)}`))}</span>`);
  }

  /** Compare files as text (a configuration backup with the one on the
   * server): two selected here, or one with what was taken before (a file of
   * the other pane or another tab, or a terminal selection; term.compare). */
  private compareItem(sel: FileEntry[]): MenuItem {
    const usable = (sel.length === 1 || sel.length === 2) && sel.every((s) => !s.isDir);
    if (!usable) return { label: "파일 비교", icon: "Columns2", hint: "파일 1~2개 선택", disabled: true };
    const label = sel.length === 2 ? "선택한 두 파일 비교" : hasPendingDiff() ? "담아 둔 내용과 비교" : "비교할 내용으로 담기";
    // Too big to read for it: said here, as "Edit" does, not after a click.
    if (sel.some((s) => s.size > EDITOR_MAX)) return { label, icon: "Columns2", hint: "5MB 이하만", disabled: true };
    return { label, icon: "Columns2", action: () => void this.compare(sel) };
  }

  private async compare(files: FileEntry[]) {
    if (files.length === 2) {
      const [a, b] = await Promise.all(files.map((f) => this.textOf(f)));
      if (a && b) openDiff(a, b);
      return;
    }
    // The file kept already, unchanged since: compared with itself it would
    // only say "the same". Another server at the same address (a tunnel's
    // port) or the file saved since is another one.
    const key = this.fileKey(files[0]);
    if (pendingTitle() === this.titleOf(files[0]) && takenKey === key) return void toast("이미 담아 둔 파일입니다. 비교할 다른 파일을 고르세요", "info");
    const one = await this.textOf(files[0]);
    if (one) takenKey = key;
    if (one) takeForDiff(one, "비교할 첫 파일을 담았습니다. 비교할 다른 파일을 오른쪽 클릭해 \"담아 둔 내용과 비교\"를 고르세요 (터미널의 선택 영역 비교도 됩니다)");
  }

  /** Which file, where, as it is now: the connection, the path, its size and time. */
  private fileKey(e: FileEntry): string {
    return [this.side === "remote" ? this.owner.remoteId : "local", e.path, e.size, e.modified ?? ""].join("\n");
  }

  /** How a comparison names the file: "host:/path" on the server, the path here. */
  private titleOf(entry: FileEntry): string {
    return this.side === "remote" ? `${this.owner.serverLabel}:${entry.path}` : entry.path;
  }

  /** A file as text for the comparison, named by where it is; null (and
   * said why) when it is too big or not text. */
  private async textOf(entry: FileEntry): Promise<DiffSide | null> {
    const refuse = (why: string, kind: "warn" | "error" = "warn") => {
      // Two phrases: the name kept as written, the reason translated.
      toast(`${userText(entry.name)} — ${why}`, kind, 6000);
      return null;
    };
    if (entry.size > EDITOR_MAX) return refuse("5MB보다 큰 파일은 비교할 수 없습니다");
    try {
      const text = this.side === "remote" ? (await api.remoteReadText(this.owner.remoteId, entry.path)).text : await api.readTextFile(entry.path);
      // The local reading decodes whatever it gets: a binary file shows here.
      if (text.includes("\0")) return refuse("텍스트 파일이 아니라 비교할 수 없습니다");
      return { title: this.titleOf(entry), text };
    } catch (err) {
      return refuse(errorText(err), "error");
    }
  }

  private async op(op: string, path: string, target?: string, isDir?: boolean) {
    if (this.side === "local") await api.localOp(op, path, target);
    else await api.remoteOp(this.owner.remoteId, op, path, target, isDir);
  }

  /** What is wrong with a name for a new or renamed entry in this folder, or
   * null. Asked in the naming dialog (which stays open with what was typed)
   * and once more when it closes (the listing may have changed meanwhile).
   * `self`: the entry renamed, whose own name is no clash. */
  private nameProblem(name: string, self?: FileEntry): string | null {
    if (!name) return "이름을 입력하세요";
    if (name === "." || name === ".." || name.includes("/") || /[\x00-\x1f]/.test(name)) return "쓸 수 없는 이름입니다";
    if (this.side === "local" && !isSafeLocalName(name)) return "Windows에서 쓸 수 없는 이름입니다";
    // Never onto another entry: Windows names ignore case, and so may an FTP
    // server's (it may be a Windows one).
    const fold = this.side === "local" || this.owner.isFtp;
    const key = (n: string) => (fold ? n.toLowerCase() : n);
    if (this.entries.some((e) => e.path !== self?.path && key(e.name) === key(name))) return `같은 이름(${userText(name)})이 이미 있습니다`;
    return null;
  }

  private async mkdir() {
    if (this.side === "local" && !this.path) return toast("드라이브 목록에는 폴더를 만들 수 없습니다", "warn");
    const res = await promptDialog({ title: "새 폴더", label: "폴더 이름", icon: "FolderPlus", confirm: "만들기", validate: (v) => this.nameProblem(v.trim()) });
    const name = res?.value.trim();
    if (!name) return;
    const problem = this.nameProblem(name);
    if (problem) return toast(problem, "warn");
    try {
      await this.op("mkdir", this.join(this.path, name));
      await this.refresh();
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  /** An empty file on the server, then opened in the built-in editor. The
   * server creates it only while the name is free: it never overwrites. */
  private async newFile() {
    const res = await promptDialog({ title: "새 파일", label: "파일 이름", icon: "FilePlus", confirm: "만들기", validate: (v) => this.nameProblem(v.trim()) });
    const name = res?.value.trim();
    if (!name) return;
    const problem = this.nameProblem(name);
    if (problem) return toast(problem, "warn");
    const path = this.join(this.path, name);
    try {
      await this.op("newfile", path);
    } catch (err) {
      return toast(errorText(err), "error");
    }
    await this.refresh();
    this.owner.openEditor({ name, path, isDir: false, isLink: false, size: 0, modified: null, perm: null });
  }

  /** Drive roots in the local drive list cannot be renamed or deleted. */
  private inDriveList() {
    return this.side === "local" && this.path === "";
  }

  private async rename(entry: FileEntry) {
    if (this.inDriveList()) return toast("드라이브는 이름을 바꿀 수 없습니다", "warn");
    // Its own name unchanged closes the dialog with nothing to do.
    const problemOf = (name: string) => (name === entry.name ? null : this.nameProblem(name, entry));
    const res = await promptDialog({ title: "이름 바꾸기", label: "새 이름", value: entry.name, confirm: "바꾸기", validate: (v) => problemOf(v.trim()) });
    const name = res?.value.trim();
    if (!name || name === entry.name) return;
    const problem = problemOf(name);
    if (problem) return toast(problem, "warn");
    try {
      await this.op("rename", entry.path, this.join(this.parent(entry.path), name));
      await this.refresh();
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  /** chmod on the server (SFTP): one mode for every selected entry, nothing
   * inside a folder. Three digits leave setuid, setgid and sticky as they
   * are (the backend keeps them); four set them too. */
  private chmod(entries: FileEntry[]) {
    const start = modeOf(entries[0].perm) ?? (entries[0].isDir ? 0o755 : 0o644);
    // One entry: its own special bits as the fourth digit. Several: three
    // digits, so each keeps its own (one's setuid is not copied to the rest).
    const startDigits = entries.length === 1 && start & 0o7000 ? 4 : 3;
    const octal = (mode: number, digits: number) => mode.toString(8).padStart(digits, "0");
    const who = [["소유자(u)", 6], ["그룹(g)", 3], ["기타(o)", 0]] as const;
    const what = [["읽기(r)", 4], ["쓰기(w)", 2], ["실행(x)", 1]] as const;
    const m = modal({
      title: "권한 변경",
      icon: "LockKeyhole",
      body: `<form class="form" data-form>
          <p class="muted small">${entries.length === 1 ? `<b data-i18n-skip>${esc(entries[0].name)}</b>` : `<span>${entries.length}개 항목</span> · <span>선택한 항목 모두에 같은 권한을 적용합니다</span>`}</p>
          <table class="chmod-grid">
            <thead><tr><th></th>${what.map(([label]) => `<th>${label}</th>`).join("")}</tr></thead>
            <tbody>${who
              .map(([label, shift]) => `<tr><th>${label}</th>${what.map(([, bit]) => `<td><input type="checkbox" data-bit="${bit << shift}"/></td>`).join("")}</tr>`)
              .join("")}</tbody>
          </table>
          <label class="field chmod-mode"><span>8진수</span><input name="mode" class="mono" inputmode="numeric" maxlength="4" spellcheck="false" autocomplete="off"/></label>
          <p class="muted small">세 자리(755)면 setuid·setgid·sticky 비트는 그대로 두고, 네 자리(4755, 0755)면 함께 바꿉니다. 폴더 안의 항목은 바뀌지 않습니다.</p>
          ${entries.some((e) => e.isLink) ? `<p class="muted small">링크는 링크가 가리키는 대상의 권한이 바뀝니다.</p>` : ""}
        </form>`,
      footer: `<button class="btn" data-close>취소</button><button class="btn btn-primary" data-ok>적용</button>`,
    });
    const form = m.root.querySelector<HTMLFormElement>("[data-form]")!;
    const input = form.querySelector<HTMLInputElement>("[name=mode]")!;
    const boxes = [...form.querySelectorAll<HTMLInputElement>("[data-bit]")];
    const valid = (text: string) => /^[0-7]{3,4}$/.test(text);
    const showBits = (mode: number) => boxes.forEach((b) => (b.checked = (mode & Number(b.dataset.bit)) !== 0));
    // Typed digits tick the boxes; ticking a box rewrites the digits (keeping
    // a typed fourth, special digit).
    input.addEventListener("input", () => {
      const ok = valid(input.value.trim());
      input.classList.toggle("invalid", !ok && input.value.trim() !== "");
      if (ok) showBits(parseInt(input.value.trim(), 8));
    });
    boxes.forEach((b) =>
      b.addEventListener("change", () => {
        const text = input.value.trim();
        // Only a valid fourth digit is kept; anything else falls back to three
        // digits (special bits left as they are), never to a "0…" that clears them.
        const four = valid(text) && text.length === 4;
        const special = four ? parseInt(text, 8) & 0o7000 : 0;
        const bits = boxes.reduce((acc, x) => acc | (x.checked ? Number(x.dataset.bit) : 0), 0);
        input.value = octal(special | bits, four ? 4 : 3);
        input.classList.remove("invalid");
      }),
    );
    input.value = octal(startDigits === 4 ? start : start & 0o777, startDigits);
    showBits(start);
    setTimeout(() => input.select(), 40);
    const submit = async () => {
      const mode = input.value.trim();
      if (!valid(mode)) {
        input.classList.add("invalid");
        return void toast("권한은 8진수 3~4자리로 입력하세요 (예: 755)", "warn");
      }
      m.close();
      let changed = 0;
      let failed = false;
      for (const e of entries) {
        try {
          await this.op("chmod", e.path, mode);
          changed++;
        } catch (err) {
          // As a failed delete says it: which one, and of several, how far it
          // got (the one that failed is among those left). No "changed" toast
          // then: it would read as if all were.
          failed = true;
          toast(
            `${userText(e.name)} 권한 변경 실패: ${errorText(err)}${entries.length > 1 ? ` · ${changed}개 바꿈, ${entries.length - changed}개 남김` : ""}`,
            "error",
            8000,
          );
          break;
        }
      }
      if (!failed) toast(`권한을 ${mode}(으)로 바꿨습니다`, "success", 2500);
      await this.refresh();
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void submit();
    });
    m.root.querySelector("[data-ok]")!.addEventListener("click", () => void submit());
  }

  private async remove(entries: FileEntry[]) {
    if (this.inDriveList()) return toast("드라이브 전체는 삭제할 수 없습니다", "warn");
    const dirs = entries.filter((e) => e.isDir).length;
    const what = entries.length === 1 ? `<b data-i18n-skip>${esc(entries[0].name)}</b>` : `${entries.length}개 항목`;
    const ok = await confirmDialog({
      title: "삭제",
      // On the server: gone for good. On this PC: into the Recycle Bin
      // (remote.rs recycle), where the shell asks first if there is none.
      message:
        this.side === "remote"
          ? `${what}을(를) 영구히 삭제합니다.${dirs ? "<br>폴더는 안의 내용까지 모두 삭제됩니다." : ""}<br>서버에서 삭제하며 되돌릴 수 없습니다.`
          : `${what}을(를) 휴지통으로 보냅니다.${dirs ? "<br>폴더는 안의 내용까지 함께 휴지통으로 갑니다." : ""}<br>휴지통이 없는 곳(네트워크 드라이브 등)이면 Windows가 영구 삭제할지 먼저 묻습니다.`,
      confirm: "삭제",
      danger: true,
    });
    if (!ok) return;
    let done = 0;
    for (const e of entries) {
      try {
        await this.op("delete", e.path, undefined, e.isDir);
        done++;
      } catch (err) {
        // Which one failed, and of several, how far it got: the rest are
        // left alone (nothing more is deleted after a failure); the one that
        // failed is among those left.
        const left = entries.length - done;
        toast(
          `${userText(e.name)} 삭제 실패: ${errorText(err)}${entries.length > 1 ? ` · ${done}개 삭제함, ${left}개 남김` : ""}`,
          "error",
          8000,
        );
        break;
      }
    }
    await this.refresh();
  }
}

/** Same limit as the backend's built-in editor. */
const EDITOR_MAX = 5 * 1024 * 1024;

/** User names typed at a login prompt that then worked, by protocol and
 * lower-case host, the one used last first: filled in the next time that
 * server asks for one (a Telnet session's FTP has no saved user name). Never
 * a password. At most TYPED_USERS_MAX servers. */
const TYPED_USERS = "bx.typedUsers";
const TYPED_USERS_MAX = 50;
/** One server: protocol, lower-case host and port (two servers on one host are two). */
const typedUserKey = (protocol: string, host: string, port: number | null) => `${protocol}:${host.trim().toLowerCase()}:${port ?? ""}`;
function readTypedUsers(): [string, string][] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(TYPED_USERS) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((e: unknown): [string, string][] => (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "string" ? [[e[0], e[1]]] : []));
  } catch {
    return [];
  }
}
function typedUserFor(s: Pick<Session, "protocol" | "host" | "port">): string {
  const key = typedUserKey(s.protocol, s.host, s.port);
  return readTypedUsers().find(([k]) => k === key)?.[1] ?? "";
}
function rememberTypedUser(s: Pick<Session, "protocol" | "host" | "port">, user: string) {
  const key = typedUserKey(s.protocol, s.host, s.port);
  const latest: [string, string] = [key, user];
  const next = [latest, ...readTypedUsers().filter(([k]) => k !== key)].slice(0, TYPED_USERS_MAX);
  try {
    localStorage.setItem(TYPED_USERS, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the name is only a convenience.
  }
}

export class FilesView implements View, EditorHost {
  el: HTMLElement;
  /** Which server the folder bookmarks belong to (see BOOKMARKS). */
  get bookmarkKey(): string {
    const s = this.session;
    const family = s.protocol === "sftp" ? "sftp" : "ftp";
    return `${family}://${this.loginUser}@${s.host.trim().toLowerCase()}:${s.port ?? defaultPort(s.protocol, s.options)}`;
  }
  /** An FTP or FTPS server (its file names may ignore case: a Windows server). */
  get isFtp(): boolean {
    return this.session.protocol === "ftp" || this.session.protocol === "ftps";
  }
  /** The server as a comparison names a file of it ("host:/path"). */
  get serverLabel(): string {
    return this.session.host.trim();
  }
  /** Permissions can be set on this server (SFTP; FTP has no standard command). */
  get canChmod(): boolean {
    return this.session.protocol === "sftp";
  }
  /** Opened beside an SSH terminal (SFTP): a refused save can be done with
   * sudo there, a file checked there. */
  get hasShellBeside(): boolean {
    return this.session.protocol === "sftp" && typeof (this.terminal as { sudoCopy?: unknown } | undefined)?.sudoCopy === "function";
  }

  /** The login's home folder on the server, as it said when connected. */
  get home(): string {
    return this.userHome;
  }

  /** A command about the file at `path` put on the SSH terminal's input line
   * ("{}" in it is the quoted path), and `said` told once it is there. */
  offerInTerminal(command: string, path: string, sudo: boolean, said: string): boolean {
    const term = this.terminal as (View & { offerCheck?(command: string, path: string, sudo: boolean): boolean }) | undefined;
    if (!term?.offerCheck) return void toast("옆에 SSH 터미널이 없어 명령을 넣을 수 없습니다", "warn", 5000), false;
    if (!term.offerCheck(command, path, sudo)) return false;
    toast(said, "info", 8000);
    return true;
  }

  /** The SFTP login is root's (a command on its server needs no sudo). */
  get asRoot(): boolean {
    return this.loginUser === "root";
  }

  /** The login the server sees: the credential's user when the session names none. */
  private get loginUser(): string {
    const s = this.session;
    return s.username || (s.credentialId ? (store.credentials.find((c) => c.id === s.credentialId)?.username ?? "") : "");
  }

  /** The editor's text saved as a copy in the user's home folder (made
   * owner-only before anything is written to it), and "sudo cp copy file &&
   * rm copy" put on the SSH terminal's input line for the user to run; for
   * sudoers, checked and rolled back as installFor says; for a
   * system unit file, "&& sudo systemctl daemon-reload" after it. */
  async sudoSave(path: string, text: string, bom: boolean) {
    const term = this.terminal as (View & { sudoCopy?(from: string, to: string, steps?: { install?: (copy: string, file: string) => string; then?: string; status?: string }): boolean }) | undefined;
    if (!term?.sudoCopy) return;
    if (this.state !== "connected") return void toast("서버에 연결된 다음 열 수 있습니다", "warn");
    const name = (path.split("/").pop() || "file").replace(/[^\w.-]/g, "_");
    const copy = `${this.userHome.replace(/\/+$/, "")}/.bananaconn-save-${crypto.randomUUID().slice(0, 8)}-${name}`;
    // Only a copy this made is taken away again (a name already there, made
    // by something else, is left alone).
    let made = false;
    try {
      await api.remoteOp(this.remoteId, "newfile", copy);
      made = true;
      await api.remoteOp(this.remoteId, "chmod", copy, "600");
      await api.remoteWriteText(this.remoteId, copy, text, bom, null, true);
    } catch (err) {
      if (made) api.remoteOp(this.remoteId, "delete", copy).catch(() => {});
      return void toast(`사본을 만들지 못했습니다: ${errorText(err)}`, "error", 8000);
    }
    const reload = unitReloadFor(path, this.userHome);
    // After a system unit's reload, its status (as the editor's "daemon-reload 넣기").
    const unit = reload?.system ? statusUnitOf(path) : null;
    const steps = { install: installFor(path, text) ?? undefined, then: reload?.system ? reload.command : undefined, status: unit?.name };
    if (!term.sudoCopy(copy, path, steps)) return void api.remoteOp(this.remoteId, "delete", copy).catch(() => {});
    // Not run (or refused by sudo), the copy stays: said, as it holds the text.
    if (steps.install)
      return void toast(
        `터미널에 sudo 명령을 넣었습니다. Enter를 누르고 비밀번호를 입력하면 visudo 검사를 통과한 경우에만 저장됩니다(실패하면 파일은 그대로입니다). 그다음 편집기에서 다시 읽어 확인하세요. 저장되지 않았으면 사본 ${userText(copy)}을(를) 지우세요`,
        "info",
        15_000,
      );
    toast(`터미널에 sudo 명령을 넣었습니다. Enter를 누르고 비밀번호를 입력하면 저장됩니다. 그다음 편집기에서 다시 읽어 확인하세요. 실행하지 않으면 사본 ${userText(copy)}을(를) 지우세요`, "info", 15_000);
  }

  /** Where a link leads can be asked (SFTP's readlink; FTP's LIST does not say). */
  get canReadLinks(): boolean {
    return this.session.protocol === "sftp";
  }
  state: ViewState = "connecting";
  remoteId = crypto.randomUUID();
  /** Stable for the view's lifetime (remoteId changes on reconnect). */
  private readonly viewKey = crypto.randomUUID().slice(0, 8);
  /** A password typed at the prompt, saved to the vault once it worked. */
  private pendingCredential: string | null = null;
  /** The user name typed in the login dialog (the session had none): while it
   * is still the session's, a failed login asks for it again as well as the
   * password, and one that works is remembered for this server. A name the
   * session got otherwise later (a saved one) is not taken for it. */
  private typedUser: string | null = null;
  private get usingTypedUser(): boolean {
    return this.typedUser !== null && this.typedUser === this.session.username;
  }
  /** A key passphrase typed at the prompt, saved to the session's key
   * credential once it opened the key and the login went through. */
  private pendingPassphrase: string | null = null;
  /** Built-in editor tabs using this connection. */
  private editors = new Set<EditorView>();
  /** Files whose editor is being created (CodeMirror still loading). */
  /** Editors whose code is loading, by path, with the line last asked for
   * meanwhile (a second "path:40:" clicked before the first opened). */
  private editorsLoading = new Map<string, number | undefined>();
  private localPane: Pane;
  private remotePane: Pane;
  private remoteHome = "/";
  /** The account's own home folder as the server says (not a session's start folder). */
  private userHome = "/tmp";
  private localHome = "";
  private queue: Job[] = [];
  /** Jobs queued or running, kept in step with every status change so the
   * counter does not scan the whole queue after each of 500 transfers. */
  private active = 0;
  private running = false;
  private jobsEl: HTMLElement;
  private overlay: HTMLElement;
  private disposed = false;
  /** The user gave the current attempt up (a login or key passphrase not
   * given, a server key or certificate not trusted): not a failure in its history. */
  private gaveUp = false;
  private unsubscribeLang: () => void = () => {};
  private editing: EditWatch[] = [];
  private editTimer = 0;
  private polling = false;
  /** Remote paths whose edit is being prepared (download + open). */
  private opening = new Set<string>();
  /** The session's notes button in the bar. */
  private notes: ReturnType<typeof notesButton>;

  constructor(
    private session: Session,
    private ws: Workspace,
    /** The terminal this was opened beside (an SSH tab's SFTP), for "cd here";
     * or the one opened from its "SSH 터미널" button. */
    public terminal?: View & { cdTo?(path: string): void },
    /** Opens an SSH terminal to this server beside this view and links it (main's). */
    private openShell?: (s: Session, files: FilesView) => void,
  ) {
    routeProgress();
    const p = PROTOCOLS[session.protocol];
    this.el = h(
      "div",
      { class: "view files-view" },
      `<div class="view-bar">
         <span class="proto-chip" style="--proto:${p.color}">${icon(p.icon, 14)}${p.label}</span>
         ${viewEndpointHtml(endpointParts(session))}
         <span class="view-state" data-state></span>
         <div class="editing" hidden></div>
         <div class="view-actions">
           ${
             session.protocol === "sftp" && !terminal && openShell
               ? `<button class="tool" data-act="shell" title="같은 서버·계정으로 SSH 터미널을 옆에 엽니다. 열면 원격 폴더를 오른쪽 클릭해 터미널을 그 폴더로 이동(cd)할 수 있습니다">${icon("SquareTerminal", 15)}<span class="minor">SSH 터미널</span></button>`
               : ""
           }
           <button class="tool" data-act="reconnect" title="다시 연결">${icon("RotateCw", 15)}<span class="minor">다시 연결</span></button>
         </div>
       </div>
       <div class="panes"></div>
       <section class="transfers collapsed">
         <header><button class="transfers-toggle" title="올리기·내려받기 목록 펼치기·접기" aria-expanded="false">${icon("ChevronRight", 14)}<span>전송</span><b data-count>0</b></button>
           <button class="tool" data-clear title="완료된 항목 지우기">${icon("Eraser", 14)}<span>완료된 항목 지우기</span></button></header>
         <div class="transfer-list"></div>
         <p class="transfer-empty">아직 전송한 파일이 없습니다. 파일을 골라 업로드·다운로드를 누르거나, 반대쪽 목록으로 끌어다 놓으세요.</p>
       </section>
       <div class="view-overlay" hidden></div>`,
    );
    this.localPane = new Pane("local", this);
    this.remotePane = new Pane("remote", this);
    // Rows hold words kept from the page translation (a link's badge): drawn
    // again once a new language is in place.
    // A quick tab's name as this app made it ("web · Files"), followed into
    // the new language; a name the user gave stays as it is.
    let named = session.id.startsWith("quick-") ? { server: fileTabServer(session.name), as: session.name } : null;
    this.unsubscribeLang = onLanguageApplied(() => {
      if (this.disposed) return;
      this.localPane.render();
      this.remotePane.render();
      if (named?.server != null && this.session.name === named.as) {
        this.session.name = fileTabName(named.server);
        named = { server: named.server, as: this.session.name };
        this.ws.changed();
      }
    });
    const panes = this.el.querySelector(".panes")!;
    panes.append(this.localPane.el, this.remotePane.el);
    this.jobsEl = this.el.querySelector(".transfer-list")!;
    this.jobsEl.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      const id = t.closest<HTMLElement>("[data-job]")?.dataset.job;
      if (!id) return;
      if (t.closest("[data-cancel]")) return this.cancelJob(id);
      const j = this.queue.find((x) => x.id === id);
      if (j && t.closest("[data-open]")) openWithDefaultApp(j.dest).catch((err) => toast(errorText(err), "error"));
      else if (j && t.closest("[data-reveal]")) revealInExplorer(j.dest).catch((err) => toast(errorText(err), "error"));
    });
    // A downloaded file's row, double-clicked: the file opened.
    this.jobsEl.addEventListener("dblclick", (e) => {
      const t = e.target as HTMLElement;
      if (t.closest("button")) return;
      const j = this.queue.find((x) => x.id === t.closest<HTMLElement>("[data-job]")?.dataset.job);
      if (j?.status === "done" && j.direction === "download" && !j.isDir) openWithDefaultApp(j.dest).catch((err) => toast(errorText(err), "error"));
    });
    this.overlay = this.el.querySelector(".view-overlay")!;
    // The saved session's notes, while it has any (sessionNotes.ts).
    this.notes = notesButton(session.id, (s) => this.ws.editHandler?.(s));
    this.el.querySelector(".view-actions")!.prepend(this.notes.el);
    this.el.querySelector('[data-act="reconnect"]')!.addEventListener("click", () => this.reconnect());
    // Its terminal shown again while its tab is open; another one opened after it closed.
    this.el.querySelector('[data-act="shell"]')?.addEventListener("click", () => {
      const open = this.terminal && this.ws.tabs.some((t) => t.view === this.terminal);
      if (open) this.ws.focusView(this.terminal!);
      else this.openShell?.(this.session, this);
    });
    this.el.querySelector(".transfers-toggle")!.addEventListener("click", () => this.showTransfers(this.el.querySelector(".transfers")!.classList.contains("collapsed")));
    this.el.querySelector("[data-clear]")!.addEventListener("click", () => {
      this.queue = this.queue.filter((j) => {
        const keep = j.status === "queued" || j.status === "running";
        if (!keep) {
          j.el.remove();
          jobs.delete(j.id);
        }
        return keep;
      });
      this.updateCount();
    });
    void this.init();
  }

  pane(side: Side) {
    return side === "local" ? this.localPane : this.remotePane;
  }

  /** Drag data type naming this view and the pane a file drag started in. */
  dragType(side: Side) {
    return `application/x-bananaconn-files-${this.viewKey}-${side}`;
  }

  closeWarning(): string | null {
    const pending = this.active;
    const dirty = [...this.editors].filter((e) => e.dirty).length;
    const parts = [
      pending ? `전송 ${pending}건이 끝나지 않았습니다` : "",
      this.editing.length ? `내 PC 앱으로 편집 중인 파일 ${this.editing.length}개가 있습니다` : "",
      dirty ? `편집기에 저장하지 않은 파일 ${dirty}개가 있습니다(이 탭을 닫으면 서버에 저장할 수 없습니다)` : "",
    ];
    // " · " between them: the lookup translates each part (not at commas).
    return parts.filter(Boolean).join(" · ") || null;
  }

  // ---- built-in editor ------------------------------------------------------------

  get closed() {
    return this.disposed;
  }

  /** A path asked for before the connection was up; the latest one only. */
  private pendingPath: { path: string; line?: number; download?: boolean } | null = null;

  /** A server path named elsewhere (a path clicked in the terminal beside):
   * a folder opened in the server pane, a file in the editor; with
   * `download`, sent to the folder open on the PC side instead (the same
   * transfer as dragging it there: asks before overwriting). Kept until this
   * tab is connected when it is still connecting. */
  openPath(path: string, line?: number, download = false) {
    if (this.state === "connecting") {
      this.pendingPath = { path, line, download };
      return;
    }
    // Down or failed: said now, not opened whenever it is reconnected later.
    if (this.state !== "connected") return void toast("서버에 연결된 다음 열 수 있습니다", "warn");
    void this.showPath(path, line, download);
  }

  /** `line`: a file's line to show (grep's "path:12:"). */
  private async showPath(path: string, line?: number, download = false) {
    let entry: FileEntry | null | undefined;
    try {
      // Over SFTP the path itself (its folder may be one that can be passed
      // through but not listed, as a home folder of mode 711); else its
      // folder's listing.
      if (this.canReadLinks) entry = await api.remoteStat(this.remoteId, path);
      else {
        const dir = path.slice(0, path.lastIndexOf("/")) || "/";
        entry = (await api.remoteList(this.remoteId, dir)).find((e) => e.path === path);
      }
    } catch (err) {
      return void toast(errorText(err), "error");
    }
    if (this.disposed) return;
    if (!entry) return void toast(`서버에 없는 경로입니다: ${userText(path)}`, "warn", 5000);
    if (download) {
      this.ws.focusView(this);
      // Where it went said once this request queued it (send may skip it, or
      // the overwrite question be cancelled; it tells those itself).
      const queued = { count: 0, dir: "" };
      await this.send("remote", [entry], queued);
      if (queued.count) toast(`내 PC의 ${userText(queued.dir)} 폴더로 받습니다`, "info", 4000);
      return;
    }
    if (entry.isDir) {
      await this.remotePane.load(path);
      return void this.ws.focusView(this);
    }
    if (entry.size > EDITOR_MAX) return void toast("5MB보다 큰 파일은 편집기로 열 수 없습니다", "warn");
    this.openEditor(entry, line);
  }

  /** `line`: shown once it is open (1-based). */
  openEditor(entry: FileEntry, line?: number) {
    if (this.state !== "connected") return toast("서버에 연결된 다음 열 수 있습니다", "warn");
    const open = [...this.editors].find((e) => e.path === entry.path);
    if (open) {
      this.ws.focusView(open);
      if (line) open.goToLine(line);
      return;
    }
    if (this.editorsLoading.has(entry.path)) {
      if (line) this.editorsLoading.set(entry.path, line);
      return;
    }
    const tabSession: Session = { ...this.session, id: `quick-${crypto.randomUUID()}`, name: entry.name };
    // CodeMirror loads with the first editor.
    this.editorsLoading.set(entry.path, line);
    import("./editor")
      .then(({ EditorView }) => {
        if (this.disposed) return;
        const editor = new EditorView(tabSession, this.ws, this, entry.path);
        const latest = this.editorsLoading.get(entry.path);
        if (latest) editor.goToLine(latest);
        this.editors.add(editor);
        this.ws.add(tabSession, editor);
      }, (err) => toast(errorText(err), "error"))
      .finally(() => this.editorsLoading.delete(entry.path));
  }

  /** The editor read `path` (offered again under the bookmark button), or
   * could not (taken off that list: a file since removed or refused). */
  editorRead(path: string, ok: boolean) {
    noteRecentEdit(this.bookmarkKey, path, !ok);
  }

  editorClosed(editor: EditorView) {
    this.editors.delete(editor);
  }

  refreshRemote() {
    this.remotePane.refresh();
  }

  // ---- edit remote files in a local app -----------------------------------------

  /**
   * Download a remote file to a private temp folder, open it with its default
   * Windows app, and upload it again whenever it is saved. A save is detected
   * once the modification time changes and then stays put for a second (editors
   * often write in several steps).
   */
  async editRemote(entry: FileEntry) {
    if (this.state !== "connected") return;
    if (this.editing.some((w) => w.remote === entry.path) || this.opening.has(entry.path))
      return toast("이미 편집 중인 파일입니다", "info");
    if (!isSafeLocalName(entry.name)) return toast("Windows에서 쓸 수 없는 파일 이름이라 편집으로 열 수 없습니다", "warn");
    if (entry.size > 50 * 1024 * 1024) return toast("50MB보다 큰 파일은 편집으로 열 수 없습니다. 다운로드하세요.", "warn");
    this.opening.add(entry.path);
    let local = "";
    try {
      local = await api.editTempPath(entry.name);
      await api.transfer({ id: this.remoteId, transferId: crypto.randomUUID(), direction: "download", remotePath: entry.path, localPath: local, isDir: false });
      const [mtime] = await api.localStat(local);
      await openWithDefaultApp(local);
      // Watch only once the editor actually opened; a failed open leaves nothing behind.
      if (this.disposed) throw new Error("탭이 닫혔습니다");
      this.editing.push({ remote: entry.path, local, name: entry.name, mtime, pending: 0, upload: null, stopping: false, failedAt: 0, failedOn: "" });
      toast(`${userText(entry.name)} 을(를) 열었습니다. 저장하면 서버에 자동으로 올립니다.`, "success", 5000);
      this.renderEditing();
      this.ensureEditTimer();
    } catch (err) {
      if (local) api.editTempRelease(local).catch(() => {});
      if (!this.disposed) toast(errorText(err), "error");
    } finally {
      this.opening.delete(entry.path);
    }
  }

  private ensureEditTimer() {
    if (this.editTimer || !this.editing.length) return;
    this.editTimer = window.setInterval(() => this.pollEdits(), 1000);
  }

  private async pollEdits() {
    // One poll at a time, and only while connected: uploads resume after a reconnect.
    if (this.polling || this.disposed || this.state !== "connected") return;
    this.polling = true;
    try {
      await this.pollEditsOnce();
    } finally {
      this.polling = false;
    }
  }

  private async pollEditsOnce() {
    for (const w of [...this.editing]) {
      if (this.disposed || this.state !== "connected") return;
      if (w.upload || w.stopping || !this.editing.includes(w)) continue;
      let mtime: number;
      try {
        [mtime] = await api.localStat(w.local);
      } catch {
        continue; // file briefly missing while an editor replaces it
      }
      if (mtime === w.mtime) {
        w.pending = 0;
        continue;
      }
      // Wait for the timestamp to settle before uploading.
      if (w.pending !== mtime) {
        w.pending = mtime;
        continue;
      }
      // This version failed on this connection already: not sent again on
      // its own (each try is a transfer, over FTP a login); a new save, the
      // toast's "다시 시도" or a reconnect sends it.
      if (w.failedAt === mtime && w.failedOn === this.remoteId) continue;
      const upload = (async () => {
        try {
          await api.transfer({ id: this.remoteId, transferId: crypto.randomUUID(), direction: "upload", remotePath: w.remote, localPath: w.local, isDir: false });
          w.mtime = mtime;
          w.failedAt = 0;
          if (this.disposed) return;
          toast(`${userText(w.name)} 변경 내용을 서버에 저장했습니다`, "success");
          this.remotePane.refresh();
        } catch (err) {
          // Told once; sent again only when asked (or saved again).
          w.failedAt = mtime;
          w.failedOn = this.remoteId;
          if (!this.disposed && this.state === "connected")
            toast(`${userText(w.name)} 업로드 실패: ${errorText(err)} (저장한 내용은 내 PC에 남아 있습니다. 다시 저장하거나 '다시 시도'를 누르면 올립니다)`, "error", 15_000, {
              label: "다시 시도",
              run: () => {
                if (w.failedAt !== mtime) return;
                w.failedAt = 0;
                void this.pollEdits();
              },
            });
        } finally {
          w.upload = null;
          w.pending = 0;
        }
      })();
      w.upload = upload;
      await upload;
    }
  }

  private async stopEditing(remote: string) {
    const w = this.editing.find((x) => x.remote === remote);
    // A second click while the first is still asking or uploading does nothing.
    if (!w || w.stopping) return;
    // From here the poll leaves this file alone, so it cannot start a second
    // upload of the same file or upload a temp file that is being released.
    w.stopping = true;
    try {
      // An upload the poll already started finishes first; it may make the
      // question below unnecessary.
      if (w.upload) await w.upload;
      // Saved in the editor but not uploaded yet (settling, failed, offline)?
      const [mtime] = await api.localStat(w.local).catch(() => [w.mtime] as [number]);
      if (mtime !== w.mtime) {
        const choice = await choiceDialog({
          title: "올리지 않은 변경이 있습니다",
          icon: "TriangleAlert",
          message: `<b data-i18n-skip>${esc(w.name)}</b>에 서버로 아직 올리지 않은 변경이 있습니다. 감시를 끝내면 내 PC의 임시 파일도 지워집니다.`,
          choices: [
            ...(this.state === "connected" ? [{ value: "upload", label: "올리고 끝내기" }] : []),
            { value: "discard", label: "버리고 끝내기", kind: "danger" as const },
          ],
        });
        if (!choice) return;
        if (choice === "upload") {
          try {
            await api.transfer({ id: this.remoteId, transferId: crypto.randomUUID(), direction: "upload", remotePath: w.remote, localPath: w.local, isDir: false });
            toast(`${userText(w.name)} 변경 내용을 서버에 저장했습니다`, "success");
            this.remotePane.refresh();
          } catch (err) {
            // Watched on, but this version not sent again on its own (as a
            // failed upload of the poll): a new save or a reconnect sends it.
            w.failedAt = mtime;
            w.failedOn = this.remoteId;
            return toast(`${userText(w.name)} 업로드 실패: ${errorText(err)} (감시를 계속합니다)`, "error", 8000);
          }
        }
      }
      if (!this.editing.includes(w)) return;
      api.editTempRelease(w.local).catch(() => {});
      this.editing = this.editing.filter((x) => x !== w);
      if (!this.editing.length && this.editTimer) {
        clearInterval(this.editTimer);
        this.editTimer = 0;
      }
      this.renderEditing();
    } finally {
      w.stopping = false;
      // If the tab was closed while the dialog was open, an early return above
      // (cancel, or upload failure) would leave the temp file behind, since
      // dispose() deliberately left this stopping watch to us. Release it now.
      if (this.disposed) {
        api.editTempRelease(w.local).catch(() => {});
        this.editing = this.editing.filter((x) => x !== w);
      }
    }
  }

  private renderEditing() {
    const box = this.el.querySelector<HTMLElement>(".editing")!;
    box.hidden = !this.editing.length;
    box.innerHTML = this.editing
      .map(
        (w) => `<span class="edit-chip" title="${esc(userText(w.remote))}">${icon("ExternalLink", 13)}<span data-i18n-skip>${esc(w.name)}</span>
          <button class="tool" data-stop="${esc(w.remote)}" title="편집 감시 끝내기">${icon("X", 12)}</button></span>`,
      )
      .join("");
    box.querySelectorAll<HTMLElement>("[data-stop]").forEach((b) => b.addEventListener("click", () => this.stopEditing(b.dataset.stop!)));
  }

  onHiddenToggled() {
    for (const p of [this.localPane, this.remotePane]) {
      p.syncHiddenButton();
      p.render();
    }
  }

  title() {
    return this.session.name || endpoint(this.session);
  }

  status(): StatusInfo {
    // Queued and running together: those not finished yet.
    const running = this.active;
    return {
      protocol: this.session.protocol,
      endpoint: endpoint(this.session),
      state: this.state,
      detail: running ? `남은 전송 ${running}건` : userText(this.remotePane.path),
      detailTip: running ? "아직 끝나지 않은 전송" : "원격 서버에서 보고 있는 폴더",
    };
  }

  focus() {
    this.remotePane.el.focus();
  }

  goHome(side: Side) {
    if (side === "local") this.localPane.load(this.localHome);
    else this.remotePane.load(this.remoteHome);
  }

  private async init() {
    // connect() handles its own errors; this guards localHome()/local load so a
    // failure there shows the retry overlay instead of a silently dead tab.
    try {
      this.localHome = await api.localHome();
      await this.localPane.load(this.localHome);
      await this.connect({});
    } catch (err) {
      if (!this.disposed) this.fail(errorText(err));
    }
  }

  private setState(s: ViewState) {
    this.state = s;
    const el = this.el.querySelector<HTMLElement>("[data-state]")!;
    // The same word as the status bar's (it said "끊김" here, "종료됨" there).
    el.textContent = STATE_TEXT[s];
    el.dataset.state = s;
    this.ws.changed();
  }

  private async connect(extra: ConnectExtra) {
    this.gaveUp = false;
    this.setState("connecting");
    this.showOverlay("connecting");
    const rid = this.remoteId;
    try {
      const res = await api.remoteConnect({
        id: rid,
        protocol: this.session.protocol as "sftp" | "ftp" | "ftps",
        host: this.session.host,
        port: this.session.port,
        username: this.session.username,
        credentialId: this.session.credentialId,
        activeMode: !!this.session.options.activeMode,
        ftpsMode: this.session.options.ftpsMode === "implicit" ? "implicit" : "explicit",
        allowInvalidCert: !!this.session.options.allowInvalidCert,
        trustedCert: (this.session.options.trustedCert as string) || undefined,
        proxy: proxyOf(this.session),
        ...extra,
      });
      // Closed or reconnected while connecting: drop the orphaned connection.
      if (this.disposed || rid !== this.remoteId) {
        api.remoteDisconnect(rid).catch(() => {});
        return;
      }
      this.remoteHome = (this.session.options.startPath as string) || res.home;
      this.userHome = res.home;
      this.overlay.hidden = true;
      this.setState("connected");
      if (res.banner) toast(res.banner, "info");
      // A user name typed for it that worked: offered the next time this
      // server asks (a Telnet session's FTP, which has no saved user name).
      if (this.usingTypedUser && this.session.username) rememberTypedUser(this.session, this.session.username);
      // The typed password worked: only now is it worth keeping.
      if (this.pendingCredential !== null) {
        const pw = this.pendingCredential;
        this.pendingCredential = null;
        await this.saveCredential(pw);
      }
      if (this.pendingPassphrase !== null) {
        const pass = this.pendingPassphrase;
        this.pendingPassphrase = null;
        await this.savePassphrase(pass);
      }
      // Jobs queued before a reconnect continue on the new connection.
      this.pump();
      await this.remotePane.load(this.remoteHome);
      // A path asked for while this tab was still connecting (a terminal's).
      const waiting = this.pendingPath;
      this.pendingPath = null;
      if (waiting && !this.disposed && rid === this.remoteId) void this.showPath(waiting.path, waiting.line, waiting.download);
    } catch (err) {
      if (this.disposed || rid !== this.remoteId) return;
      await this.handleConnectError(errorText(err), extra);
    }
  }

  private async handleConnectError(msg: string, extra: ConnectExtra) {
    this.pendingCredential = null;
    this.pendingPassphrase = null;
    // The session's key is encrypted and its passphrase is not in the vault
    // (or the one typed was wrong). It is checked on this PC, so asking again
    // sends nothing to the server.
    if (msg === "NEED_PASSPHRASE" || msg === "BAD_PASSPHRASE") {
      const key = store.credentials.find((c) => c.id === this.session.credentialId)?.keyPath ?? "";
      const res = await promptDialog({
        title: msg === "BAD_PASSPHRASE" ? "키 암호가 맞지 않습니다" : "키 암호 입력",
        label: "개인 키의 암호",
        type: "password",
        icon: "KeyRound",
        confirm: "연결",
        extra: `${key ? `<p class="muted small"><code data-i18n-skip>${esc(key)}</code></p>` : ""}<label class="check"><input type="checkbox" name="save" /> 자격 증명 보관함의 이 키에 암호 저장</label>`,
      });
      if (!res) return this.giveUp("키 암호 입력을 취소했습니다.");
      if (res.form.querySelector<HTMLInputElement>("input[name=save]")!.checked) this.pendingPassphrase = res.value;
      return this.connect({ ...extra, password: res.value });
    }
    if (msg.startsWith("FTPS_CERT::")) {
      // "FTPS_CERT::<sha256>::<detail>": the exact certificate the server sent.
      const rest = msg.slice("FTPS_CERT::".length);
      const sep = rest.indexOf("::");
      const fp = sep >= 0 ? rest.slice(0, sep) : "";
      const detail = sep >= 0 ? rest.slice(sep + 2) : rest;
      const ok = await confirmDialog({
        title: "신뢰할 수 없는 서버 인증서",
        icon: "ShieldAlert",
        danger: true,
        message: `<b data-i18n-skip>${esc(this.session.host)}</b> 서버의 TLS 인증서를 Windows가 신뢰하지 않습니다.<br><br>
          서버가 보낸 인증서 지문 (SHA-256):<br><code class="fp">${esc(fp || detail)}</code><br><br>
          서버 관리자가 알려 준 지문과 같은지 확인한 다음 신뢰하세요. 내부망의 자체 서명 인증서 서버라면 계속해도 되지만,
          인터넷 서버라면 중간자 공격일 수 있습니다. 신뢰하면 이 지문의 인증서만 다음 접속에서 자동으로 허용합니다.`,
        confirm: "이 인증서를 신뢰하고 연결",
      });
      if (!ok) return this.giveUp("인증서를 신뢰하지 않아 연결을 취소했습니다.");
      // Pin this one certificate: only a certificate with exactly this
      // fingerprint is accepted later, so a man-in-the-middle certificate is
      // rejected and prompts again. Fall back to the one-connection override
      // only if the backend gave no fingerprint (e.g. a non-TLS failure).
      if (!fp) return this.connect({ ...extra, allowInvalidCert: true });
      await patchSession(this.session.id, {}, { trustedCert: fp });
      return this.connect({ ...extra, trustedCert: fp });
    }
    if (msg.startsWith("HOSTKEY_UNKNOWN::")) {
      const fp = msg.slice("HOSTKEY_UNKNOWN::".length);
      const ok = await confirmDialog({
        title: "처음 접속하는 서버",
        icon: "ShieldCheck",
        message: `<b data-i18n-skip>${esc(this.session.host)}</b> 서버의 호스트 키를 아직 신뢰한 적이 없습니다.<br><br>
          지문: <code class="fp">${esc(fp)}</code><br><br>
          서버 관리자가 알려 준 지문과 같은지 확인한 다음 신뢰하세요. 신뢰하면 <code>~/.ssh/known_hosts</code>에 기록됩니다.<br><br><span class="first-hint">이 서버에 처음 연결한다면 이 창이 뜨는 것이 정상입니다. 전에 연결하던 서버인데 이 창이 뜨면 연결하지 말고 관리자에게 확인하세요.</span>`,
        confirm: "신뢰하고 연결",
      });
      // Only a key with exactly this fingerprint will be trusted on reconnect.
      if (ok) return this.connect({ ...extra, trustedFingerprint: fp });
      return this.giveUp("호스트 키를 신뢰하지 않아 연결을 취소했습니다.");
    }
    if (msg.startsWith("HOSTKEY_MISMATCH::")) {
      const fp = msg.slice("HOSTKEY_MISMATCH::".length);
      const m = modal({
        title: "호스트 키가 바뀌었습니다",
        icon: "ShieldAlert",
        body: `<p class="modal-text danger-text"><b data-i18n-skip>${esc(this.session.host)}</b> 서버가 이전과 다른 호스트 키를 보냈습니다.
          중간자 공격일 수 있으므로 연결을 차단했습니다.<br><br>새 지문: <code class="fp">${esc(fp)}</code><br><br>
          서버를 다시 설치했거나 키를 교체한 것이 확실하다면, <code>~/.ssh/known_hosts</code>에서 이 서버의 줄을 지운 다음 다시 연결하세요.</p>`,
        footer: `<button class="btn" data-forget>${icon("ShieldAlert", 14)}저장된 키 지우기</button><button class="btn btn-primary" data-close>확인</button>`,
      });
      // A reinstalled server: forget the old key; the reconnect then asks to trust the new one.
      m.root.querySelector("[data-forget]")!.addEventListener("click", async () => {
        if (!(await forgetHostKey(this.session.host, this.session.port || 22, this.session.username))) return;
        m.close();
        this.reconnect();
      });
      return this.fail("호스트 키 불일치로 연결을 차단했습니다.");
    }
    if (msg === "NEED_PASSWORD" || /인증에 실패|로그인에 실패/.test(msg)) {
      const retry = msg !== "NEED_PASSWORD";
      // Telnet (and other) sessions have no stored username (you log in at the
      // prompt), so a reused FTP/SFTP connection must ask for the account too —
      // otherwise it tries to log in with an empty user. For FTP an empty name
      // means anonymous.
      const ftp = this.session.protocol === "ftp" || this.session.protocol === "ftps";
      const saveRow = `<label class="check"><input type="checkbox" name="save" /> 자격 증명 보관함에 저장하고 이 세션에 연결</label>`;
      let password: string;
      // A user name typed here before (none was saved) is asked again with the
      // password when that login fails: it may be the wrong one ("SU" typed
      // with Caps Lock on), not only the password.
      if (!this.session.username || (retry && this.usingTypedUser)) {
        const res = await promptDialog({
          title: retry ? "로그인 정보가 올바르지 않습니다" : "로그인 정보 입력",
          label: `사용자 이름${ftp ? " (비우면 anonymous)" : ""}`,
          value: this.usingTypedUser ? this.session.username : typedUserFor(this.session),
          icon: "KeyRound",
          confirm: "연결",
          extra: `<label class="field"><span>${esc(userText(this.session.host))} 의 비밀번호</span>
                    <input name="pw" type="password" autocomplete="off" /></label>
                  ${saveRow}`,
          // Enter in the name box goes on to the password, not out with none
          // (an empty password is a login attempt of its own, or anonymous FTP).
          validate: (_, form) => {
            const pw = form.querySelector<HTMLInputElement>("input[name=pw]")!;
            return !pw.value && document.activeElement !== pw ? pw : null;
          },
        });
        if (!res) return this.giveUp("로그인 정보 입력을 취소했습니다.");
        this.session.username = res.value.trim();
        this.typedUser = this.session.username;
        password = res.form.querySelector<HTMLInputElement>("input[name=pw]")!.value;
        const save = res.form.querySelector<HTMLInputElement>("input[name=save]")!.checked;
        this.pendingCredential = save ? password : null;
      } else {
        const res = await promptDialog({
          title: retry ? "비밀번호가 올바르지 않습니다" : "비밀번호 입력",
          label: `${userText(this.session.username)}@${userText(this.session.host)} 의 비밀번호`,
          type: "password",
          icon: "KeyRound",
          confirm: "연결",
          extra: saveRow,
        });
        if (!res) return this.giveUp("비밀번호 입력을 취소했습니다.");
        password = res.value;
        const save = res.form.querySelector<HTMLInputElement>("input[name=save]")!.checked;
        this.pendingCredential = save ? password : null;
      }
      // The tab closed while the prompt was open: no login for a tab that is gone.
      if (this.disposed) return;
      return this.connect({ ...extra, password });
    }
    this.fail(msg);
  }

  /** Keep the typed passphrase in the session's key credential. */
  private async savePassphrase(passphrase: string) {
    const cred = store.credentials.find((c) => c.id === this.session.credentialId);
    if (!cred || cred.kind !== "key") return;
    try {
      await api.vaultSave(cred, passphrase);
      await reloadCredentials();
      toast("키 암호를 저장했습니다", "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  private async saveCredential(password: string) {
    try {
      const cred = await api.vaultSave(
        {
          id: crypto.randomUUID(),
          name: `${this.session.username}@${this.session.host}`,
          username: this.session.username,
          kind: "password",
          keyPath: null,
          hasSecret: false,
        },
        password,
      );
      await reloadCredentials();
      this.session.credentialId = cred.id;
      await patchSession(this.session.id, { credentialId: cred.id });
      toast("자격 증명을 저장했습니다", "success");
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  private fail(msg: string) {
    this.setState("error");
    this.showOverlay("error", msg);
  }

  /** The user gave the attempt up: closed, said as what was cancelled (not
   * "연결하지 못했습니다"), and not a failure in its history. */
  private giveUp(msg: string) {
    this.gaveUp = true;
    this.setState("closed");
    this.showOverlay("cancelled", msg);
  }

  historyEnd(): "closed" | null {
    return this.gaveUp ? "closed" : null;
  }

  private showOverlay(kind: "connecting" | "error" | "cancelled", msg = "") {
    this.overlay.hidden = false;
    if (kind === "connecting") {
      this.overlay.innerHTML = `<div class="overlay-card"><div class="spinner"></div><h3 data-i18n-skip>${esc(endpoint(this.session))}</h3><p>서버에 연결하는 중...</p></div>`;
      return;
    }
    this.overlay.innerHTML =
      kind === "cancelled"
        ? `<div class="overlay-card">${icon("Unlink", 26)}<h3>${esc(msg)}</h3>
      <div class="row"><button class="btn btn-primary" data-o="re">${icon("RotateCw", 15)}다시 연결</button></div></div>`
        : `<div class="overlay-card">${icon("WifiOff", 26)}<h3>연결하지 못했습니다</h3><p>${esc(msg)}</p>
      <div class="row"><button class="btn btn-primary" data-o="re">${icon("RotateCw", 15)}다시 시도</button></div></div>`;
    this.overlay.querySelector('[data-o="re"]')!.addEventListener("click", () => this.connect({}));
  }

  reconnect() {
    for (const j of this.queue)
      if (j.status === "running") {
        j.requeue = true;
        api.transferCancel(j.id);
      }
    api.remoteDisconnect(this.remoteId).catch(() => {});
    this.remoteId = crypto.randomUUID();
    if (takeSavedSession(this.session)) this.ws.changed();
    this.connect({});
  }

  // ---- transfers --------------------------------------------------------------

  /** Queue the given entries from one side to the other side's current folder. */
  /** Scripts going up with Windows line endings ("#!/bin/sh" then CRLF, as
   * Notepad saves them), which Linux and Unix refuse ("bad interpreter: ^M"):
   * told, not changed (the file goes as it is; the editor's "LF로 바꾸기"
   * fixes it on the server). Script names only, small files only, read here. */
  private async warnScriptLineEnds(entries: FileEntry[]) {
    const scripts = entries.filter((e) => !e.isDir && e.size <= 1024 * 1024 && SCRIPT_NAME.test(e.name)).slice(0, 20);
    const crlf: string[] = [];
    for (const e of scripts) {
      try {
        const text = await api.readTextFile(e.path);
        const end = text.indexOf("\n");
        if (text.startsWith("#!") && end > 0 && text[end - 1] === "\r") crlf.push(e.name);
      } catch {
        // Unreadable here: the upload says so if it fails.
      }
    }
    if (!crlf.length || this.disposed) return;
    const names = userText(crlf.slice(0, 3).join(", ") + (crlf.length > 3 ? " …" : ""));
    toast(`줄 끝이 CRLF인 스크립트 ${crlf.length}개를 올립니다 (${names}). 리눅스·유닉스에서 "bad interpreter: ^M"으로 실행되지 않을 수 있습니다. 올린 뒤 편집기에서 LF로 바꿀 수 있습니다`, "warn", 12_000);
  }

  /** Of `candidates` (files whose listed size and time match the file of the
   * same name at the destination), those that still match when read again
   * now: the local file's stat, and the remote folder listed afresh. Times in
   * whole seconds on both sides (as the listings give them); a time of 0 is
   * unknown, never a match. Anything that cannot be read is not the same. */
  private async sameNow(candidates: FileEntry[], to: Side, destDir: string): Promise<Set<FileEntry>> {
    const same = new Set<FileEntry>();
    if (!candidates.length) return same;
    // Each remote folder listed once; its entries found by name (exact: remote names are case-sensitive).
    const remoteDirs = new Map<string, Promise<Map<string, FileEntry>>>();
    const remoteEntry = (path: string) => {
      const cut = path.lastIndexOf("/");
      const dir = path.slice(0, cut) || "/";
      if (!remoteDirs.has(dir)) remoteDirs.set(dir, api.remoteList(this.remoteId, dir).then((l) => new Map(l.map((e) => [e.name, e]))));
      return remoteDirs.get(dir)!.then((m) => m.get(path.slice(cut + 1)));
    };
    await Promise.all(
      candidates.map(async (c) => {
        try {
          // Upload: c is the local file; download: c is the remote one.
          const localPath = to === "remote" ? c.path : this.pane("local").join(destDir, c.name);
          const remotePath = to === "remote" ? this.pane("remote").join(destDir, c.name) : c.path;
          const [[ms, size], r] = await Promise.all([api.localStat(localPath), remoteEntry(remotePath)]);
          const secs = Math.floor(ms / 1000);
          if (r && !r.isDir && secs > 0 && r.modified === secs && r.size === size) same.add(c);
        } catch {
          // Not readable now: sent as chosen.
        }
      }),
    );
    return same;
  }

  /** `queued`: told how many transfers this call queued, and to which folder. */
  async send(from: Side, entries: FileEntry[], queued?: { count: number; dir: string }) {
    if (this.state !== "connected") return toast("서버에 연결된 다음 전송할 수 있습니다", "warn");
    const to = from === "local" ? "remote" : "local";
    const dest = this.pane(to);
    // No folder listed yet (the first listing failed, or the drive list on the
    // PC side) or a listing still on its way: the target folder and the clash
    // check below would both be wrong, so a name could land relative to the
    // server's working folder and overwrite without asking.
    if (!dest.path || dest.loading)
      return toast(to === "local" ? "내 PC 쪽에서 저장할 폴더를 먼저 여세요" : "서버 쪽 폴더 목록을 연 다음 올리세요", "warn");
    // Captured now: the user can open another folder while the dialog below is up.
    const destDir = dest.path;
    const destEntries = dest.entries;

    // A server can name entries "..\x" or "C:\x"; such names cannot become a
    // local file name (the backend refuses them too).
    if (to === "local") {
      const unsafe = entries.filter((e) => !isSafeLocalName(e.name));
      if (unsafe.length) {
        toast(`Windows에 저장할 수 없는 이름 ${unsafe.length}개를 건너뜁니다: ${userText(unsafe.slice(0, 3).map((u) => u.name).join(", "))}`, "warn", 6000);
        entries = entries.filter((e) => isSafeLocalName(e.name));
        if (!entries.length) return;
      }
    }

    // Never overwrite silently: ask when names already exist at the destination.
    // Windows file names are case-insensitive; remote (POSIX) names are not.
    const key = (n: string) => (to === "local" ? n.toLowerCase() : n);
    // Two remote names differing only in case would land on one Windows file.
    const seen = new Set<string>();
    const dupes = entries.filter((e) => {
      const k = key(e.name);
      if (seen.has(k)) return true;
      seen.add(k);
      return false;
    });
    if (dupes.length) {
      toast(`대소문자만 다른 같은 이름 ${dupes.length}개를 건너뜁니다: ${userText(dupes.slice(0, 3).map((d) => d.name).join(", "))}`, "warn", 6000);
      const drop = new Set(dupes);
      entries = entries.filter((e) => !drop.has(e));
    }
    // Clash with what is there now and with what is already queued for this folder.
    const existing = new Set(destEntries.map((d) => key(d.name)));
    const queuedHere = new Set(
      this.queue
        .filter((j) => (j.status === "queued" || j.status === "running") && (j.direction === "download") === (to === "local"))
        .map((j) => key(j.dest)),
    );
    const clashes = entries.filter((e) => existing.has(key(e.name)) || queuedHere.has(key(dest.join(destDir, e.name))));
    // The same file already there: same size and modification second. SFTP
    // only: its transfers keep the time both ways (remote.rs keep_modified),
    // and its times are exact seconds, while an FTP listing can give minutes
    // or just a date. A name only queued here is no known file yet.
    // The panes' listings only pick the candidates: a file edited since it was
    // listed (same size, a save in Notepad) must not pass for the same, so
    // both sides are read again now (sameNow).
    const there = new Map(destEntries.map((d) => [key(d.name), d]));
    const candidates =
      this.session.protocol !== "sftp"
        ? []
        : clashes.filter((c) => {
            const d = there.get(key(c.name));
            // A name also queued here will be replaced by that job: not known yet.
            return !c.isDir && !!d && !d.isDir && !queuedHere.has(key(dest.join(destDir, c.name))) && c.size === d.size && !!c.modified && c.modified === d.modified;
          });
    const same = await this.sameNow(candidates, to, destDir);
    if (this.disposed) return;
    if (clashes.length) {
      const list = clashes
        .slice(0, 6)
        .map((c) => `<li><span data-i18n-skip>${esc(c.name)}</span>${c.isDir ? " (폴더 — 안의 같은 파일을 덮어씀)" : same.has(c) ? " (같은 파일)" : ""}</li>`)
        .join("");
      const choice = await choiceDialog({
        title: "같은 이름이 이미 있습니다",
        icon: "TriangleAlert",
        message: `${to === "local" ? "내 PC" : "서버"}의 <b data-i18n-skip>${esc(destDir)}</b> 에 같은 이름 ${clashes.length}개가 있습니다.
          <ul class="clash-list">${list}${clashes.length > 6 ? `<li>외 ${clashes.length - 6}개</li>` : ""}</ul>`,
        choices: [
          ...(clashes.length < entries.length ? [{ value: "skip", label: "겹치는 항목 건너뛰기" }] : []),
          // Only files are compared: a clashing folder still has everything in it overwritten, which the label says.
          ...(same.size
            ? [
                {
                  value: "changed",
                  label: clashes.some((c) => c.isDir) ? `바뀐 것만 덮어쓰기 (같은 파일 ${same.size}개 건너뜀 · 폴더 안은 모두 덮어씀)` : `바뀐 것만 덮어쓰기 (같은 파일 ${same.size}개 건너뜀)`,
                },
              ]
            : []),
          { value: "overwrite", label: "덮어쓰기", kind: "danger" as const },
        ],
      });
      if (!choice) return;
      if (choice === "skip") {
        const drop = new Set(clashes);
        entries = entries.filter((e) => !drop.has(e));
      } else if (choice === "changed") {
        entries = entries.filter((e) => !same.has(e));
        if (!entries.length) return void toast("모두 같은 파일이라 보낼 것이 없습니다", "info");
      }
    }
    // Closed or disconnected while the dialog was up.
    if (this.disposed) return;

    for (const e of entries) {
      const job: Job = {
        id: crypto.randomUUID(),
        direction: from === "remote" ? "download" : "upload",
        name: e.name,
        src: e.path,
        dest: dest.join(destDir, e.name),
        isDir: e.isDir,
        status: "queued",
        done: 0,
        total: e.isDir ? 0 : e.size,
        filesDone: 0,
        el: h("div", { class: "job" }),
      };
      jobs.set(job.id, { job, view: this });
      if (queued) {
        queued.count++;
        queued.dir = destDir;
      }
      this.queue.push(job);
      this.active++;
      this.jobsEl.prepend(job.el);
      this.renderJob(job);
    }
    this.showTransfers(true);
    this.updateCount();
    if (to === "remote") void this.warnScriptLineEnds(entries);
    // The "finished" notice (see pump) needs the permission, asked from a
    // user action: this one (asked once; nothing when already decided).
    ensureNotifyPermission();
    this.pump();
  }

  /** The transfers since the queue was last empty (see pump). */
  private batch: { began: number; ok: number; failed: number } | null = null;
  /** Scripts uploaded in this batch (offerExecute when it is over). */
  private scriptsUp: string[] = [];

  private async pump() {
    if (this.running) return;
    this.running = true;
    // A transfer that stops moving sends no progress: looked at every second
    // so its last speed is not shown as if it were still going.
    const stallTimer = window.setInterval(() => {
      for (const j of this.queue) if (j.status === "running" && stalledFor(j) >= STALL_MS) this.renderJob(j);
    }, 1000);
    // This batch of transfers: when it began and how they ended, to tell when
    // it is over (below). Kept across a dropped connection (the loop ends;
    // connect() runs it again): the batch goes on.
    const batch = (this.batch ??= { began: Date.now(), ok: 0, failed: 0 });
    let job: Job | undefined;
    // Pauses while disconnected; connect() calls pump() again.
    while (!this.disposed && this.state === "connected" && (job = this.queue.find((j) => j.status === "queued"))) {
      job.status = "running";
      job.rate = 0;
      job.rateAt = job.rateDone = undefined;
      // Not "still" before its first progress: a large folder being listed
      // first has not stalled.
      job.seenAt = undefined;
      job.startedAt = Date.now();
      this.renderJob(job);
      this.ws.changed();
      try {
        const remotePath = job.direction === "download" ? job.src : job.dest;
        const localPath = job.direction === "download" ? job.dest : job.src;
        const result = await api.transfer({
          id: this.remoteId,
          transferId: job.id,
          direction: job.direction,
          remotePath,
          localPath,
          isDir: job.isDir,
        });
        job.filesDone = result.filesDone;
        job.skipped = result.skipped;
        job.status = "done";
        job.finishedAt = Date.now();
        job.done = Math.max(job.done, job.total);
      } catch (err) {
        const msg = errorText(err);
        job.status = msg === "CANCELLED" ? "cancelled" : "error";
        job.error = msg === "CANCELLED" ? undefined : msg;
      }
      if (job.requeue && job.status !== "done") {
        job.requeue = false;
        job.status = "queued";
        job.error = undefined;
        job.done = 0;
        this.renderJob(job);
        continue;
      }
      job.requeue = false;
      if (job.status === "done") batch.ok++;
      // A script sent up over SFTP: offered "chmod +x" once the batch is over.
      if (job.status === "done" && job.direction === "upload" && !job.isDir && this.canChmod && SCRIPT_NAME.test(job.name)) this.scriptsUp.push(job.dest);
      else if (job.status === "error") batch.failed++;
      this.active--;
      jobs.delete(job.id);
      if (this.disposed) break;
      this.renderJob(job);
      // The next transfer starts at once; the folder is re-read once things calm down.
      this.refreshSoon(job.direction === "download" ? "local" : "remote");
      this.trimFinished();
      this.updateCount();
    }
    clearInterval(stallTimer);
    this.running = false;
    this.ws.changed();
    // All of it over (not paused by a lost connection) after a while, with the
    // app behind other windows: told, as a long ping or a timer is. Cancelled
    // ones were the user's own doing and are not counted.
    const drained = !this.disposed && !this.queue.some((j) => j.status === "queued" || j.status === "running");
    if (!drained) return;
    // Over: the next transfer starts a new batch.
    this.batch = null;
    if (this.scriptsUp.length) void this.offerExecute(this.scriptsUp.splice(0));
    const { began, ok, failed } = batch;
    if ((ok || failed) && Date.now() - began >= 10_000 && !document.hasFocus()) {
      requestAttention();
      if (canOsNotify()) {
        const counts = [tr(`${ok}개 완료`), ...(failed ? [tr(`${failed}개 실패`)] : [])].join(" · ");
        // A click brings this tab back, if it is still open.
        osNotify(tr(failed ? "파일 전송이 끝났습니다 (실패 있음)" : "파일 전송이 끝났습니다"), `${this.ws.nameOf(this)} · ${counts}`, () => {
          if (!this.disposed) this.ws.focusView(this);
        });
      }
    }
  }

  /** Scripts sent up in the batch just over that cannot be run (no execute
   * bit for their owner, as SFTP creates files with the server's default,
   * 644 mostly): "Permission denied" on "./install.sh". Offered, not done:
   * a button gives execute where read is ("chmod +x" with the usual umask:
   * rw-r--r-- becomes rwxr-xr-x). Modes as the server lists them now; a
   * file not listed (or of a mode not read) is left alone. */
  private async offerExecute(paths: string[]) {
    const byDir = new Map<string, string[]>();
    for (const p of paths.slice(0, 50)) {
      const dir = p.slice(0, p.lastIndexOf("/")) || "/";
      byDir.set(dir, [...(byDir.get(dir) ?? []), p]);
    }
    const todo: { path: string; name: string; mode: number }[] = [];
    for (const [dir, files] of byDir) {
      try {
        const listed = new Map((await api.remoteList(this.remoteId, dir)).map((e) => [e.path, e]));
        for (const f of files) {
          const e = listed.get(f);
          const mode = e && !e.isDir && !e.isLink ? modeOf(e.perm) : null;
          // Owner may read but not run it: "+x" makes it runnable (an owner
          // who cannot read it could not run it after +x either).
          if (mode !== null && lacksExecute(mode)) todo.push({ path: f, name: e!.name, mode });
        }
      } catch {
        // Not listed now (disconnected): nothing offered.
      }
    }
    if (!todo.length || this.disposed) return;
    const names = userText(todo.slice(0, 3).map((x) => x.name).join(", ") + (todo.length > 3 ? " …" : ""));
    toast(`올린 스크립트 ${todo.length}개에 실행 권한이 없습니다 (${names})`, "info", 15_000, {
      label: "실행 권한 주기 (chmod +x)",
      run: () => void this.giveExecute(todo),
    });
  }

  private async giveExecute(todo: { path: string; name: string; mode: number }[]) {
    if (this.disposed || this.state !== "connected") return void toast("파일 탭의 연결이 끊어졌습니다", "warn");
    let done = 0;
    for (const x of todo) {
      try {
        await api.remoteOp(this.remoteId, "chmod", x.path, withExecute(x.mode));
        done++;
      } catch (err) {
        toast(`${userText(x.name)} 권한 변경 실패: ${errorText(err)}`, "error", 8000);
        break;
      }
    }
    if (done) toast(`실행 권한을 주었습니다 (${done}개)`, "success", 3000);
    this.refreshRemote();
  }

  /** Keep only the most recent finished rows, so a long session of many small
   * transfers (never cleared by hand) doesn't grow the queue and DOM without
   * bound. Queued/running jobs are always kept. */
  private trimFinished() {
    const MAX_DONE = 50;
    const finished = this.queue.filter((j) => j.status === "done" || j.status === "cancelled" || j.status === "error");
    const excess = finished.length - MAX_DONE;
    if (excess <= 0) return;
    // queue keeps insertion order, so the first `excess` finished are the oldest.
    const drop = new Set(finished.slice(0, excess));
    this.queue = this.queue.filter((j) => {
      if (!drop.has(j)) return true;
      j.el.remove();
      jobs.delete(j.id);
      return false;
    });
  }

  private refreshTimers: Partial<Record<"local" | "remote", number>> = {};
  /** Re-read a pane after transfers, at most every 0.5 s (500 files sent one
   * after another must not mean 500 listings in between). */
  private refreshSoon(side: "local" | "remote") {
    if (this.refreshTimers[side]) return;
    this.refreshTimers[side] = window.setTimeout(() => {
      this.refreshTimers[side] = 0;
      if (!this.disposed) this.pane(side).refresh();
    }, 500);
  }

  /** Progress updates touch only the bar and status text; the row and its
   * cancel button are rebuilt only when the status changes, so a click on
   * cancel is never lost to a re-render between mousedown and mouseup. */
  renderJob(j: Job) {
    const pct = j.total ? Math.min(100, Math.round((j.done / j.total) * 100)) : j.status === "done" ? 100 : 0;
    const statusText: Record<Job["status"], string> = {
      queued: "대기 중",
      running: [
        j.total ? `${pct}% · ${formatBytes(j.done)} / ${formatBytes(j.total)}` : `${formatBytes(j.done)} 전송`,
        // Still for a while: for how long (a speed from before would be a lie).
        // Else, once there is a speed: it, and the time left when the size is known.
        ...(stalledFor(j) >= STALL_MS
          ? [`진행 없음 ${timeLeft(stalledFor(j) / 1000, 1)}`]
          : [...(j.rate ? [`${formatBytes(Math.round(j.rate))}/s`] : []), ...(j.rate && j.total > j.done ? [`남은 시간 ${timeLeft(j.total - j.done, j.rate)}`] : [])]),
      ].join(" · "),
      // A file's size too: what arrived, read without opening it.
      done: (j.isDir ? `완료 · 파일 ${j.filesDone}개` : j.total || j.done ? `완료 · ${formatBytes(j.total || j.done)}` : "완료") + doneTook(j) + (j.skipped ? ` · 안전하지 않은 이름·링크 ${j.skipped}개 건너뜀` : ""),
      error: j.error ?? "실패",
      cancelled: "취소됨",
    };
    if (j.el.dataset.status !== j.status) {
      j.el.dataset.status = j.status;
      j.el.dataset.job = j.id;
      j.el.className = `job job-${j.status}`;
      j.el.innerHTML = `${icon(j.direction === "download" ? "Download" : "Upload", 15)}
        <div class="job-main"><div class="job-name"><span data-i18n-skip title="${esc(`${j.src} → ${j.dest}`)}">${esc(j.name)}</span>${j.isDir ? " (폴더)" : ""}</div>
          <div class="job-bar"><i></i></div>
          <div class="job-status"></div></div>
        ${j.status === "running" || j.status === "queued" ? `<button class="tool" data-cancel title="취소">${icon("X", 14)}</button>` : ""}
        ${
          // A download that arrived: the file opened, or shown where it was saved.
          j.status === "done" && j.direction === "download"
            ? `${j.isDir ? "" : `<button class="tool" data-open>${icon("ExternalLink", 14)}<span>열기</span></button>`}<button class="tool" data-reveal>${icon("FolderOpen", 14)}<span>탐색기에서 보기</span></button>`
            : ""
        }`;
    }
    j.el.querySelector<HTMLElement>(".job-bar i")!.style.width = `${pct}%`;
    j.el.querySelector(".job-status")!.textContent = statusText[j.status];
    updateTaskbar();
  }

  private cancelJob(id: string) {
    const j = this.queue.find((x) => x.id === id);
    if (!j) return;
    if (j.status === "queued") {
      j.status = "cancelled";
      this.active--;
      jobs.delete(j.id);
      this.renderJob(j);
      this.updateCount();
    } else if (j.status === "running") {
      // Clear a pending requeue (set by reconnect()) so an explicit cancel during
      // a reconnect window actually cancels instead of re-running the transfer.
      j.requeue = false;
      api.transferCancel(j.id);
    }
  }

  /** The transfer list open or folded, its toggle saying which. */
  private showTransfers(open: boolean) {
    this.el.querySelector(".transfers")!.classList.toggle("collapsed", !open);
    this.el.querySelector(".transfers-toggle")!.setAttribute("aria-expanded", String(open));
  }

  private updateCount() {
    const count = this.el.querySelector("[data-count]")!;
    count.textContent = this.active ? `${this.active}` : `${this.queue.length}`;
    count.classList.toggle("active", this.active > 0);
  }

  dispose() {
    this.disposed = true;
    this.unsubscribeLang();
    this.notes.dispose();
    if (this.editTimer) clearInterval(this.editTimer);
    this.localPane.dispose();
    this.remotePane.dispose();
    // An upload still reading the temp file finishes (or fails) before it goes.
    // A watch being stopped owns its own cleanup (its dialog may still be open
    // and about to upload), so releasing its temp here would pull the file out
    // from under that upload: leave those to stopEditing.
    for (const w of this.editing) {
      if (w.stopping) continue;
      void (w.upload ?? Promise.resolve()).then(() => api.editTempRelease(w.local)).catch(() => {});
    }
    this.editing = this.editing.filter((w) => w.stopping);
    for (const j of this.queue) {
      if (j.status === "running") api.transferCancel(j.id);
      if (j.status === "queued") j.status = "cancelled";
      jobs.delete(j.id);
    }
    // The taskbar bar no longer counts this tab's transfers.
    updateTaskbar();
    api.remoteDisconnect(this.remoteId).catch(() => {});
  }
}
