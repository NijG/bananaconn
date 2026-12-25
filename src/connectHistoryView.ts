// The connection history dialogs (connectLog.ts): one saved session's, from
// its menu in the session tree, or every saved session's together, newest
// first (the command palette's "전체 연결 기록"), for a day's work log. Only
// reads the history; nothing connects.

import { copyAddresses, writeClipboard } from "./clipboard";
import { allConnectHistory, clearConnectHistory, connectHistory, restoreConnectHistory, type ConnectEnd, type ConnectRecord } from "./connectLog";
import { tr } from "./i18n";
import { icon } from "./icons";
import { endpoint, PROTOCOLS, type Session } from "./model";
import { state } from "./store";
import { contextMenu, elapsedText, esc, matchesTerms, modal, searchTerms, sheetCell, toast, type MenuItem } from "./ui";
import { clockAt, sheetTime } from "./workspace";

const ENDED: Record<ConnectEnd, string> = {
  closed: "끊김",
  error: "오류로 끊김",
  reconnect: "다시 연결함",
  tab: "탭을 닫음",
  app: "앱을 닫음",
  failed: "연결하지 못함",
  unknown: "끝난 시각 모름",
};

/** How a record's connection ended, in the words this dialog uses; none while it is open. */
export function endedWord(r: ConnectRecord): string | null {
  return r.how ? ENDED[r.how] : null;
}

/** When records of a period start, and when the next period does (local
 * days, by the connection's start): "최근 7일" is today and the 6 before it. */
function periodRange(period: string): [number, number] {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const today = day.getTime();
  const back = (days: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() - days).getTime();
  if (period === "today") return [today, Infinity];
  if (period === "yesterday") return [back(1), today];
  if (period === "week") return [back(6), Infinity];
  return [-Infinity, Infinity];
}

/** The most records the dialog of every session lists. */
const ALL_LIMIT = 300;

/** One record's words, once, for the table and its copy. */
function facts(s: Session, r: ConnectRecord) {
  return {
    s,
    r,
    how: r.how ? ENDED[r.how] : "연결되어 있음",
    long: r.how === "failed" || r.how === "unknown" ? "" : elapsedText((r.end ?? Date.now()) - r.at),
    proto: PROTOCOLS[r.protocol as Session["protocol"]]?.label ?? r.protocol,
  };
}

/** `one`: that session's history (with its "기록 지우기"); none: every saved
 * session's, newest first, the session named on each row. `tabOf`: a way to
 * the front for a session with an open tab (null: none), so a connection
 * still open is gone to, not opened a second time. */
export function openConnectHistory(one?: Session, connect?: (s: Session) => void, tabOf?: (sessionId: string) => (() => void) | null) {
  const byId = new Map(state.sessions.map((s) => [s.id, s]));
  const rows = one
    ? connectHistory(one.id).map((r) => facts(one, r))
    : allConnectHistory()
        .flatMap(({ sessionId, record }) => {
          // A session deleted since has no name to show.
          const s = byId.get(sessionId);
          return s ? [facts(s, record)] : [];
        })
        .slice(0, ALL_LIMIT);
  // Nothing yet (a first run, or every record cleared): what would be here.
  if (!rows.length) return void toast("연결 기록이 아직 없습니다. 저장한 세션에 연결하면 연결·끊김·실패가 여기에 남습니다.", "info", 6000);
  const failed = rows.filter((x) => x.r.how === "failed").length;
  const sessions = new Set(rows.map((x) => x.s.id)).size;
  const named = !one;
  const rowHtml = ({ s, r, how, long, proto }: (typeof rows)[number]) => {
    const cls = r.how === "failed" || r.how === "error" ? "danger-text" : r.how ? "" : "ok-text";
    // The address under the name, on hover: two sessions of one name told apart.
    const name = named ? `<td class="history-name" data-i18n-skip title="${esc(endpoint(s))}">${esc(s.name || s.host)}</td>` : "";
    // Rows that connect: one tab stop for the table (the first row), the
    // arrows move between them and Enter connects, as a double-click does.
    // A connection still open, its tab there: that tab, a click away.
    const go = !r.how && tabOf?.(s.id) ? ` <button type="button" class="sweep-link" data-go-tab>${icon("SquareTerminal", 12)}탭으로 이동</button>` : "";
    return `<tr data-sid="${esc(s.id)}"${connect ? ' tabindex="-1"' : ""}><td>${esc(clockAt(r.at))}</td>${name}<td>${esc(long)}</td><td class="${cls}">${esc(how)}${go}</td><td data-i18n-skip>${esc(proto)}</td></tr>`;
  };
  const body = rows.map(rowHtml).join("");
  // Every session's: narrowed to today or to words (a name, an address, a
  // result in Korean or the screen language); the copy takes what is shown.
  const hay = rows.map(({ s, how, proto }) => `${s.name} ${s.host} ${endpoint(s)} ${how} ${tr(how)} ${proto}`.toLowerCase());
  let shown = rows;
  const tools = named
    ? `<div class="history-tools"><input type="search" class="list-search" data-find placeholder="이름·주소·결과 검색" spellcheck="false" autocomplete="off" />
        <select data-period title="기간"><option value="all">전체 기간</option><option value="today">오늘</option><option value="yesterday">어제</option><option value="week">최근 7일</option></select>
        <label class="check" title="연결하지 못했거나 오류로 끊긴 기록만"><input type="checkbox" data-trouble />문제만</label><span class="muted small" data-count></span></div>`
    : "";
  // Each phrase its own element: a text node holding the " · " on both sides
  // ("· 최근 4번 ·") matched no phrase, and stayed Korean in other languages.
  const head = one
    ? `<b data-i18n-skip>${esc(one.name || one.host)}</b> · <span>최근 ${rows.length}번</span>`
    : `<span>세션 ${sessions}개</span> · <span>기록 ${rows.length}개</span>`;
  /** The rows' connected time added up (one still open: until now; never
   * connected, or of an end not known: none), for a day's work log. Its
   * own element, so the screen's translation reads it as the table's
   * durations ("3시간 5분"). Connections at the same time count each. */
  const totalOf = (list: typeof rows) => {
    const ms = list.reduce((sum, { r }) => (r.how === "failed" || r.how === "unknown" ? sum : sum + Math.max(0, (r.end ?? Date.now()) - r.at)), 0);
    // None at all ("문제만": never connected) is "0분", not "under a minute" (elapsedText).
    return elapsedText(ms);
  };
  const totalHtml = (list: typeof rows) => `<span>연결 시간 합계</span> <b data-total>${esc(totalOf(list))}</b>`;
  const m = modal({
    title: one ? "연결 기록" : "전체 연결 기록",
    icon: "History",
    width: one ? 520 : 640,
    body: `<p class="muted small">${head}${failed ? ` · <span>연결하지 못함 ${failed}번</span>` : ""} · <span data-total-box>${totalHtml(rows)}</span></p>${tools}
      <div class="history-wrap"><table class="reach-table history-table sortable"><thead><tr><th data-sort="at" aria-sort="descending">연결 시각</th>${named ? '<th data-sort="name">이름</th>' : ""}<th data-sort="long">연결 시간</th><th data-sort="how">결과</th><th data-sort="proto">방식</th></tr></thead><tbody>${body}</tbody></table></div>
      <p class="muted small">${
        // Said where it is read, not only in a tooltip over the whole table.
        connect ? "<span>행을 더블클릭하거나 행을 골라 Enter를 누르면 그 세션에 다시 연결합니다. 오른쪽 클릭하면 주소 복사·네트워크 도구도 있습니다.</span> " : ""
      }<span>이 PC에만 세션마다 최근 20번까지 남습니다. 로그인 정보는 남기지 않습니다.</span></p>`,
    footer: `${one ? `<button class="btn" data-clear>기록 지우기</button>` : ""}<button class="btn" data-copy>${icon("Table", 14)}표로 복사</button><button class="btn btn-primary" data-close>닫기</button>`,
  });
  // For a work log or a fault report: tab-separated with a header row in the
  // screen language, full dates (the table's short times need today), the
  // session's name on each row; cells guarded against spreadsheet formulas.
  // A row double-clicked connects to its session again, as the session list's does
  // (a session deleted since is gone: nothing to connect to).
  const tbody = m.root.querySelector<HTMLElement>("tbody")!;
  /** The table's tab stop: its first row (none in a table that does not connect). */
  const firstRow = () => {
    const tr = tbody.querySelector<HTMLElement>("tr[tabindex]");
    tr?.setAttribute("tabindex", "0");
    return tr;
  };
  firstRow();
  /** The column the rows are in order of (newest first, as recorded, until
   * a heading is clicked; again: the other way), by the records' own values
   * (times, lengths), not the words shown in the screen's language. A
   * connection of no length (never connected, end not known) stays last. */
  let order = { col: "at", up: false };
  const sortValue = (x: (typeof rows)[number]): number | string | null => {
    const { col } = order;
    if (col === "at") return x.r.at;
    if (col === "long") return x.long ? (x.r.end ?? Date.now()) - x.r.at : null;
    return (col === "name" ? x.s.name || x.s.host : col === "how" ? tr(x.how) : x.proto).toLowerCase();
  };
  const sorted = (list: typeof rows) => {
    const keyed = list.map((x) => ({ x, k: sortValue(x) }));
    keyed.sort((a, b) => {
      if ((a.k === null) !== (b.k === null)) return a.k === null ? 1 : -1;
      const c = typeof a.k === "number" && typeof b.k === "number" ? a.k - b.k : String(a.k).localeCompare(String(b.k), undefined, { numeric: true });
      return order.up ? c : -c;
    });
    return keyed.map(({ x }) => x);
  };
  const paint = () => {
    tbody.innerHTML = shown.length ? shown.map(rowHtml).join("") : `<tr><td colspan="${named ? 5 : 4}" class="muted">결과 없음</td></tr>`;
    firstRow();
  };
  const heads = [...m.root.querySelectorAll<HTMLElement>("th[data-sort]")];
  for (const th of heads) {
    // By keyboard too: Tab to a heading, Enter or Space sorts.
    th.tabIndex = 0;
    th.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      th.click();
    });
    th.addEventListener("click", () => {
      const col = th.dataset.sort!;
      // A first click: names and words A to Z, times and lengths the latest
      // and longest first (what a work log is read for).
      order = { col, up: order.col === col ? !order.up : col === "name" || col === "how" || col === "proto" };
      heads.forEach((h) => h.removeAttribute("aria-sort"));
      th.setAttribute("aria-sort", order.up ? "ascending" : "descending");
      shown = sorted(shown);
      paint();
    });
  }
  if (connect) {
    const again = (tr: HTMLElement | null) => {
      const id = tr?.dataset.sid;
      const s = id ? state.sessions.find((x) => x.id === id) : undefined;
      if (!s) return;
      m.close();
      connect(s);
    };
    tbody.addEventListener("dblclick", (e) => {
      if (!(e.target as HTMLElement).closest("[data-go-tab]")) again((e.target as HTMLElement).closest<HTMLElement>("[data-sid]"));
    });
    tbody.addEventListener("keydown", (e) => {
      const tr = (e.target as HTMLElement).closest<HTMLElement>("tr[data-sid]");
      if (!tr) return;
      if (e.key === "Enter") {
        e.preventDefault();
        again(tr);
        return;
      }
      const next = e.key === "ArrowDown" ? tr.nextElementSibling : e.key === "ArrowUp" ? tr.previousElementSibling : e.key === "Home" ? tbody.firstElementChild : e.key === "End" ? tbody.lastElementChild : null;
      if (!(next instanceof HTMLElement) || !next.dataset.sid) return;
      e.preventDefault();
      tr.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    });
  }
  tbody.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-go-tab]");
    const go = b && tabOf?.(b.closest<HTMLElement>("[data-sid]")?.dataset.sid ?? "");
    if (!b) return;
    if (!go) return void toast("이 세션의 탭이 이제 열려 있지 않습니다", "info", 2500);
    m.close();
    go();
  });
  // A row's menu: what to do about that session from its history (a row
  // that never connected: is the device answering at all?).
  tbody.addEventListener("contextmenu", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("tr[data-sid]");
    const s = row ? state.sessions.find((x) => x.id === row.dataset.sid) : undefined;
    if (!row || !s) return;
    e.preventDefault();
    if (row.hasAttribute("tabindex")) {
      tbody.querySelectorAll<HTMLElement>("tr[tabindex]").forEach((t) => (t.tabIndex = -1));
      row.tabIndex = 0;
      row.focus();
    }
    // The Menu key and Shift+F10 report no pointer position: open at the row.
    const r = row.getBoundingClientRect();
    const [x, y] = e.clientX || e.clientY ? [e.clientX, e.clientY] : [r.left + 24, r.bottom];
    // Already open: its tab, before another connection to it (as in the session list).
    const go = tabOf?.(s.id);
    const items: (MenuItem | "-")[] = [
      ...(go ? [{ label: "이 장비의 탭으로 이동", icon: "SquareTerminal", action: () => (m.close(), go()) }] : []),
      ...(connect ? [{ label: "연결", icon: "Play", hint: "Enter", action: () => (m.close(), connect(s)) }] : []),
      ...(one ? [] : [{ label: "이 세션의 기록만 보기", icon: "History", action: () => (m.close(), openConnectHistory(s, connect)) }]),
      { label: "주소 복사", icon: "ClipboardList", action: () => void copyAddresses([s]) },
      ...(s.protocol === "serial"
        ? []
        : [{ label: "네트워크 도구로 확인", icon: "Activity", hint: "ping · 포트", action: () => void import("./nettools").then((n) => n.openNetworkTools(s.host)) }]),
    ];
    contextMenu(x, y, items);
  });
  m.root.querySelector("[data-copy]")!.addEventListener("click", async () => {
    const cell = (v: string) => sheetCell(v.replace(/[\t\r\n]+/g, " ").trim());
    const lines = [
      ["이름", "주소", "연결 시각", "끝난 시각", "연결 시간", "결과", "방식"].map(tr),
      ...shown.map(({ s, r, how, long, proto }) => [s.name || s.host, endpoint(s), sheetTime(r.at), r.end && r.how !== "unknown" ? sheetTime(r.end) : "", tr(long), tr(how), proto]),
    ];
    await writeClipboard(lines.map((l) => l.map(cell).join("\t")).join("\n"));
    toast(`연결 기록 ${shown.length}개를 표로 복사했습니다`, "success", 2000);
  });
  const find = m.root.querySelector<HTMLInputElement>("[data-find]");
  const period = m.root.querySelector<HTMLSelectElement>("[data-period]");
  const trouble = m.root.querySelector<HTMLInputElement>("[data-trouble]");
  if (find && period && trouble) {
    const count = m.root.querySelector<HTMLElement>("[data-count]")!;
    const copy = m.root.querySelector<HTMLButtonElement>("[data-copy]")!;
    const filter = () => {
      const terms = searchTerms(find.value);
      const [from, until] = periodRange(period.value);
      shown = sorted(
        rows.filter(
        (x, i) =>
          x.r.at >= from &&
          x.r.at < until &&
          // The rows the table paints red: never connected, or dropped by an error.
          (!trouble.checked || x.r.how === "failed" || x.r.how === "error") &&
          matchesTerms(hay[i], terms),
        ),
      );
      paint();
      count.textContent = shown.length === rows.length ? "" : `${shown.length}개 표시`;
      copy.disabled = !shown.length;
      // The total of what is shown ("오늘" or "어제": that day's connected time).
      m.root.querySelector<HTMLElement>("[data-total-box]")!.innerHTML = totalHtml(shown);
    };
    find.addEventListener("input", filter);
    // From the search down into what it found.
    find.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown") return;
      const tr = firstRow();
      if (!tr) return;
      e.preventDefault();
      tr.focus();
    });
    period.addEventListener("change", filter);
    trouble.addEventListener("change", filter);
  }
  m.root.querySelector("[data-clear]")?.addEventListener("click", () => {
    if (!one) return;
    // Gone at once, without asking first: the toast's "되돌리기" brings it back.
    const gone = clearConnectHistory(one.id);
    m.close();
    toast("연결 기록을 지웠습니다", "info", 8000, { label: "되돌리기", run: () => restoreConnectHistory(one.id, gone) });
  });
}
