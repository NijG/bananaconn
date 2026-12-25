// Session sidebar: searchable folder tree. Sessions and folders are dragged
// into folders and, in the manual order, to any place among their siblings.

import { icon } from "./icons";
import { actionFor, keyHint, withKey } from "./keymap";

/** Row heights (.folder-row, .session-row) and when to draw only the rows in view. */
const FOLDER_H = 28;
const SESSION_H = 28;
const TREE_WINDOW_MIN = 400;
const TREE_MARGIN = 40;

import { endpoint, endpointParts, isProduction, jumpHostOk, normalizeJumpHost, PROTOCOLS, sessionDefaultsFor, sessionSearchText, type Session } from "./model";
import { fileSessionFor, fileTransferBlockedReason } from "./transfer";
import { canBeGateway, confirmGatewayBreak, gatewayChoices, GATEWAY_PROTOCOLS, gatewayUserList, gatewayUsers } from "./tunnels";
import { checkReachable, checkReachableMany, openMultiWatch, openNetworkTools, watchTargets } from "./nettools";
import { copyAddresses } from "./clipboard";
import { folderCompare, sessionCompare, type SessionSort } from "./sessionOrder";
import {
  adoptManualOrder,
  folderSnapshot,
  addFolder,
  allFolders,
  deleteFolder,
  foldersMergedByDelete,
  moveSessions,
  onFoldersRemapped,
  pinSessions,
  placeFolder,
  placeSessions,
  sessionPositions,
  sortFolder,
  startManualOrder,
  updateSettings,
  removeSession,
  removeSessions,
  renameFolder,
  renameSessions,
  sessionsLoadProblem,
  startEmptySessionList,
  state,
  subscribe,
  upsertSession,
  upsertSessions,
} from "./store";
import { api } from "./api";
import { clearDeviceAlert, deviceAlert, onDeviceAlerts } from "./deviceAlerts";
import { confirmDialog, confirmDiscard, contextMenu, errorText, esc, markTerms, matchesTerms, modal, promptDialog, searchTerms, toast, type MenuItem } from "./ui";
import { lastConnect } from "./connectLog";
import { endedWord, openConnectHistory } from "./connectHistoryView";
import { tr, userText } from "./i18n";
import { switchedSearchButton } from "./switchedSearch";
import { subnetMatcher } from "./ipLinks";
import { clockAt, STATE_RANK, STATE_TEXT, type ViewState } from "./workspace";

/** The sort button's tooltip: the order the tree is in. */
const SORT_TITLE: Record<SessionSort, string> = {
  name: "정렬: 이름순",
  address: "정렬: 주소순",
  recent: "정렬: 최근 연결순",
  manual: "정렬: 사용자 지정",
};

export interface SidebarActions {
  connect(s: Session): void;
  edit(s: Session | null, defaults?: Partial<Session>): void;
  openFiles(s: Session): void;
  /** Bring a tab of this saved session to the front (one open: the dot). */
  goToTab(sessionId: string): void;
}

interface FolderNode {
  name: string;
  path: string;
  children: Map<string, FolderNode>;
  sessions: Session[];
}

/** Collapsed folders, kept across restarts. Read defensively: this runs at
 * module load (a static import of main.ts), so a corrupt or wrong-shaped value
 * must not throw and blank the whole app. */
function loadCollapsed(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem("bx.collapsed") ?? "[]");
    return new Set<string>(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set<string>();
  }
}
const collapsed = loadCollapsed();
const saveCollapsed = () => {
  try {
    localStorage.setItem("bx.collapsed", JSON.stringify([...collapsed]));
  } catch {
    // Storage full or blocked: the collapsed state just isn't remembered.
  }
};
// Collapsed folders follow a rename or move (still collapsed under the new
// name); a deleted folder's is forgotten, so a new one of that name opens.
onFoldersRemapped((remap, removed) => {
  const next = new Set<string>();
  for (const f of collapsed) if (f !== removed) next.add(remap(f));
  next.delete("");
  if (next.size === collapsed.size && [...next].every((f) => collapsed.has(f))) return;
  collapsed.clear();
  for (const f of next) collapsed.add(f);
  saveCollapsed();
});

/** Where a dragged row would land: before/after a row, into a folder, or (no
 * row) at the top level. */
interface DropAt {
  row: HTMLElement | null;
  where: "before" | "after" | "into";
}

export class Sidebar {
  private tree: HTMLElement;
  private redrawQueued = false;
  /** The hover card of the session row under the mouse (shown at once: the
   * native title waits about a second). */
  private tip: { el: HTMLElement; id: string; row: HTMLElement | null } | null = null;
  /** The row just opened (double-click, its play button): no card over the
   * tab it opened until the mouse moves to another row. Its session id: the
   * row itself is redrawn as the connection's state changes. */
  private tipMuted: string | null = null;
  /** Empties the search box and shows every session again (set up with the box). */
  private clearSearch = () => {};
  private query = "";
  /** `query` split once per search, not once per session it is matched against. */
  private terms: string[] = [];
  /** The subnet searched for, as a test of a session's address ("10.0.0.0/24"); null otherwise. */
  private inSubnet: ((host: string) => boolean) | null = null;
  /** The tree markup now on screen. */
  private shown = "";
  /** The focused session (keyboard actions, F2, Ctrl+C). */
  private selected: string | null = null;
  /** All selected sessions (Ctrl+click toggles, Shift+click selects a range). */
  private picked = new Set<string>();
  /** Saved sessions with a tab open, and the state shown for them (setOpenTabs). */
  private openTabs = new Map<string, ViewState>();
  private openKey = "";
  /** Where a Shift+click range starts. */
  private anchor: string | null = null;
  /** Sessions being dragged: the whole selection when the dragged row is part of it. */
  private dragIds: string[] | null = null;
  /** The folder being dragged. */
  private dragFolder: string | null = null;
  /** The row showing where a drop would land. */
  private dropMark: HTMLElement | null = null;

  constructor(
    private root: HTMLElement,
    private actions: SidebarActions,
  ) {
    root.innerHTML = `
      <div class="side-head">
        <span>세션</span>
        <div class="side-tools">
          <button class="icon-btn" data-a="sort" title="정렬">${icon("ArrowUpDown", 16)}</button>
          <button class="icon-btn" data-a="more" title="가져오기·내보내기">${icon("Download", 16)}</button>
          <button class="icon-btn" data-a="folder" title="새 폴더">${icon("FolderPlus", 16)}</button>
          <button class="icon-btn" data-a="new" title="${esc(withKey("새 세션", "app.newSession"))}">${icon("Plus", 16)}</button>
        </div>
      </div>
      <label class="side-search">${icon("Search", 14)}<input placeholder="이름·호스트 검색" title="이름·호스트·사용자·메모 일부나 10.0.0.0/24 같은 서브넷으로 찾습니다. Enter: 결과가 하나면 연결, 여러 개면 첫 결과로 이동 · Esc: 지우기" spellcheck="false" /><button type="button" class="search-clear" tabindex="-1" title="검색 지우기 (Esc)">${icon("X", 13)}</button></label>
      <div class="tree" tabindex="0"></div>`;
    this.tree = root.querySelector(".tree")!;
    root.querySelector('[data-a="new"]')!.addEventListener("click", () => actions.edit(null));
    root.querySelector('[data-a="folder"]')!.addEventListener("click", () => this.newFolder(""));
    root.querySelector('[data-a="sort"]')!.addEventListener("click", (e) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      this.sortMenu(r.left, r.bottom + 4);
    });
    root.querySelector('[data-a="more"]')!.addEventListener("click", () => void this.importExportMenu());
    // Re-filter once typing pauses, not on every key (thousands of sessions).
    let searchTimer = 0;
    const searchBox = root.querySelector<HTMLInputElement>(".side-search input")!;
    const applySearch = () => {
      clearTimeout(searchTimer);
      const query = searchBox.value.trim().toLowerCase();
      if (query === this.query) return;
      this.query = query;
      this.terms = searchTerms(query);
      this.inSubnet = subnetMatcher(query);
      this.render();
    };
    this.clearSearch = () => {
      searchBox.value = "";
      applySearch();
      searchBox.focus();
    };
    root.querySelector(".search-clear")!.addEventListener("click", (e) => {
      e.preventDefault();
      this.clearSearch();
    });
    searchBox.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = window.setTimeout(applySearch, 80);
    });
    // From the search box to the results without the mouse: Down goes to the
    // first match, Enter connects the only match (or goes to the first of
    // several, where Enter again connects), Esc clears the search.
    searchBox.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape" && searchBox.value) {
        e.preventDefault();
        e.stopPropagation();
        searchBox.value = "";
        applySearch();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "Enter") return;
      // A held Enter repeats: one connection per press, not one per repeat.
      if (e.key === "Enter" && e.repeat) return e.preventDefault();
      e.preventDefault();
      applySearch(); // the results of what is typed now, not 80 ms ago
      const first = this.order[0];
      // Nothing matched an address: Enter starts a session for it (as the button).
      if (!first) return void (e.key === "Enter" && this.query && this.newFromSearch());
      if (e.key === "Enter" && this.query && this.order.length === 1) {
        const s = this.session(first);
        // An address typed ("10.0.0.5", "root@web", "host:2222") connects
        // only to a session that is that address: the search matches any
        // part, and "10.0.0.5" alone matching 10.0.0.50 would log in to the
        // wrong device. That one is selected instead (Enter again connects).
        const q = this.query.trim().toLowerCase();
        const exact = !!s && [s.name, s.host, s.username && `${s.username}@${s.host}`, s.port && `${s.host}:${s.port}`].some((v) => !!v && String(v).toLowerCase() === q);
        if (s && (exact || !/[.:@]/.test(q))) {
          this.actions.connect(s);
          return;
        }
      }
      this.select([first], first);
      this.reveal(first);
      this.tree.focus();
    });
    this.wireSessionRows();
    const redraw = () => {
      if (!this.rows.length || this.redrawQueued) return;
      this.redrawQueued = true;
      requestAnimationFrame(() => {
        this.redrawQueued = false;
        this.drawWindow();
      });
    };
    this.tree.addEventListener("scroll", redraw, { passive: true });
    new ResizeObserver(redraw).observe(this.tree);
    this.tree.addEventListener("keydown", (e) => this.onKey(e));
    this.tree.addEventListener("contextmenu", (e) => {
      if ((e.target as HTMLElement).closest(".session-row, .folder-row")) return;
      e.preventDefault();
      contextMenu(e.clientX, e.clientY, [
        { label: "새 세션", icon: "Plus", action: () => this.actions.edit(null) },
        { label: "맨 위에 붙여넣기", icon: "ClipboardPaste", hint: keyHint("tree.paste"), disabled: !this.clip, action: () => this.pasteSession("") },
        "-",
        { label: "맨 위 단계를 이름순으로 정렬", icon: "ArrowUpDown", action: () => this.sortOnce("", "name") },
        { label: "맨 위 단계를 주소순으로 정렬", icon: "ArrowUpDown", action: () => this.sortOnce("", "address") },
      ]);
    });
    // Drops are handled here for every row (rows are redrawn, and only the
    // rows in view exist when there are many).
    this.tree.addEventListener("dragover", (e) => {
      if (!this.dragIds && !this.dragFolder) return;
      const at = this.dropAt(e);
      this.markDrop(at);
      if (at) e.preventDefault();
    });
    this.tree.addEventListener("dragleave", (e) => {
      if (!this.tree.contains(e.relatedTarget as Node | null)) this.markDrop(null);
    });
    this.tree.addEventListener("drop", (e) => {
      const at = this.dropAt(e);
      const [folder, ids] = [this.dragFolder, this.dragIds];
      // The drag ends here: the redraw below can remove the dragged row, and
      // a detached row's dragend reaches no listener.
      this.endDrag();
      if (!at) return;
      e.preventDefault();
      if (folder) void this.dropFolder(folder, at);
      else if (ids) void this.dropSessions(ids, at);
    });
    subscribe("sessions", () => this.render());
    // A device that sent an alert or stopped answering: its rows marked (or no longer).
    onDeviceAlerts(() => this.render());
    subscribe("folders", () => this.render());
    // The tree depends on only two settings; skip the full walk for unrelated
    // settings writes (AI run mode, "don't ask again", keybindings, …).
    subscribe("settings", () => {
      // The new-session key may have been changed in the shortcut settings.
      this.root.querySelector<HTMLElement>('[data-a="new"]')!.title = withKey("새 세션", "app.newSession");
      this.sortTitle();
      const key = `${state.settings.sessionSort}\0${state.settings.folderOrder.join("\0")}`;
      if (key === this.sortKey) return;
      this.sortKey = key;
      this.render();
    });
    this.sortTitle();
    this.render();
  }

  /** The sort button says the order in use (its icon alone does not). */
  private sortTitle() {
    this.root.querySelector<HTMLElement>('[data-a="sort"]')!.title = SORT_TITLE[state.settings.sessionSort];
  }

  /** The search text read as an address ("10.0.0.5", "root@host:2222"), when
   * it looks like one (a dot, @ or colon): a new session can start from it. As
   * typed, not lower-cased (a user name keeps its case). */
  /** A new session's settings for the search text when it is an address this
   * app opens (not "https://…"): the offer and Enter both go by it. */
  private searchDefaults() {
    const raw = this.searchText();
    return /[.@:]/.test(raw) ? sessionDefaultsFor(raw) : null;
  }

  /** The search box's text as typed (the filter itself is lower-cased). */
  /** Nothing found for "ㅈ듀" or "tjfwjd": a button for "web" or "설정", the
   * same keys with 한/영 the other way, when that finds sessions. Worked out
   * only for an empty result: one more pass over the sessions. */
  private switchedSearch(): string {
    return switchedSearchButton(this.searchText() || this.query, (terms) => state.sessions.some((s) => matchesTerms(sessionSearchText(s), terms)));
  }

  /** Put `text` in the search box and search for it. */
  private searchFor(text: string) {
    const box = this.root.querySelector<HTMLInputElement>(".side-search input")!;
    box.value = text;
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
  }

  private searchText(): string {
    return this.root.querySelector<HTMLInputElement>(".side-search input")?.value.trim() ?? "";
  }

  /** A new session from the address searched for (nothing matched it): the
   * editor opens filled in; nothing connects before the user saves. */
  private newFromSearch(): boolean {
    const defaults = this.searchDefaults();
    if (!defaults) return false;
    this.actions.edit(null, defaults);
    return true;
  }

  focusSearch() {
    this.root.querySelector<HTMLInputElement>(".side-search input")!.focus();
  }

  private matches(s: Session) {
    if (!this.query) return true;
    // A subnet searched for ("10.0.0.0/24"): the sessions whose address is in it.
    if (this.inSubnet?.(s.host)) return true;
    return matchesTerms(sessionSearchText(s), this.terms);
  }

  /** The folder tree with the sessions the search shows; `all`: every session
   * and folder, as the tree is when nothing is searched. */
  private build(all = false): FolderNode {
    const root: FolderNode = { name: "", path: "", children: new Map(), sessions: [] };
    // Sessions share a few folders: walk each folder path once.
    const nodes = new Map<string, FolderNode>([["", root]]);
    const ensure = (path: string) => {
      const known = nodes.get(path);
      if (known) return known;
      let node = root;
      let acc = "";
      for (const part of path.split("/").filter(Boolean)) {
        acc = acc ? `${acc}/${part}` : part;
        if (!node.children.has(part)) node.children.set(part, { name: part, path: acc, children: new Map(), sessions: [] });
        node = node.children.get(part)!;
      }
      nodes.set(path, node);
      return node;
    };
    if (all || !this.query) allFolders().forEach(ensure);
    for (const s of state.sessions) if (all || this.matches(s)) ensure(s.folder).sessions.push(s);
    return root;
  }

  /** Whether a session inside (at any depth) has its device marked (deviceAlerts.ts). */
  /** A row's address, the user name apart: a narrow list cuts that first
   * ("a…@10.0.17.61"), not the end of the host, which tells devices apart
   * ("admin@10.0.1…" for every switch in 10.0.17.x). */
  private addressHtml(s: Session): string {
    const { user, rest } = endpointParts(s);
    // An IPv4 address with no room for all of it is cut at its start
    // ("…0.17.61", styles.css .shost-ip), not at the end that tells apart the
    // devices of one subnet ("10.0.17…" for every switch). A name keeps its
    // start, where it says which device it is.
    const addr = (t: string, cls: string, attrs = "") =>
      /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(t)
        ? `<span class="${cls} shost-ip"${attrs}><bdi>${markTerms(t, this.terms)}</bdi></span>`
        : `<span class="${cls}"${attrs}>${markTerms(t, this.terms)}</span>`;
    if (!user) return addr(rest, "shost", " data-i18n-skip");
    return `<span class="shost addr-split" data-i18n-skip><span class="addr-user">${markTerms(user, this.terms)}</span>${addr(rest, "addr-host")}</span>`;
  }

  private alerted(node: FolderNode): boolean {
    return node.sessions.some((s) => deviceAlert(s.host)) || [...node.children.values()].some((c) => this.alerted(c));
  }

  /** Of the sessions in a folder (and its subfolders) with a tab open, the
   * state its dot shows (the most live), or null when none has one. */
  private openState(node: FolderNode): ViewState | null {
    let best: ViewState | null = null;
    const take = (st: ViewState | null | undefined) => {
      if (st && (!best || STATE_RANK[st] > STATE_RANK[best])) best = st;
    };
    node.sessions.forEach((s) => take(this.openTabs.get(s.id)));
    node.children.forEach((c) => take(this.openState(c)));
    return best;
  }

  private count(node: FolderNode): number {
    let n = node.sessions.length;
    node.children.forEach((c) => (n += this.count(c)));
    return n;
  }

  /** The open tabs (by session id and state), told on every workspace change:
   * a session with one shows a dot, so a device already open is seen before
   * it is opened twice. Redrawn only when what the dots show changes (a tab
   * opened or closed, a connection made or lost), not on each change. */
  setOpenTabs(tabs: { sessionId: string; state: ViewState }[]) {
    const next = new Map<string, ViewState>();
    for (const { sessionId, state } of tabs) {
      const was = next.get(sessionId);
      if (!was || STATE_RANK[state] > STATE_RANK[was]) next.set(sessionId, state);
    }
    const key = [...next].map(([id, st]) => `${id}:${st}`).sort().join(",");
    if (key === this.openKey) return;
    this.openKey = key;
    this.openTabs = next;
    this.render();
  }

  render() {
    // Selected sessions that were deleted, or are hidden by a search or a
    // closed folder, are dropped below (only shown rows stay selected).
    const root = this.build();
    const html: string[] = [];
    const heights: number[] = [];
    const order: string[] = [];
    this.rowIndex.clear();
    const mode = state.settings.sessionSort;
    const bySession = sessionCompare(mode, mode === "manual" ? sessionPositions() : new Map());
    const byFolder = folderCompare(mode, state.settings.folderOrder);
    const walk = (node: FolderNode, depth: number) => {
      const folders = [...node.children.values()].sort((a, b) => byFolder(a.path, b.path));
      for (const f of folders) {
        const open = this.query ? true : !collapsed.has(f.path);
        // A closed folder hides its sessions' open-tab dots: one shows on it.
        const hiddenOpen = open || !this.openTabs.size ? null : this.openState(f);
        html.push(`<div class="folder-row" data-folder="${esc(f.path)}" draggable="true" style="--depth:${depth}">
            <span class="chev">${icon(open ? "ChevronDown" : "ChevronRight", 14)}</span>
            ${icon(open ? "FolderOpen" : "Folder", 15, "folder-ico")}
            <span class="fname" data-i18n-skip>${esc(f.name)}</span>${
              hiddenOpen ? `<span class="row-open ${hiddenOpen}" title="${esc(`탭이 열려 있음 · ${STATE_TEXT[hiddenOpen]}`)}"></span>` : ""
            }${
              // A closed folder hides its marked sessions: it shows that one is inside.
              !open && this.alerted(f) ? `<span class="row-alert" title="주의가 필요한 장비">${icon("TriangleAlert", 12)}</span>` : ""
            }<span class="count">${this.count(f)}</span></div>`);
        heights.push(FOLDER_H);
        if (open) walk(f, depth + 1);
      }
      const sessions = [...node.sessions].sort(bySession);
      for (const s of sessions) {
        const p = PROTOCOLS[s.protocol];
        this.rowIndex.set(s.id, html.length);
        html.push(`<div class="session-row${this.picked.has(s.id) ? " selected" : ""}" data-session="${s.id}" data-own-tip draggable="true"
            style="--depth:${depth};--proto:${p.color}">
            <span class="proto-tag" data-i18n-skip>${p.badge}</span>
            <span class="srow-text"><span class="sname" data-i18n-skip>${markTerms(s.name, this.terms)}</span>${this.addressHtml(s)}</span>
            ${this.openTabs.has(s.id) ? `<span class="row-open ${this.openTabs.get(s.id)}" title="${esc(`탭이 열려 있음 · ${STATE_TEXT[this.openTabs.get(s.id)!]}`)}"></span>` : ""}
            ${isProduction(s) ? `<span class="row-prod" title="운영 서버로 표시한 세션">운영</span>` : ""}
            ${s.pinned ? `<span class="row-pin" title="홈 화면에 고정됨">${icon("Pin", 12)}</span>` : ""}
            ${deviceAlert(s.host) ? `<span class="row-alert" title="${esc(deviceAlert(s.host)!)}">${icon("TriangleAlert", 12)}</span>` : ""}
            <button class="row-go" data-go title="연결" tabindex="-1">${icon("Play", 13)}</button></div>`);
        heights.push(SESSION_H);
        order.push(s.id);
      }
    };
    walk(root, 0);
    this.order = order;
    // The card shown says what the session says now (a tab opened, a rename),
    // or goes when its row is gone.
    if (this.tip) {
      const s = this.rowIndex.has(this.tip.id) ? this.session(this.tip.id) : undefined;
      if (s) {
        this.tip.el.innerHTML = this.tipHtml(s);
        this.tip.row = null; // the rows were redrawn: the next mouseover places it again
      } else this.hideTip();
    }
    // A selection hidden by a search or a collapsed folder is dropped: keys
    // and bulk actions act only on rows the user can see highlighted.
    const shown = new Set(order);
    for (const id of this.picked) if (!shown.has(id)) this.picked.delete(id);
    if (this.selected && !shown.has(this.selected)) this.selected = null;
    if (this.anchor && !shown.has(this.anchor)) this.anchor = null;
    const loadProblem = sessionsLoadProblem();
    if (!html.length) {
      html.push(
        loadProblem && !this.query
          ? // The saved list could not be read: saving is off, so offer no new
            // session, only what the user can do about the file.
            `<div class="tree-empty">${icon("TriangleAlert", 26)}<p>세션 목록 파일을 읽지 못했습니다</p>
               <p class="muted small tree-problem">${esc(loadProblem)}</p>
               <button class="btn btn-sm" data-reset-sessions>${icon("RotateCcw", 14)}빈 목록으로 새로 시작…</button></div>`
          : this.query
          ? `<div class="tree-empty">${icon("Search", 22)}<p>"${esc(userText(this.searchText() || this.query))}"와 일치하는 세션이 없습니다</p>${
              this.searchDefaults() ? `<button class="btn btn-sm" data-new-from-search>${icon("Plus", 14)}이 주소로 새 세션 만들기…</button>` : ""
            }${this.switchedSearch()}<button class="btn btn-sm" data-clear-search>${icon("X", 14)}검색 지우기</button></div>`
          : `<div class="tree-empty">${icon("Server", 26)}<p>저장된 세션이 없습니다</p>
               <button class="btn btn-primary btn-sm" data-first>${icon("Plus", 14)}첫 세션 만들기</button>
               <button class="btn btn-sm" data-import>${icon("Download", 14)}다른 프로그램에서 가져오기</button></div>`,
      );
    }
    // Most changes do not alter what the tree shows (a connect only updates the
    // session's last-used time): keep the DOM as it is then.
    const markup = html.join("");
    if (markup === this.shown) return;
    this.shown = markup;
    if (html.length > TREE_WINDOW_MIN) {
      this.rows = html;
      this.tops = [];
      let y = 0;
      for (const h of heights) {
        this.tops.push(y);
        y += h;
      }
      this.total = y;
      this.drawn = null;
      return this.drawWindow();
    }
    this.rows = [];
    this.tree.innerHTML = markup;
    this.tree.querySelector("[data-first]")?.addEventListener("click", () => this.actions.edit(null));
    this.tree.querySelector("[data-new-from-search]")?.addEventListener("click", () => this.newFromSearch());
    this.tree.querySelector("[data-clear-search]")?.addEventListener("click", () => this.clearSearch());
    this.tree.querySelector<HTMLElement>("[data-search-other]")?.addEventListener("click", (e) => this.searchFor((e.currentTarget as HTMLElement).dataset.searchOther!));
    this.tree.querySelector("[data-reset-sessions]")?.addEventListener("click", () => void this.resetSessionList());
    this.tree.querySelector("[data-import]")?.addEventListener("click", async (e) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const mod = await import("./importExport").catch((err) => void toast(errorText(err), "error"));
      if (!mod) return;
      const { importMenuItems } = mod;
      contextMenu(r.left, r.bottom + 4, importMenuItems());
    });
    this.wireRows();
  }

  /** Many sessions: rows in display order, and each one's offset in the tree. */
  private rows: string[] = [];
  private tops: number[] = [];
  private total = 0;
  private drawn: { first: number; last: number } | null = null;
  /** Session ids in display order (sessions inside closed folders are left out). */
  private order: string[] = [];
  /** Session id → its index in `rows`/`tops`, so reveal() is O(1), not a scan. */
  private rowIndex = new Map<string, number>();
  /** sessionSort + folderOrder at the last settings-driven render (skip if unchanged). */
  private sortKey = "";

  /** Thousands of sessions: only the rows in view (and a margin) are in the
   * DOM, between spacers that keep the scroll height. A full tree of 3000
   * sessions took about 0.2 s to draw on every change. */
  private drawWindow() {
    const n = this.rows.length;
    if (!n) return;
    const top = Math.max(0, this.tree.scrollTop - 2);
    const view = this.tree.clientHeight || 800;
    const at = (y: number) => {
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.tops[mid] <= y) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    };
    const vFirst = at(top);
    const vLast = Math.min(n, at(top + view) + 1);
    const d = this.drawn;
    if (d && (vFirst >= d.first + TREE_MARGIN / 3 || d.first === 0) && (vLast <= d.last - TREE_MARGIN / 3 || d.last === n)) return;
    const first = Math.max(0, vFirst - TREE_MARGIN);
    const last = Math.min(n, vLast + TREE_MARGIN);
    this.drawn = { first, last };
    const after = this.total - (last < n ? this.tops[last] : this.total);
    this.tree.innerHTML =
      `<div class="tree-spacer" style="height:${this.tops[first]}px"></div>` + this.rows.slice(first, last).join("") + `<div class="tree-spacer" style="height:${after}px"></div>`;
    // The row markup was made at render time; the selection may have changed since.
    this.tree.querySelectorAll<HTMLElement>(".session-row").forEach((r) => r.classList.toggle("selected", this.picked.has(r.dataset.session!)));
    this.wireRows();
  }

  /** Scroll a session's row into view (drawing it first when rows are windowed). */
  private reveal(id: string) {
    if (this.rows.length) {
      const i = this.rowIndex.get(id) ?? -1;
      if (i >= 0) {
        const y = this.tops[i];
        const h = (i + 1 < this.rows.length ? this.tops[i + 1] : this.total) - y;
        if (y < this.tree.scrollTop) this.tree.scrollTop = y;
        else if (y + h > this.tree.scrollTop + this.tree.clientHeight) this.tree.scrollTop = y + h - this.tree.clientHeight;
        this.drawWindow();
      }
    }
    this.tree.querySelector(`[data-session="${id}"]`)?.scrollIntoView({ block: "nearest" });
  }

  private session(id: string) {
    return state.sessions.find((s) => s.id === id);
  }

  /** Selected sessions in tree order. */
  private pickedSessions(): Session[] {
    const byId = new Map(state.sessions.map((s) => [s.id, s]));
    return this.visibleIds().flatMap((id) => (this.picked.has(id) && byId.get(id)) || []);
  }

  /** Every session in a folder and its subfolders, in the order the tree shows
   * them, whether or not a search or a closed folder hides them now: the
   * tree's own folders walked as render() walks them (subfolders first, then
   * the folder's own sessions). */
  private folderSessions(path: string): Session[] {
    let node: FolderNode | undefined = this.build(true);
    for (const part of path.split("/").filter(Boolean)) node = node?.children.get(part);
    if (!node) return [];
    const mode = state.settings.sessionSort;
    const bySession = sessionCompare(mode, mode === "manual" ? sessionPositions() : new Map());
    const byFolder = folderCompare(mode, state.settings.folderOrder);
    const out: Session[] = [];
    const walk = (n: FolderNode) => {
      for (const f of [...n.children.values()].sort((a, b) => byFolder(a.path, b.path))) walk(f);
      out.push(...[...n.sessions].sort(bySession));
    };
    walk(node);
    return out;
  }

  /** Open every session given (a folder's, or a multi-selection), asking first
   * when there are many. */
  private async connectAll(list: Session[]) {
    if (list.length > 10) {
      const ok = await confirmDialog({
        title: "모두 연결",
        message: `세션 ${list.length}개를 한꺼번에 엽니다. 계속할까요?`,
        confirm: "모두 연결",
        icon: "Play",
        // Starts on Cancel: an Enter meant for the tree does not open them all.
        focusCancel: true,
      });
      if (!ok) return;
    }
    list.forEach((s) => this.actions.connect(s));
  }

  private visibleIds(): string[] {
    return this.order;
  }

  /** Select exactly `ids` and focus `focus`, updating the rows without a re-render. */
  private select(ids: Iterable<string>, focus: string | null, anchor = focus) {
    this.picked = new Set(ids);
    this.selected = focus;
    this.anchor = anchor;
    this.tree.querySelectorAll<HTMLElement>(".session-row").forEach((r) => r.classList.toggle("selected", this.picked.has(r.dataset.session!)));
  }

  /** Click with Ctrl (toggle) / Shift (range from the anchor) / nothing (single). */
  private clickSelect(id: string, e: MouseEvent | KeyboardEvent) {
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(this.picked);
      if (next.has(id)) {
        next.delete(id);
        // Keys act on the focused row: never leave it on one just deselected.
        const rest = this.visibleIds().filter((x) => next.has(x));
        return this.select(next, rest.at(-1) ?? null);
      }
      next.add(id);
      return this.select(next, id);
    }
    if (e.shiftKey && this.anchor) {
      const ids = this.visibleIds();
      const [a, b] = [ids.indexOf(this.anchor), ids.indexOf(id)];
      if (a >= 0 && b >= 0) return this.select(ids.slice(Math.min(a, b), Math.max(a, b) + 1), id, this.anchor);
    }
    this.select([id], id);
  }

  private wireRows() {
    this.tree.querySelectorAll<HTMLElement>(".folder-row").forEach((row) => {
      const path = row.dataset.folder!;
      row.addEventListener("click", () => {
        // While searching every folder is shown open; a click must not
        // silently collapse it for later.
        if (this.query) return;
        if (collapsed.has(path)) collapsed.delete(path);
        else collapsed.add(path);
        saveCollapsed();
        this.render();
      });
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        // The selected ones not in this folder already (one clicked there
        // a moment ago would be offered a move to where it is).
        const folderOf = this.picked.size ? new Map(state.sessions.map((s) => [s.id, s.folder])) : null;
        const movable = [...this.picked].filter((id) => folderOf?.has(id) && folderOf.get(id) !== path);
        const n = movable.length;
        const inside = this.folderSessions(path);
        const watchable = watchTargets(inside).length;
        contextMenu(e.clientX, e.clientY, [
          ...(n ? [{ label: `선택한 세션 ${n}개를 여기로 이동`, icon: "FolderSync", action: () => this.moveTo(movable, path) }, "-" as const] : []),
          { label: "이 폴더에 새 세션", icon: "Plus", action: () => this.actions.edit(null, { folder: path }) },
          { label: `이 폴더의 세션 ${inside.length}개 모두 연결`, icon: "Play", disabled: !inside.length, action: () => void this.connectAll(inside) },
          {
            label: "이 폴더의 세션 연결 확인",
            icon: "Activity",
            disabled: !inside.length,
            action: () => void checkReachableMany(inside, (s) => this.connectCurrent(s)),
          },
          // A floor's or a site's switches after maintenance, as the multi-selection offers it.
          // Counted as the window takes them (no serial ports, each address once).
          { label: `이 폴더의 장비 ${watchable}개를 연속 ping으로 지켜보기`, icon: "Radar", disabled: !watchable, action: () => openMultiWatch(inside, undefined, true) },
          // One per line, as the multi-selection copies them: a host list to paste elsewhere.
          { label: `이 폴더의 주소 ${inside.length}개 복사`, icon: "ClipboardList", disabled: !inside.length, action: () => void copyAddresses(inside) },
          { label: "여기에 붙여넣기", icon: "ClipboardPaste", hint: keyHint("tree.paste"), disabled: !this.clip, action: () => this.pasteSession(path) },
          { label: "하위 폴더 만들기", icon: "FolderPlus", action: () => this.newFolder(path) },
          { label: "이 폴더 안을 이름순으로 정렬", icon: "ArrowUpDown", action: () => this.sortOnce(path, "name") },
          { label: "이 폴더 안을 주소순으로 정렬", icon: "ArrowUpDown", action: () => this.sortOnce(path, "address") },
          { label: "이름 바꾸기", icon: "Pencil", action: () => this.renameFolder(path) },
          "-",
          { label: "폴더 삭제", icon: "Trash2", danger: true, action: () => this.deleteFolder(path) },
        ]);
      });
    });
  }

  /** Session rows: one listener per event on the tree (not five per row,
   * re-created on every redraw of thousands of sessions). */
  private wireSessionRows() {
    const rowSession = (e: Event) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".session-row");
      return row ? this.session(row.dataset.session!) : undefined;
    };
    this.tree.addEventListener("click", (e) => {
      const s = rowSession(e);
      if (!s) return;
      if ((e.target as HTMLElement).closest("[data-go]")) {
        this.muteTip(e);
        return this.actions.connect(s);
      }
      this.clickSelect(s.id, e);
    });
    this.tree.addEventListener("dblclick", (e) => {
      const s = rowSession(e);
      if (s && !(e.target as HTMLElement).closest("[data-go]")) {
        this.muteTip(e);
        this.actions.connect(s);
      }
    });
    // The hover card follows the mouse from row to row; a folder row, the
    // empty space, a scroll, a drag, a key or a menu puts it away.
    this.tree.addEventListener("mouseover", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>(".session-row");
      if (row?.dataset.session !== this.tipMuted) this.tipMuted = null;
      if (row && !this.tipMuted && !this.dragIds && !this.dragFolder) this.showTip(row);
      else this.hideTip();
    });
    this.tree.addEventListener("mouseleave", () => {
      this.tipMuted = null;
      this.hideTip();
    });
    // The card is for the mouse: keys (moving the selection, Shift+F10 or the
    // menu key for the menu) put it away, or it would cover what they open.
    this.tree.addEventListener("keydown", () => this.hideTip(), true);
    this.tree.addEventListener("scroll", () => this.hideTip(), { passive: true });
    window.addEventListener("blur", () => this.hideTip());
    this.tree.addEventListener("contextmenu", (e) => {
      this.hideTip();
      const s = rowSession(e);
      if (!s) return;
      e.preventDefault();
      if (this.picked.has(s.id) && this.picked.size > 1) return this.bulkMenu(e.clientX, e.clientY);
      this.select([s.id], s.id);
      this.sessionMenu(s, e.clientX, e.clientY);
    });
    this.tree.addEventListener("dragstart", (e) => {
      this.hideTip();
      // A drag whose end was never reported (its row was redrawn) is over.
      this.endDrag();
      const folderRow = (e.target as HTMLElement).closest<HTMLElement>(".folder-row");
      if (folderRow) {
        this.dragFolder = folderRow.dataset.folder!;
        e.dataTransfer!.effectAllowed = "move";
        e.dataTransfer!.setData("text/plain", this.dragFolder);
        folderRow.classList.add("dragging");
        return;
      }
      const s = rowSession(e);
      if (!s) return;
      if (!this.picked.has(s.id)) this.select([s.id], s.id);
      this.dragIds = [...this.picked];
      e.dataTransfer!.effectAllowed = "move";
      e.dataTransfer!.setData("text/plain", this.dragIds.join("\n"));
      this.tree.querySelectorAll<HTMLElement>(".session-row.selected").forEach((r) => r.classList.add("dragging"));
    });
    // On the document: the dragged row may have been replaced by a redraw
    // (a save mid-drag), and then its dragend never reaches the tree.
    document.addEventListener("dragend", () => this.endDrag());
  }

  /** Open the file browser for a session, warning when its route (jump host /
   * SSH gateway) is one the file backend cannot use. */
  private openFileBrowser(source: Session, fileSession: Session) {
    const blocked = fileTransferBlockedReason(source);
    if (blocked) return toast(blocked, "error", 7000);
    this.actions.openFiles(fileSession);
  }

  private sessionMenu(s: Session, x: number, y: number) {
    contextMenu(x, y, [
      // Already open (the dot): its tab, before another connection to it.
      ...(this.openTabs.has(s.id) ? [{ label: "이 장비의 탭으로 이동", icon: "SquareTerminal", action: () => this.actions.goToTab(s.id) }] : []),
      { label: "연결", icon: "Play", hint: keyHint("tree.connect"), action: () => this.actions.connect(s) },
      ...(s.protocol === "ssh" ? [{ label: "SFTP 파일 브라우저 열기", icon: "FolderLock", action: () => this.openFileBrowser(s, s) }] : []),
      ...(s.protocol === "telnet" ? [{ label: "FTP 파일 브라우저 열기", icon: "FolderLock", action: () => this.openFileBrowser(s, fileSessionFor(s, "ftp")) }] : []),
      ...(s.protocol !== "serial" && s.protocol !== "tftp" ? [{ label: "연결 확인", icon: "Activity", action: () => void checkReachable(s) }] : []),
      // Ping, a trace or other ports to its address, as from its connection history.
      ...(s.protocol !== "serial" ? [{ label: "네트워크 도구로 확인", icon: "Activity", hint: "ping · 포트", action: () => openNetworkTools(s.host) }] : []),
      ...(String(s.options.wolMac ?? "").trim() ? [{ label: "Wake-on-LAN (전원 켜기)", icon: "Power", action: () => void this.wake(s) }] : []),
      // A known one (a noisy device): put away without connecting.
      ...(deviceAlert(s.host) ? [{ label: "경고 표시 지우기", icon: "BellOff", action: () => clearDeviceAlert(s.host) }] : []),
      { label: "주소 복사", icon: "ClipboardList", hint: keyHint("tree.copyAddress"), action: () => void copyAddresses([s]) },
      // Whether there is any record (lastConnect reads the cache; connectHistory would copy the whole log).
      ...(lastConnect(s.id) ? [{ label: "연결 기록…", icon: "History", action: () => openConnectHistory(s, (x) => this.actions.connect(x), (id) => (this.openTabs.has(id) ? () => this.actions.goToTab(id) : null)) }] : []),
      ...this.deviceRenameItems([s]),
      s.pinned
        ? { label: "홈 화면 고정 해제", icon: "PinOff", action: () => void pinSessions([s.id], false) }
        : { label: "홈 화면에 고정", icon: "Pin", action: () => void pinSessions([s.id], true) },
      "-",
      { label: "편집", icon: "Pencil", hint: keyHint("tree.edit"), action: () => this.actions.edit(s) },
      { label: "복사", icon: "Copy", hint: keyHint("tree.copy"), action: () => this.copySession(s) },
      { label: "붙여넣기", icon: "ClipboardPaste", hint: keyHint("tree.paste"), disabled: !this.clip, action: () => this.pasteSession(s.folder) },
      { label: "복제", icon: "CopyPlus", action: () => this.pasteSession(s.folder, s) },
      // As for several (bulkMove), without dragging it there or opening the editor.
      { label: "폴더로 이동…", icon: "FolderSync", action: () => this.bulkMove([s]) },
      "-",
      { label: "삭제", icon: "Trash2", hint: keyHint("tree.delete"), danger: true, action: () => this.deleteSession(s) },
    ]);
  }

  /** The session's recent connections (connectLog.ts), newest first: when,
   * for how long, how each ended. Only read here; nothing connects. */
  /** Sessions named otherwise than the device behind them calls itself (the
   * host name remembered from their last connection, options.osName): each
   * takes that name, with one save, when the user picks it; the notice undoes
   * it. Nothing when none differs. Only what is remembered: nothing connects. */
  private deviceRenameItems(list: Session[]): MenuItem[] {
    const names = new Map<string, string>();
    for (const s of list) {
      const name = typeof s.options.osName === "string" ? s.options.osName.trim() : "";
      if (name && name.toLowerCase() !== s.name.trim().toLowerCase()) names.set(s.id, name);
    }
    if (!names.size) return [];
    const old = new Map(list.filter((s) => names.has(s.id)).map((s) => [s.id, s.name]));
    // True once saved; a refused save says why.
    const save = (to: Map<string, string>) =>
      renameSessions(to).then(
        () => true,
        (err) => (toast(errorText(err), "error"), false),
      );
    // Undone only for the sessions that still have the name given here: one
    // renamed again since (or deleted) keeps what it has now.
    const undo = () => {
      const back = new Map([...old].filter(([id]) => state.sessions.find((s) => s.id === id)?.name === names.get(id)));
      if (back.size < old.size) toast("그 뒤에 이름이 바뀐 세션은 되돌리지 않았습니다", "info");
      if (back.size) void save(back);
    };
    const one = names.size === 1 && list.length === 1 ? [...names.values()][0] : null;
    return [
      {
        label: one ? `세션 이름을 장비 이름으로 바꾸기 · ${userText(one)}` : `${names.size}개 세션 이름을 장비 이름으로 바꾸기`,
        icon: "Pencil",
        action: () =>
          void save(names).then((saved) => {
            if (!saved) return;
            const undoAction = { label: "되돌리기", run: undo };
            if (one) toast(`세션 이름을 바꿨습니다: ${userText(old.get(list[0].id) ?? "")} → ${userText(one)}`, "success", 8000, undoAction);
            else toast(`${names.size}개 세션 이름을 장비 이름으로 바꿨습니다`, "success", 8000, undoAction);
          }),
      },
    ];
  }

  /** Send a Wake-on-LAN magic packet to the session's saved MAC address. */
  private async wake(s: Session) {
    const mac = String(s.options.wolMac ?? "").trim();
    if (!mac) return;
    const broadcast = String(s.options.wolBroadcast ?? "").trim() || undefined;
    try {
      await api.wakeOnLan(mac, broadcast);
      toast(`${userText(s.name || s.host)}에 Wake-on-LAN 신호를 보냈습니다`, "success", 3000);
    } catch (err) {
      toast(errorText(err), "error");
    }
  }

  /** Menu for a multi-selection. */
  private bulkMenu(x: number, y: number) {
    const list = this.pickedSessions();
    contextMenu(x, y, [
      { label: `${list.length}개 세션 연결`, icon: "Play", hint: keyHint("tree.connect"), action: () => void this.connectAll(list) },
      "-",
      { label: `${list.length}개 세션 연결 확인`, icon: "Activity", action: () => void checkReachableMany(list, (s) => this.connectCurrent(s)) },
      // After a maintenance window: which of them are back, as it happens.
      { label: `${list.length}개 장비를 연속 ping으로 지켜보기`, icon: "Radar", action: () => openMultiWatch(list, undefined, true) },
      { label: "한꺼번에 수정…", icon: "Pencil", hint: keyHint("tree.edit"), action: () => this.bulkEdit(list) },
      { label: "폴더로 이동…", icon: "FolderSync", action: () => this.bulkMove(list) },
      // One per line, in the order shown: a list of hosts to paste elsewhere.
      { label: `주소 ${list.length}개 복사`, icon: "ClipboardList", hint: keyHint("tree.copyAddress"), action: () => void copyAddresses(list) },
      ...this.deviceRenameItems(list),
      // Unpin when every one is pinned already; otherwise pin them all.
      list.every((s) => s.pinned)
        ? { label: `${list.length}개 홈 화면 고정 해제`, icon: "PinOff", action: () => void pinSessions(list.map((s) => s.id), false) }
        : { label: `${list.length}개 홈 화면에 고정`, icon: "Pin", action: () => void pinSessions(list.map((s) => s.id), true) },
      "-",
      { label: `${list.length}개 삭제`, icon: "Trash2", hint: keyHint("tree.delete"), danger: true, action: () => this.bulkDelete(list) },
    ]);
  }

  private showTip(row: HTMLElement) {
    // Moving over the row's own parts: already placed.
    if (this.tip?.row === row) return;
    const id = row.dataset.session!;
    const s = this.session(id);
    if (!s) return this.hideTip();
    if (!this.tip) {
      const el = document.createElement("div");
      el.className = "session-tip";
      el.setAttribute("role", "tooltip");
      document.body.append(el);
      this.tip = { el, id: "", row: null };
    }
    const tip = this.tip;
    tip.row = row;
    if (tip.id !== id) {
      tip.id = id;
      tip.el.innerHTML = this.tipHtml(s);
    }
    // Beside the row, just right of the sidebar; kept inside the window.
    const r = row.getBoundingClientRect();
    const side = this.tree.getBoundingClientRect();
    const h = tip.el.offsetHeight;
    tip.el.style.left = `${Math.round(side.right + 6)}px`;
    tip.el.style.top = `${Math.round(Math.max(8, Math.min(r.top - 4, window.innerHeight - h - 8)))}px`;
  }

  private muteTip(e: Event) {
    this.tipMuted = (e.target as HTMLElement).closest<HTMLElement>(".session-row")?.dataset.session ?? null;
    this.hideTip();
  }

  private hideTip() {
    this.tip?.el.remove();
    this.tip = null;
  }

  /** What the hover card says: where the session goes and how it last went. */
  private tipHtml(s: Session): string {
    const p = PROTOCOLS[s.protocol];
    const line = (label: string, value: string, cls = "") => `<dt>${label}</dt><dd class="${cls}" data-i18n-skip>${value}</dd>`;
    const rows: string[] = [line("주소", esc(endpoint(s)), "mono")];
    const open = this.openTabs.get(s.id);
    if (open) rows.push(`<dt>상태</dt><dd><span class="row-open ${open}"></span>${STATE_TEXT[open]}</dd>`);
    const jump = typeof s.options.jumpHost === "string" ? s.options.jumpHost.trim() : "";
    if (jump) rows.push(line("점프 호스트", esc(jump), "mono"));
    // What the app recognised there (the search finds it too): the device's own words, kept as written.
    const words = [s.options.osLabel, s.options.osName].filter((v): v is string => typeof v === "string" && !!v.trim()).map((v) => v.trim());
    if (words.length) rows.push(line("장비", esc(words.join(" · "))));
    // An absolute time, with how that connection ended (the history's words)
    // when the history has a record about as recent as the last use.
    const last = lastConnect(s.id);
    const record = last && (!s.lastUsed || last.at >= s.lastUsed - 60_000) ? last : undefined;
    const at = record?.at ?? s.lastUsed;
    if (at) {
      const how = record ? endedWord(record) : null;
      rows.push(`<dt>마지막 연결</dt><dd><span data-i18n-skip>${esc(clockAt(at))}</span>${how ? ` · <span>${esc(how)}</span>` : ""}</dd>`);
    }
    const notes = s.notes.trim();
    if (notes) rows.push(line("메모", esc(notes.split("\n").slice(0, 4).join("\n")), "notes"));
    const alert = deviceAlert(s.host);
    return `<div class="tip-head" style="--proto:${p.color}"><span class="tip-proto">${p.label}</span><b data-i18n-skip>${esc(s.name)}</b></div>
      <dl>${rows.join("")}</dl>${alert ? `<div class="tip-alert">${icon("TriangleAlert", 12)}<span>${esc(alert)}</span></div>` : ""}`;
  }

  private endDrag() {
    if (!this.dragIds && !this.dragFolder) return;
    this.dragIds = null;
    this.dragFolder = null;
    this.markDrop(null);
    this.tree.querySelectorAll(".dragging").forEach((r) => r.classList.remove("dragging"));
  }

  private sortMenu(x: number, y: number) {
    const mode = state.settings.sessionSort;
    const item = (m: SessionSort, label: string, action: () => unknown) => ({ label, checked: mode === m, action });
    contextMenu(x, y, [
      item("name", "이름순 (AP2가 AP10보다 먼저)", () => updateSettings({ sessionSort: "name" })),
      item("address", "주소순 (IP를 숫자로)", () => updateSettings({ sessionSort: "address" })),
      item("recent", "최근 연결순", () => updateSettings({ sessionSort: "recent" })),
      item("manual", "사용자 지정 (끌어서 순서 바꾸기)", () => startManualOrder()),
    ]);
  }

  /** Sort what a folder holds once (the manual order keeps it). */
  private async sortOnce(folder: string, by: "name" | "address") {
    const wasManual = state.settings.sessionSort === "manual";
    await sortFolder(folder, by);
    if (!wasManual) toast("정렬을 '사용자 지정'으로 바꿨습니다. 이제 끌어서 순서를 바꿀 수 있습니다", "info", 4000);
  }

  /** Where the dragged rows would land at this point, or null where they
   * cannot go. Sessions: before/after a session (upper/lower half), into a
   * folder, or the top level. Folders: before/after a folder (its upper or
   * lower quarter), into it (the middle), or the top level. */
  private dropAt(e: DragEvent): DropAt | null {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".session-row, .folder-row");
    if (!row) return { row: null, where: "into" };
    const r = row.getBoundingClientRect();
    const y = (e.clientY - r.top) / Math.max(1, r.height);
    if (row.classList.contains("folder-row")) {
      if (this.dragIds) return { row, where: "into" };
      const path = row.dataset.folder!;
      if (this.dragFolder && (path === this.dragFolder || path.startsWith(this.dragFolder + "/"))) return null;
      return { row, where: y < 0.25 ? "before" : y > 0.75 ? "after" : "into" };
    }
    if (this.dragFolder) return null;
    if (this.dragIds?.includes(row.dataset.session!)) return null;
    return { row, where: y < 0.5 ? "before" : "after" };
  }

  private markDrop(at: DropAt | null) {
    const el = at?.row ?? null;
    const cls = at ? (at.where === "into" ? "drop-target" : `drop-${at.where}`) : "";
    if (this.dropMark && (this.dropMark !== el || !this.dropMark.classList.contains(cls))) {
      this.dropMark.classList.remove("drop-target", "drop-before", "drop-after");
    }
    this.dropMark = el;
    if (el && cls) el.classList.add(cls);
  }

  private async dropSessions(ids: string[], at: DropAt) {
    // Dragged in the order they are shown.
    const shown = new Map(this.order.map((id, i) => [id, i]));
    const list = [...ids].sort((a, b) => (shown.get(a) ?? 0) - (shown.get(b) ?? 0));
    if (!at.row) return this.moveTo(list, "");
    if (at.row.classList.contains("folder-row")) return this.moveTo(list, at.row.dataset.folder!);
    const target = this.session(at.row.dataset.session!);
    if (!target) return;
    // Onto a row of another folder in an automatic order: only the folder
    // changes. Among its own folder (or in the manual order) it is a reorder.
    const sameFolder = list.every((id) => this.session(id)?.folder === target.folder);
    if (state.settings.sessionSort !== "manual" && !sameFolder) return this.moveTo(list, target.folder);
    const undo = folderSnapshot();
    const switched = adoptManualOrder();
    await placeSessions(list, target.folder, target.id, at.where === "before" ? "before" : "after", switched ? undo : undefined);
    if (switched) toast("정렬을 '사용자 지정'으로 바꿨습니다. 끌어서 놓은 순서가 그대로 유지됩니다", "info", 4000);
    this.refocus();
  }

  private async dropFolder(path: string, at: DropAt) {
    const anchor = at.row?.dataset.folder ?? "";
    // Before/after another folder sets the manual order; into one does not.
    const undo = folderSnapshot();
    const switched = at.where !== "into" && adoptManualOrder();
    const err = await placeFolder(path, anchor, at.where, switched ? undo : undefined);
    if (err) {
      // Refused (a folder of that name there already): the sort switched to
      // the manual order for this move goes back as it was, unasked.
      if (switched) undo();
      this.render();
      return void toast(err, "warn");
    }
    if (at.where === "into" && anchor) {
      collapsed.delete(anchor);
      saveCollapsed();
    }
    if (switched) toast("정렬을 '사용자 지정'으로 바꿨습니다. 끌어서 놓은 순서가 그대로 유지됩니다", "info", 4000);
    this.render();
  }

  /** Alt+Up / Alt+Down: move the selected session one place within its folder. */
  private async nudge(step: -1 | 1) {
    const s = this.selected && this.picked.size <= 1 ? this.session(this.selected) : undefined;
    if (!s) return;
    // One id→session map instead of a find() per visible row (O(n) not O(n²)).
    const byId = new Map(state.sessions.map((x) => [x.id, x]));
    const siblings = this.order.filter((id) => byId.get(id)?.folder === s.folder);
    const next = siblings[siblings.indexOf(s.id) + step];
    if (!next) return;
    const undo = folderSnapshot();
    const switched = adoptManualOrder();
    await placeSessions([s.id], s.folder, next, step < 0 ? "before" : "after", switched ? undo : undefined);
    if (switched) toast("정렬을 '사용자 지정'으로 바꿨습니다", "info", 3000);
    this.reveal(s.id);
  }

  private async moveTo(ids: string[], folder: string) {
    collapsed.delete(folder);
    saveCollapsed();
    await moveSessions(ids, folder);
    this.refocus();
  }

  /** After a dialog, keep keyboard control in the tree (the menu item that opened it is gone). */
  private refocus() {
    setTimeout(() => this.tree.focus({ preventScroll: true }), 0);
  }

  private bulkMove(list: Session[]) {
    const folders = allFolders();
    const m = modal({
      title: list.length === 1 ? `${userText(list[0].name)}을(를) 폴더로 이동` : `세션 ${list.length}개를 폴더로 이동`,
      icon: "FolderSync",
      body: `<form class="form" data-form>
          <label class="field"><span>대상 폴더 (비우면 최상위, 없는 폴더는 새로 만듭니다)</span>
            <input name="folder" list="bx-folders" value="${esc(list[0].folder)}" autocomplete="off" spellcheck="false" placeholder="예: 서버/운영"/></label>
          <datalist id="bx-folders">${folders.map((f) => `<option value="${esc(f)}"></option>`).join("")}</datalist>
        </form>`,
      footer: `<button class="btn" data-close>취소</button><button class="btn btn-primary" data-ok>이동</button>`,
    });
    const form = m.root.querySelector<HTMLFormElement>("[data-form]")!;
    // The current folder selected: typing replaces it, the arrow keeps it.
    const input = form.querySelector<HTMLInputElement>("[name=folder]")!;
    input.focus();
    input.select();
    const submit = async () => {
      const folder = input.value.split("/").map((p) => p.trim()).filter(Boolean).join("/");
      m.close();
      await this.moveTo(list.map((s) => s.id), folder);
      toast(`세션 ${list.length}개를 ${folder ? userText(`"${folder}"`) : "최상위"}(으)로 옮겼습니다`, "success");
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    m.root.querySelector("[data-ok]")!.addEventListener("click", submit);
  }

  /** Change the checked fields on every selected session at once. */
  private bulkEdit(list: Session[]) {
    const row = (key: string, label: string, control: string) =>
      `<div class="bulk-row"><label class="check"><input type="checkbox" data-on="${key}"/><span>${label}</span></label>
         <div class="field">${control}</div></div>`;
    const creds = state.credentials;
    const terminals = list.filter((s) => PROTOCOLS[s.protocol].view === "terminal").length;
    const sshCount = list.filter((s) => s.protocol === "ssh").length;
    const gatewayCount = list.filter((s) => GATEWAY_PROTOCOLS.has(s.protocol)).length;
    const m = modal({
      title: `세션 ${list.length}개 한꺼번에 수정`,
      icon: "Pencil",
      width: 520,
      body: `<form class="form" data-form>
          <p class="modal-text">체크한 항목만 선택한 모든 세션에 적용합니다. 나머지 설정은 그대로 둡니다.</p>
          <button type="submit" hidden></button>
          ${row("username", "사용자 이름", `<input name="username" autocomplete="off" spellcheck="false" disabled/>`)}
          ${row("port", "포트", `<input name="port" type="number" min="1" max="65535" placeholder="비우면 프로토콜 기본값" disabled/>`)}
          ${row(
            "credentialId",
            "자격 증명",
            `<select name="credentialId" disabled><option value="">사용 안 함 (접속할 때 입력)</option>${creds
              .map((c) => `<option value="${c.id}" data-i18n-skip title="${esc(tr(c.kind === "key" ? "키" : "비밀번호"))}${c.username ? ` · ${esc(c.username)}` : ""}">${esc(c.name)}</option>`)
              .join("")}</select>`,
          )}
          ${row("folder", "폴더", `<input name="folder" list="bx-folders-edit" autocomplete="off" spellcheck="false" placeholder="비우면 최상위" disabled/>`)}
          <datalist id="bx-folders-edit">${allFolders().map((f) => `<option value="${esc(f)}"></option>`).join("")}</datalist>
          ${
            terminals
              ? row(
                  "keyMode",
                  "키 입력 방식",
                  `<select name="keyMode" disabled><option value="standard">표준 (리눅스·유닉스 서버)</option><option value="network">네트워크 장비 (Cisco IOS 등)</option></select>`,
                )
              : ""
          }
          ${
            sshCount
              ? row(
                  "jumpHost",
                  "점프 호스트",
                  `<input name="jumpHost" autocomplete="off" spellcheck="false" placeholder="비우면 직접 연결 (예: user@bastion:22)" disabled/>`,
                )
              : ""
          }
          ${
            gatewayCount
              ? row(
                  "gateway",
                  "SSH 게이트웨이",
                  `<select name="gateway" disabled><option value="">사용 안 함 (직접 연결)</option>${gatewayChoices()
                    .map((g) => `<option value="${esc(g.id)}" data-i18n-skip>${esc(g.name)} · ${esc(endpoint(g))}</option>`)
                    .join("")}</select>`,
                )
              : ""
          }
        </form>`,
      footer: `<button class="btn" data-close>취소</button><button class="btn btn-primary" data-ok>적용</button>`,
      // Only checked rows apply: with none checked there is nothing to lose.
      beforeDismiss: () => !form.querySelector("[data-on]:checked") || confirmDiscard(),
    });
    const form = m.root.querySelector<HTMLFormElement>("[data-form]")!;
    form.querySelectorAll<HTMLInputElement>("[data-on]").forEach((box) =>
      box.addEventListener("change", () => {
        const input = form.querySelector<HTMLInputElement>(`[name=${box.dataset.on}]`)!;
        input.disabled = !box.checked;
        if (box.checked) input.focus();
      }),
    );
    const on = (key: string) => !!form.querySelector<HTMLInputElement>(`[data-on=${key}]`)?.checked;
    const val = (key: string) => form.querySelector<HTMLInputElement>(`[name=${key}]`)!.value.trim();
    const submit = async () => {
      if (on("port") && val("port") && !/^\d+$/.test(val("port"))) return toast("포트는 1~65535 사이 숫자로 입력하세요", "error");
      const port = on("port") && val("port") ? Number(val("port")) : null;
      if (port !== null && (port < 1 || port > 65535)) return toast("포트는 1~65535 사이 숫자로 입력하세요", "error");
      if (!["username", "port", "credentialId", "folder", "keyMode", "jumpHost", "gateway"].some(on)) return toast("바꿀 항목을 하나 이상 체크하세요", "error");
      // Kept as the session editor keeps it, and checked as connecting checks it.
      const jump = normalizeJumpHost(val("jumpHost"));
      if (on("jumpHost") && jump && !jumpHostOk(jump)) {
        form.querySelector<HTMLInputElement>("[name=jumpHost]")?.focus();
        return toast("점프 호스트 값이 올바르지 않습니다 (예: user@bastion:22, 여러 개는 쉼표로 구분)", "warn", 6000);
      }
      // The gateway as chosen: still saved, and not one this edit gives a jump
      // host (a gateway connects to its server directly).
      const gateway = on("gateway") ? val("gateway") : "";
      if (gateway && !state.sessions.some((x) => x.id === gateway)) return toast("고른 SSH 게이트웨이 세션이 삭제되었습니다. 다시 고르세요", "warn");
      if (gateway && on("jumpHost") && jump && list.some((x) => x.id === gateway))
        return toast("점프 호스트를 지정하는 SSH 세션은 게이트웨이로 쓸 수 없습니다", "warn", 6000);
      const folder = val("folder").split("/").map((p) => p.trim()).filter(Boolean).join("/");
      // `list` was taken when the dialog opened: start from each stored record
      // as it is now (a tab may have linked a credential or touched lastUsed),
      // and leave out sessions deleted meanwhile rather than bring them back.
      const current = list.flatMap((orig) => state.sessions.find((x) => x.id === orig.id) ?? []);
      const gone = list.length - current.length;
      const updated = current.map((orig) => {
        const s = structuredClone(orig);
        if (on("username")) s.username = val("username");
        // A serial session's "port" is its COM port name, not a TCP port.
        if (on("port") && s.protocol !== "serial") s.port = port;
        if (on("credentialId")) s.credentialId = val("credentialId") || null;
        if (on("folder")) s.folder = folder;
        if (on("keyMode") && PROTOCOLS[s.protocol].view === "terminal") s.options = { ...s.options, keyMode: val("keyMode") };
        // Only SSH connects through a jump host (the others use a gateway session).
        if (on("jumpHost") && s.protocol === "ssh") s.options = { ...s.options, jumpHost: jump };
        if (on("gateway") && GATEWAY_PROTOCOLS.has(s.protocol)) s.options = { ...s.options, gateway };
        return s;
      });
      // Gateways of other sessions this edit leaves unusable as one (a jump
      // host given to them): those sessions could no longer connect.
      const after = new Map(updated.map((u) => [u.id, u]));
      const final = state.sessions.map((x) => after.get(x.id) ?? x);
      const users = [...new Set(current.filter((c) => canBeGateway(c) && !canBeGateway(after.get(c.id)!)).flatMap((c) => gatewayUsers(c.id, final)))];
      if (users.length && !(await confirmGatewayBreak(users))) return;
      m.close();
      if (updated.length) await upsertSessions(updated);
      this.refocus();
      if (gone) toast(`편집하는 동안 삭제된 세션 ${gone}개는 건너뛰었습니다`, "warn");
      if (updated.length) toast(`세션 ${updated.length}개를 수정했습니다`, "success");
    };
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    m.root.querySelector("[data-ok]")!.addEventListener("click", submit);
  }

  private async bulkDelete(list: Session[]) {
    const names = list.slice(0, 6).map((s) => `<b data-i18n-skip>${esc(s.name)}</b>`).join(", ") + (list.length > 6 ? ` 외 ${list.length - 6}개` : "");
    const ok = await confirmDialog({
      title: `세션 ${list.length}개 삭제`,
      message: `${names} 세션을 목록에서 삭제합니다. 열려 있는 탭은 그대로 유지됩니다.${gatewayDeleteNote(list)}`,
      confirm: `${list.length}개 삭제`,
      danger: true,
    });
    if (ok) await removeSessions(list.map((s) => s.id));
    this.refocus();
  }

  /** Snapshot of the copied session, so later edits to the original don't change what gets pasted. */
  private clip: Session | null = null;

  private copySession(s: Session) {
    this.clip = structuredClone(s);
    toast(`${userText(`"${s.name}"`)} 세션을 복사했습니다. Ctrl+V로 붙여넣을 때마다 새 세션이 만들어집니다`, "info");
  }

  /** Paste `from` (default: the copied session) into `folder` as a new session with a free name. */
  private async pasteSession(folder: string, from: Session | null = this.clip) {
    if (!from) return;
    const base = from.name.replace(/ \(\d+\)$/, "");
    const taken = new Set(state.sessions.map((x) => x.name));
    let n = 2;
    while (taken.has(`${base} (${n})`)) n++;
    const copy: Session = { ...structuredClone(from), id: crypto.randomUUID(), name: `${base} (${n})`, folder, lastUsed: null, createdAt: Date.now(), pinned: undefined };
    collapsed.delete(folder);
    saveCollapsed();
    await upsertSession(copy);
    this.select([copy.id], copy.id);
    this.render();
    this.reveal(copy.id);
  }

  /** Start an empty session list in place of the unreadable file, which the
   * backend keeps aside first. */
  private async resetSessionList() {
    const ok = await confirmDialog({
      title: "빈 목록으로 새로 시작",
      message: "읽지 못한 세션 목록 파일은 지우지 않고 같은 폴더에 사본(sessions.json.bad-…)으로 보관한 다음, 빈 목록으로 다시 시작합니다. 사본은 나중에 직접 고쳐서 되살릴 수 있습니다.",
      confirm: "새로 시작",
      focusCancel: true,
    });
    if (!ok) return;
    try {
      const kept = await startEmptySessionList();
      toast(`빈 목록으로 새로 시작했습니다. 원본 사본: ${userText(kept)}`, "success", 8000);
    } catch (err) {
      toast(errorText(err), "error", 8000);
    }
  }

  private async deleteSession(s: Session) {
    const ok = await confirmDialog({
      title: "세션 삭제",
      message: `<b data-i18n-skip>${esc(s.name)}</b> 세션을 목록에서 삭제합니다. 열려 있는 탭은 그대로 유지됩니다.${gatewayDeleteNote([s])}`,
      confirm: "삭제",
      danger: true,
    });
    if (ok) await removeSession(s.id);
  }

  /** The import/export menu, under its button (or, with the sidebar folded
   * away, at the top left of the window: opened from the command palette). */
  async importExportMenu() {
    const btn = this.root.querySelector<HTMLElement>('[data-a="more"]');
    const r = btn?.getBoundingClientRect();
    const [x, y] = r && r.width ? [r.left, r.bottom + 4] : [16, 56];
    const mod = await import("./importExport").catch((err) => void toast(errorText(err), "error"));
    if (!mod) return;
    const { exportBackup, exportCsv, exportSshConfig, importFromBackup, importMenuItems } = mod;
    // Grouped under headings: where sessions come from, this app's own
    // backup (both ways), and files for other programs.
    contextMenu(x, y, [
      { label: "다른 프로그램에서 가져오기", heading: true },
      ...importMenuItems(),
      "-",
      { label: "백업", heading: true },
      { label: "세션 백업 가져오기(JSON)…", icon: "Download", action: () => importFromBackup() },
      { label: "세션 백업 내보내기(JSON)…", icon: "Save", action: () => exportBackup() },
      "-",
      { label: "내보내기", heading: true },
      { label: "세션 목록 내보내기(CSV)…", icon: "Save", action: () => exportCsv() },
      { label: "SSH 세션을 OpenSSH 설정으로 내보내기…", icon: "Save", hint: "~/.ssh/config", userHint: true, action: () => exportSshConfig() },
    ]);
  }

  async newFolder(parent: string) {
    const res = await promptDialog({
      title: parent ? `"${parent}" 안에 폴더 만들기` : "새 폴더",
      label: "폴더 이름",
      icon: "FolderPlus",
      confirm: "만들기",
      validate: (v) => (v.trim() ? null : "이름을 입력하세요"),
    });
    const name = res?.value.trim().replace(/\//g, "-");
    if (!name) return;
    addFolder(parent ? `${parent}/${name}` : name);
  }

  /** A session connected from a result listed a while ago (the reachability
   * check takes seconds): as it is saved now, not as it was when the list was
   * made, so an edit meanwhile (another host, port or account) is the one
   * used; gone since, it is not connected. */
  private connectCurrent(s: Session) {
    const now = this.session(s.id);
    if (!now) return void toast("세션을 찾을 수 없습니다", "warn");
    this.actions.connect(now);
  }

  private async renameFolder(path: string) {
    const res = await promptDialog({ title: "폴더 이름 바꾸기", label: "새 이름", value: path.split("/").pop(), confirm: "바꾸기", validate: (v) => (v.trim() ? null : "이름을 입력하세요") });
    const name = res?.value.trim().replace(/\//g, "-");
    if (!name) return;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    const refused = await renameFolder(path, parent + name);
    if (refused) toast(refused, "warn", 5000);
  }

  private async deleteFolder(path: string) {
    const inside = state.sessions.filter((s) => s.folder === path || s.folder.startsWith(path + "/")).length;
    // Subfolders whose name is taken where they move: said, as they merge.
    const merged = foldersMergedByDelete(path);
    const ok = await confirmDialog({
      title: "폴더 삭제",
      message:
        `<b data-i18n-skip>${esc(path)}</b> 폴더를 삭제합니다.${inside ? `<br>안에 있는 세션 ${inside}개는 상위 폴더로 옮겨지며 삭제되지 않습니다.` : ""}` +
        (merged.length ? `<br>같은 이름의 폴더와 합쳐지는 하위 폴더: <b data-i18n-skip>${esc(merged.join(", "))}</b>` : ""),
      confirm: "삭제",
      danger: true,
    });
    if (ok) await deleteFolder(path);
  }

  private onKey(e: KeyboardEvent) {
    // A row's own button (connect) handles its keys; the tree must not act
    // on the selected session as well.
    if (e.target !== this.tree) return;
    const s = this.selected ? this.session(this.selected) : undefined;
    const ids = this.visibleIds();
    // The Menu key (or Shift+F10) opens the same context menu a right-click does,
    // at the selected row, so the keyboard reaches every row action. The menu
    // itself is arrow-navigable (ui.ts contextMenu).
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      if (this.picked.size > 1) {
        const r = this.tree.getBoundingClientRect();
        return this.bulkMenu(r.left + 24, r.top + 24);
      }
      if (!s) return;
      const row = this.tree.querySelector<HTMLElement>(`.session-row[data-session="${CSS.escape(s.id)}"]`);
      const r = (row ?? this.tree).getBoundingClientRect();
      return this.sessionMenu(s, r.left + 24, row ? r.bottom : r.top + 24);
    }
    // Shortcuts of the tree (keymap.ts; the user can change them). Arrows and Esc are fixed.
    const act = actionFor(e, "tree");
    if (act === "tree.moveUp" || act === "tree.moveDown") {
      e.preventDefault();
      return void this.nudge(act === "tree.moveUp" ? -1 : 1);
    }
    // Arrows move one row, Page Up/Down a screenful, Home/End to the first or
    // last session (Shift extends the selection with each).
    const step: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: 1, PageUp: -1, End: Infinity, Home: -Infinity };
    if (e.key in step && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      const i = this.selected ? ids.indexOf(this.selected) : -1;
      // Up from the first row goes back to the search box (Down there comes here).
      if (e.key === "ArrowUp" && !e.shiftKey && i === 0) return this.focusSearch();
      const page = e.key.startsWith("Page") ? Math.max(1, Math.floor(this.tree.clientHeight / SESSION_H) - 1) : 1;
      const to = i + step[e.key] * page;
      const next = ids[Math.max(0, Math.min(ids.length - 1, Number.isFinite(to) ? to : to > 0 ? ids.length - 1 : 0))];
      if (!next) return;
      // Shift+arrow extends the selection from the anchor.
      if (e.shiftKey && this.anchor && ids.includes(this.anchor)) {
        const [a, b] = [ids.indexOf(this.anchor), ids.indexOf(next)];
        this.select(ids.slice(Math.min(a, b), Math.max(a, b) + 1), next, this.anchor);
      } else {
        this.select([next], next);
      }
      this.reveal(next);
      return;
    }
    if (act === "tree.selectAll") {
      e.preventDefault();
      return this.select(ids, this.selected ?? ids[0] ?? null);
    }
    if (act === "tree.copyAddress") {
      e.preventDefault();
      // The selected sessions, one address per line, as the menu copies them.
      return void copyAddresses(this.picked.size > 1 ? this.pickedSessions() : s ? [s] : []);
    }
    if (e.key === "Escape" && this.picked.size > 1) return this.select(this.selected ? [this.selected] : [], this.selected);
    if (this.picked.size > 1) {
      const list = this.pickedSessions();
      if (act === "tree.delete") return void this.bulkDelete(list);
      if (act === "tree.edit") return this.bulkEdit(list);
      if (act === "tree.connect") {
        // Default prevented: the same Enter must not go on to press the
        // confirmation's button that connectAll() opens.
        e.preventDefault();
        return e.repeat ? undefined : void this.connectAll(list);
      }
    }
    if (act === "tree.paste" && this.clip) {
      e.preventDefault();
      return void this.pasteSession(s ? s.folder : this.clip.folder);
    }
    if (!s) return;
    if (act === "tree.copy") {
      e.preventDefault();
      return this.copySession(s);
    }
    if (act === "tree.connect" && !e.repeat) this.actions.connect(s);
    if (act === "tree.edit") this.actions.edit(s);
    if (act === "tree.delete") this.deleteSession(s);
  }
}

/** For a delete confirmation: the other sessions that use one of `gone` as
 * their SSH gateway and cannot connect until another is chosen. */
function gatewayDeleteNote(gone: Session[]): string {
  const ids = new Set(gone.map((g) => g.id));
  const left = state.sessions.filter((x) => !ids.has(x.id));
  const users = [...new Set(gone.flatMap((g) => gatewayUsers(g.id, left)))];
  if (!users.length) return "";
  return `<p class="warn-text">삭제하는 세션을 SSH 게이트웨이로 쓰는 다른 세션 ${users.length}개는 게이트웨이를 다시 고를 때까지 연결할 수 없습니다.</p>${gatewayUserList(users)}`;
}
