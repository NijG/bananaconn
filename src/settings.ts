// Settings dialog.

import { api, revealInExplorer } from "./api";
import { icon } from "./icons";
import { state, updateSettings, type Settings, type TriggerRule } from "./store";
import { appLock, openMasterPassword } from "./lock";
import { LIGHT_THEMES, TERM_THEMES } from "./themes";
import { openKnownHosts } from "./hostKeys";
import { confirmDialog, confirmDiscard, esc, formValues, h, pathHtml, listKeys, markTerms, modal, searchTerms, toast } from "./ui";
import { clearCommandHistory, commandHistoryCount } from "./cmdLine";
import { aiSettingsSection, wireAiSettings } from "./ai/settings";
import { checkForUpdate, refusedNasAccount } from "./updates";
import { compile, DEFAULT_RISK_RULES, riskRules, testRiskRules, type RiskRule } from "./riskRules";
import { isLanguage, LANGUAGES, language as shownLanguage, tr, userText } from "./i18n";
import { onSwitchedSearch, switchedSearchButton } from "./switchedSearch";
import { SETTINGS_PAGES as PAGES, type SettingsPage } from "./settingsPages";
import { logFields, previewDefaultPath, runnableLogName, wireLogFields } from "./logOptions";

const FONTS = [
  ["'Cascadia Mono', Consolas, 'D2Coding', monospace", "Cascadia Mono"],
  ["Consolas, 'D2Coding', monospace", "Consolas"],
  ["'D2Coding', Consolas, monospace", "D2Coding"],
  ["'Courier New', monospace", "Courier New"],
];

/** Theme cards: a prompt preview plus the theme's eight main colors. */
function themeOptions(light: boolean, current: string): string {
  return Object.entries(TERM_THEMES)
    .filter(([key]) => LIGHT_THEMES.has(key) === light)
    .map(([key, t]) => {
      const c = t.theme;
      const dots = [c.red, c.green, c.yellow, c.blue, c.magenta, c.cyan, c.white, c.brightBlack]
        .map((color) => `<i class="dot" style="background:${color}"></i>`)
        .join("");
      return `<label class="theme-opt"><input type="radio" name="terminalTheme" value="${key}" ${key === current ? "checked" : ""}/>
        <span class="swatch" style="background:${c.background};color:${c.foreground}">
          <span class="swatch-line"><b style="color:${c.green}">$</b> ls <em style="color:${c.blue}">src</em></span>
          <span class="dots">${dots}</span></span><small>${esc(t.label)}</small></label>`;
    })
    .join("");
}

/** Settings pages, in menu order: the section id, its menu label and icon. */

/** Words people type for what the settings call otherwise ("폰트" for 글꼴,
 * "다크" for the dark-background theme): a search word of a group finds a
 * setting by any word of it. Lower-case; whole search words only. */
const SETTING_WORDS: string[][] = [
  ["폰트", "글꼴", "font"],
  ["컬러", "테마", "color", "colour", "theme"],
  ["다크", "다크모드", "어두운", "dark"],
  ["라이트", "라이트모드", "밝은", "light"],
  ["버퍼", "스크롤백", "scrollback"],
  ["비번", "암호", "비밀번호", "password"],
  ["재접속", "재연결", "다시 연결", "reconnect"],
  ["모니터링", "모니터", "cpu", "메모리"],
  ["핫키", "단축키", "hotkey", "shortcut"],
  ["지문", "핑거프린트", "fingerprint", "known_hosts", "known hosts", "호스트 키", "host key"],
];
/** Settings each session has (its editor, F2), not the app: a search that
 * finds none of the app's says where one of these is instead of nothing.
 * Its name as the editor shows it (translated there too), and words people
 * type for it (lower-case, any part of one matches). */
const SESSION_SETTINGS: [string, string[]][] = [
  ["연결 유지 간격 (초)", ["keepalive", "keep alive", "킵얼라이브", "연결 유지", "타임아웃", "timeout", "시간 초과", "유휴"]],
  ["점프 호스트 (선택)", ["점프", "jump", "bastion", "배스천", "경유", "게이트웨이", "gateway"]],
  ["프록시 종류", ["프록시", "proxy", "socks"]],
  ["포트 포워딩 (한 줄에 하나)", ["포워딩", "포트포워딩", "forward", "터널", "tunnel"]],
  ["터미널 종류 (TERM)", ["터미널 종류", "xterm", "vt100", "vt220", "ansi"]],
  ["문자 인코딩", ["인코딩", "encoding", "euc-kr", "euckr", "cp949", "깨짐", "깨져", "문자셋", "캐릭터셋", "charset", "shift_jis", "sjis", "gbk", "big5", "utf-8", "utf8"]],
  ["Backspace 키", ["backspace", "백스페이스", "^h"]],
  ["키 입력 방식", ["home", "end", "delete", "키 입력", "키 매핑", "keymap"]],
  ["압축 사용 (느린 회선)", ["압축", "compression", "compress"]],
  ["SSH 에이전트 전달", ["에이전트", "agent", "pageant"]],
  ["접속 후 자동 실행 명령 (한 줄에 하나)", ["자동 실행", "로그인 스크립트", "login script", "startup", "접속 후", "자동 명령"]],
  ["속도 (baud)", ["baud", "보드", "보드레이트", "baudrate", "패리티", "parity", "흐름 제어", "flow control", "정지 비트", "데이터 비트", "com 포트"]],
  ["해상도", ["해상도", "resolution", "원격 데스크톱", "rdp", "다중 모니터", "드라이브 공유"]],
  ["화질", ["화질", "quality", "vnc"]],
  ["시작 폴더 (비우면 홈 폴더)", ["시작 폴더", "start folder", "홈 폴더", "초기 폴더"]],
  ["액티브 모드 사용 (기본은 패시브)", ["액티브", "패시브", "active mode", "passive", "pasv"]],
  ["운영 서버로 표시", ["운영", "production", "prod", "실서버"]],
  ["Wake-on-LAN MAC 주소 (선택) — 꺼진 PC를 켠 뒤 접속", ["wol", "wake", "매직 패킷", "magic packet"]],
];
/** The session settings every search word finds (by its words or its name,
 * in Korean or as shown). */
const sessionSettingsFor = (terms: string[]) =>
  SESSION_SETTINGS.filter(([name, words]) => {
    const hay = `${words.join(" ")} ${name} ${tr(name)}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  }).map(([name]) => name);

/** A search word with the words of its group (itself alone when it has none). */
const widen = (term: string) => SETTING_WORDS.find((g) => g.includes(term)) ?? [term];

/** Split the settings form into pages at its section headings, with a menu
 * on the left; the fields stay in the one form, so saving is unchanged. */
function paginate(form: HTMLFormElement, start: string | undefined, query?: string, field?: string) {
  const pages = new Map<string, HTMLElement>();
  let current = document.createElement("div");
  current.className = "settings-page";
  current.dataset.page = "general";
  pages.set("general", current);
  for (const node of [...form.childNodes]) {
    const id = node instanceof HTMLElement && node.tagName === "H4" ? node.dataset.section : undefined;
    if (id) {
      current = document.createElement("div");
      current.className = "settings-page";
      current.dataset.page = id;
      pages.set(id, current);
    }
    current.append(node);
  }
  const nav = document.createElement("nav");
  nav.className = "settings-nav";
  nav.setAttribute("aria-label", "설정 항목");
  nav.innerHTML = PAGES.filter((p) => pages.has(p.id))
    .map((p) => `<button type="button" data-page="${p.id}">${icon(p.icon, 15)}<span>${p.label}</span></button>`)
    .join("");
  const body = document.createElement("div");
  body.className = "settings-pages";
  body.append(...pages.values());
  // Search over every page: the settings as shown (in the language on
  // screen), each found one listed as "page / setting"; picking one opens
  // its page with the setting in view.
  const search = h("input", { type: "search", class: "list-search settings-search", placeholder: "설정 검색", spellcheck: "false", autocomplete: "off", "aria-label": "설정 검색" });
  nav.prepend(search);
  // data-clears-search: Esc on a hit clears the search (ui.ts modal), not the dialog.
  const results = h("div", { class: "settings-results", role: "list", "data-clears-search": "" });
  results.hidden = true;
  body.append(results);
  form.replaceChildren(nav, body);
  form.classList.add("paged");
  /** The page shown (again once the search is cleared). */
  let shown = "general";
  const show = (id: string) => {
    if (!pages.has(id)) id = "general";
    shown = id;
    results.hidden = true;
    pages.forEach((el, key) => (el.hidden = key !== id));
    nav.querySelectorAll<HTMLElement>("[data-page]").forEach((b) => b.classList.toggle("on", b.dataset.page === id));
    body.scrollTop = 0;
    try {
      localStorage.setItem("bx.settingsPage", id);
    } catch {
      /* storage blocked: the menu still works */
    }
  };
  nav.addEventListener("click", (e) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>("[data-page]")?.dataset.page;
    if (id) {
      search.value = "";
      show(id);
    }
  });
  /** One setting: a field, a check box or the language row (the outermost
   * one, not the parts of a group). */
  const settings = () =>
    [
      ...body.querySelectorAll<HTMLElement>(
        ".settings-page .field, .settings-page label.check, .settings-page .lang-row, .settings-page h4, .settings-page h5, .settings-page button.btn",
      ),
    ].filter(
      // Not a part of another setting, not one hidden on its page (another AI
      // provider's fields): it could not be shown; and not one with no name
      // to list it by (a provider's "default" radio).
      (el) => !el.parentElement?.closest(".field, label.check, .lang-row") && !el.closest("[hidden]:not(.settings-page)") && !!titleOf(el),
    );
  /** A button set in a row with its explanation beside it ("단축키 보기·바꾸기",
   * "신뢰한 SSH 서버 보기·지우기"): found by those words too, as a field is by
   * its small print. */
  const rowOf = (el: HTMLElement) =>
    el.matches("button.btn") && el.parentElement?.matches(".row") && el.parentElement.querySelectorAll(":scope > button").length === 1 ? el.parentElement : el;
  const explainOf = (el: HTMLElement) =>
    (rowOf(el) !== el ? rowOf(el).querySelector(":scope > .muted") : el.querySelector("small"))?.textContent ?? "";
  /** What a setting is called: a check box's bold title, a field's label. */
  const titleOf = (el: HTMLElement) =>
    (el.querySelector(":scope > span > b, :scope > span:first-child, :scope > b") ?? el).textContent?.trim().replace(/\s+/g, " ").slice(0, 80) ?? "";
  const go = (el: HTMLElement) => {
    search.value = "";
    show(el.closest<HTMLElement>(".settings-page")!.dataset.page!);
    el.scrollIntoView({ block: "center" });
    el.classList.add("settings-flash");
    window.setTimeout(() => el.classList.remove("settings-flash"), 1600);
    (el.matches("button") ? el : el.querySelector<HTMLElement>("input:not([type=hidden]), select, textarea"))?.focus({ preventScroll: true });
  };
  /** Why a setting was found when its name lacks a search word (by none of
   * its group's words): a short piece of its explanation around the first such
   * word ("" when the name has them all). */
  const whyOf = (el: HTMLElement, title: string, groups: string[][]) => {
    const lowTitle = title.toLowerCase();
    const missing = groups.filter((g) => !g.some((w) => lowTitle.includes(w))).flat();
    if (!missing.length) return "";
    const text = explainOf(el).replace(/\s+/g, " ").trim();
    const low = text.toLowerCase();
    const at = Math.min(...missing.map((t) => low.indexOf(t)).filter((i) => i >= 0));
    if (!Number.isFinite(at)) return "";
    const from = Math.max(0, at - 24);
    const to = Math.min(text.length, at + 56);
    return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
  };
  let found: HTMLElement[] = [];
  search.addEventListener("input", () => {
    const terms = searchTerms(search.value);
    if (!terms.length) return show(shown);
    pages.forEach((el) => (el.hidden = true));
    nav.querySelectorAll<HTMLElement>("[data-page]").forEach((b) => b.classList.remove("on"));
    // The words shown, and the fields' own names ("autoReconnect" → "auto
    // reconnect"): an English word finds a setting whatever the screen language.
    const hay = (el: HTMLElement) =>
      `${rowOf(el).textContent ?? ""} ${[...el.querySelectorAll("[name]")].map((x) => x.getAttribute("name")!.replace(/([a-z])([A-Z])/g, "$1 $2")).join(" ")}`.toLowerCase();
    const findFor = (words: string[]) =>
      settings().filter((el) => {
        const text = hay(el);
        return words.every((t) => widen(t).some((w) => text.includes(w)));
      });
    found = findFor(terms);
    // Nothing for "rmfRhf": "글꼴" typed with 한/영 the other way, offered
    // when that finds settings (worked out only when nothing was found).
    const switched = found.length ? "" : switchedSearchButton(search.value, (words) => findFor(words).length > 0);
    // Marked, and explained, by the words that found them too ("글꼴" for "폰트").
    const groups = terms.map(widen);
    const words = groups.flat();
    results.hidden = false;
    // Text taken from the page as shown (already in the screen's language).
    results.innerHTML = found.length
      ? found
          .map((el, i) => {
            const page = el.closest<HTMLElement>(".settings-page")!.dataset.page!;
            const where = nav.querySelector(`[data-page="${page}"] span`)?.textContent ?? "";
            const title = titleOf(el);
            const why = whyOf(el, title, groups);
            return `<button type="button" class="settings-hit" role="listitem" data-hit="${i}" data-i18n-skip><small>${esc(where)}</small><span>${markTerms(title, words)}</span>${
              why ? `<em class="settings-hit-why">${markTerms(why, words)}</em>` : ""
            }</button>`;
          })
          .join("")
      : `<p class="muted">일치하는 설정이 없습니다</p>${switched}${sessionHint(terms)}<button type="button" class="btn btn-sm" data-clear-search>${icon("X", 14)}검색 지우기</button>`;
  });
  onSwitchedSearch(results, search);
  results.addEventListener("click", (e) => {
    // Nothing found: back to the page that was open, the box still to type in.
    if ((e.target as HTMLElement).closest("[data-clear-search]")) {
      search.value = "";
      search.dispatchEvent(new Event("input"));
      return search.focus();
    }
    const i = (e.target as HTMLElement).closest<HTMLElement>("[data-hit]")?.dataset.hit;
    if (i !== undefined && found[Number(i)]) go(found[Number(i)]);
  });
  search.addEventListener("keydown", (e) => {
    // Enter opens the first one found (not the form's submit).
    if (e.key === "Enter") {
      e.preventDefault();
      if (found.length && search.value.trim()) go(found[0]);
    }
  });
  listKeys(search, results, ".settings-hit");
  let remembered: string | null = null;
  try {
    remembered = localStorage.getItem("bx.settingsPage");
  } catch {
    /* ignore */
  }
  show(start ?? remembered ?? "general");
  // Searched for from the command palette: the hits listed, more to type.
  if (query) {
    search.value = query;
    search.dispatchEvent(new Event("input"));
    search.focus();
  }
  // One setting asked for (a toast's "설정 열기"): gone to, as a hit is.
  const target = field ? form.querySelector<HTMLElement>(`[name="${field}"]`)?.closest<HTMLElement>(".field, label.check") : null;
  if (target) go(target);
}

/** Nothing of the app's found, but a session setting by that name: where to
 * change it (the session editor), with the names as the editor shows them. */
function sessionHint(terms: string[]): string {
  const names = sessionSettingsFor(terms);
  if (!names.length) return "";
  return `<div class="settings-session-hint">${icon("Info", 15)}<div><p>세션마다 따로 정하는 설정입니다. 세션 목록에서 세션을 오른쪽 클릭 → 편집(F2)에서 바꿉니다.</p>
    <ul>${names.map((n) => `<li data-i18n-skip>${esc(tr(n))}</li>`).join("")}</ul></div></div>`;
}

/** Show the settings page holding this field (a refused save points at it). */
function revealPage(el: Element | null | undefined) {
  const page = el?.closest<HTMLElement>(".settings-page")?.dataset.page;
  if (page) el!.closest("form")?.querySelector<HTMLElement>(`.settings-nav [data-page="${page}"]`)?.click();
}

/** The master password's state under its button: whether the app locks at all. */
const MASTER_ON = "설정됨: 시작할 때와 자리를 비운 뒤 앱을 잠급니다.";
const MASTER_OFF = "설정하지 않음: 앱을 잠그지 않습니다. 설정하면 잠긴 동안 저장된 비밀번호와 키를 쓰지 못합니다.";

/** `section`: open at that page (e.g. "update" from the update login guide);
 * `query`: with the settings search showing what it finds; `field`: on that
 * setting (its page, flashed and focused). */
export function openSettings(section?: SettingsPage, query?: string, field?: keyof Settings) {
  const s = state.settings;
  const passwords = state.credentials.filter((c) => c.kind === "password");
  const check = (name: keyof Settings, label: string, hint: string) =>
    `<label class="check block"><input type="checkbox" name="${name}" ${s[name] ? "checked" : ""}/>
       <span><b>${label}</b><small>${hint}</small></span></label>`;
  // Set once the form is drawn (below): whether anything differs from what was shown.
  let changed = () => false;
  // Follows a master password set or removed while the window is open.
  let offLock = () => {};
  const m = modal({
    title: "설정",
    onClose: () => offLock(),
    icon: "Settings",
    width: 860,
    // Esc or a click outside, easy to do by accident, would drop a picked theme
    // or typed value without a word.
    beforeDismiss: () => !changed() || confirmDiscard(),
    body: `<form class="form settings">
        <div class="lang-row"><span>화면 언어 <span data-i18n-skip>(LANGUAGE)</span><small>고르기 전에는 Windows 표시 언어를 따릅니다</small></span>
          <select class="lang-select" name="uiLanguage" aria-label="화면 언어">
            ${LANGUAGES.map(([code, name]) => `<option value="${code}" data-i18n-skip ${code === shownLanguage() ? "selected" : ""}>${name}</option>`).join("")}
          </select></div>
        <h4 data-section="terminal">터미널</h4>
        <div class="field"><span>색 테마 — 어두운 배경</span>
          <div class="theme-pick">${themeOptions(false, s.terminalTheme)}</div></div>
        <div class="field"><span>색 테마 — 밝은 배경</span>
          <div class="theme-pick">${themeOptions(true, s.terminalTheme)}</div></div>
        <div class="grid-2">
          <label class="field"><span>글꼴</span><select name="fontFamily">
            ${FONTS.map(([v, l]) => `<option value="${esc(v)}" ${v === s.fontFamily ? "selected" : ""}>${l}</option>`).join("")}
          </select></label>
          <label class="field"><span>글자 크기</span><input name="fontSize" type="number" min="8" max="32" value="${s.fontSize}"/></label>
          <label class="field"><span>커서 모양</span><select name="cursorStyle">
            ${[["block", "블록"], ["bar", "세로 막대"], ["underline", "밑줄"]].map(([v, l]) => `<option value="${v}" ${v === s.cursorStyle ? "selected" : ""}>${l}</option>`).join("")}
          </select></label>
          <label class="field"><span>스크롤백 (줄)</span><input name="scrollback" type="number" min="1000" max="200000" step="1000" value="${s.scrollback}"/></label>
          <label class="field"><span>화면 그리기</span><select name="renderer">
            ${[["auto", "자동 (그래픽 카드가 있으면 GPU 가속)"], ["webgl", "항상 GPU 가속 (WebGL)"], ["dom", "기본 (GPU 사용 안 함)"]].map(([v, l]) => `<option value="${v}" ${v === s.renderer ? "selected" : ""}>${l}</option>`).join("")}
          </select></label>
        </div>
        ${check("cmdColor", "입력 중인 명령에 색 입히기", "명령어·옵션·문자열·경로·연결 기호를 색으로 구분합니다. 위험 명령 규칙에 걸리는 명령은 Enter를 누르기 전에 빨간색으로 보입니다. 서버가 직접 색을 입히는 셸(zsh 강조 등)에는 적용하지 않습니다.")}
        ${check("lsColor", "ls 목록에 파일 종류별 색 입히기", "서버가 색을 입히지 않는 ls(AIX, HP-UX, Solaris 등)의 폴더·실행 파일·링크·압축 파일을 Linux처럼 색으로 구분합니다. ls -l과 ls -F는 출력만 보고, 그냥 ls는 리소스 모니터 연결로 폴더 내용을 따로 읽어 판단합니다. 터미널에는 아무 명령도 보내지 않습니다.")}
        ${check("cmdSuggest", "명령 자동 완성 제안", "전에 실행한 명령과 스니펫에서 나머지를 회색으로 보여 줍니다. → 또는 End로 모두, Ctrl+→로 한 단어씩 입력합니다. Tab은 서버의 자동 완성 그대로입니다. 위험 명령과 비밀번호·토큰이 든 명령은 기록하지도 제안하지도 않습니다.")}
        <div class="row"><button type="button" class="btn btn-sm" data-clear-history>${icon("Trash2", 14)}명령 기록 지우기</button></div>
        ${check("highlightKeywords", "출력 키워드 강조", "ERROR·FAIL은 빨강, WARN은 노랑, OK·SUCCESS는 초록으로 표시합니다. 색을 직접 쓰는 프로그램과 vim 같은 전체 화면 프로그램에는 적용하지 않습니다.")}
        ${check("copyOnSelect", "선택하면 바로 복사", "마우스로 끌어 선택한 글자를 Ctrl+C 없이 바로 클립보드에 복사합니다 (PuTTY와 같은 방식).")}
        ${check("linkNeedsCtrl", "링크는 Ctrl+클릭으로 열기", "끄면 출력에 보이는 주소를 그냥 클릭해도 브라우저에서 엽니다.")}
        ${check("rightClickPaste", "오른쪽 클릭으로 붙여넣기", "터미널에서 오른쪽 버튼을 누르면 클립보드 내용을 붙여넣습니다. Shift+오른쪽 클릭은 메뉴를 엽니다.")}
        ${check("confirmMultiPaste", "여러 줄을 붙여넣기 전에 확인", "두 줄 이상을 붙여넣거나 텍스트 파일을 보낼 때 내용을 미리 보여 주고 보낼지 묻습니다.")}
        <div class="grid-2">
          <label class="field span-2"><span>장비 콘솔에 여러 줄 보내기 (시리얼 · 콘솔 서버 텔넷)</span><select name="pasteMode">
            ${[["echo", "장비가 줄을 받아들이는 대로 (권장)"], ["fixed", "정해진 지연으로"]].map(([v, l]) => `<option value="${v}" ${v === s.pasteMode ? "selected" : ""}>${l}</option>`).join("")}
          </select></label>
          <label class="field"><span>줄 지연 (ms)</span><input name="pasteLineDelay" type="number" min="0" max="5000" value="${s.pasteLineDelay}"/></label>
          <label class="field"><span>글자 지연 (ms)</span><input name="pasteCharDelay" type="number" min="0" max="200" value="${s.pasteCharDelay}"/></label>
        </div>
        <p class="muted small">권장 방식은 한 줄을 보낸 뒤 장비가 그 줄을 되돌려 보내고 프롬프트를 다시 띄우면 바로 다음 줄을 보냅니다. 빠른 장비에는 빠르게, 느린 장비에는 기다렸다가 보내므로 글자가 빠지지 않습니다. 줄 지연과 글자 지연은 "정해진 지연으로"를 고를 때 쓰입니다 (입력을 되돌려 보내지 않는 장비용).</p>
        ${check("serialAutoReconnect", "시리얼 포트가 빠지면 다시 꽂힐 때까지 기다렸다가 자동으로 연결", "USB 시리얼 어댑터를 뽑았다 꽂거나, 연결할 때 아직 꽂혀 있지 않으면 포트가 나타나는 대로 연결합니다.")}
        ${check("autoReconnect", "SSH·Telnet 연결이 끊기면 자동으로 다시 연결","네트워크가 끊기거나 세션이 예기치 않게 종료되면 잠시 기다렸다가 자동으로 다시 연결합니다. 기다리는 동안 취소할 수 있습니다. 사용자가 종료한 연결과 로그인에 실패한 연결은 다시 연결하지 않습니다.")}
        <label class="field"><span>시리얼 포트 입출력</span><select name="serialIo">
          ${[["fast", "빠르게 (권장) — 키 입력이 읽기 대기에 막히지 않음"], ["compat", "호환 모드 — 이전 방식 (드라이버에 문제가 있을 때)"]].map(([v, l]) => `<option value="${v}" ${v === s.serialIo ? "selected" : ""}>${l}</option>`).join("")}
        </select></label>
        <h4 data-section="shortcuts">단축키</h4>
        <div class="row"><button type="button" class="btn" data-shortcuts>${icon("Keyboard", 14)}단축키 보기·바꾸기</button>
          <span class="muted small">지금 쓰는 모든 단축키를 보고 바꾸거나, 단축키가 없는 동작과 스니펫에 새로 지정합니다.</span></div>
        <h4 data-section="security">보안</h4>
        <div class="grid-2">
          <div class="field"><span>마스터 비밀번호</span>
            <button type="button" class="btn" data-master>${icon("LockKeyhole", 14)}<span>${appLock.enabled ? "바꾸기·해제" : "설정"}</span></button>
            <small class="muted" data-master-state>${appLock.enabled ? MASTER_ON : MASTER_OFF}</small></div>
          <label class="field"><span>자리 비움 자동 잠금 (분, 0 = 사용 안 함)</span><input name="autoLockMinutes" type="number" min="0" max="1440" value="${s.autoLockMinutes}"/>
            <small class="muted" data-lock-note${appLock.enabled ? " hidden" : ""}>마스터 비밀번호를 설정해야 잠급니다. 지금은 잠그지 않습니다.</small></label>
        </div>
        <div class="row"><button type="button" class="btn" data-known-hosts>${icon("ShieldCheck", 14)}신뢰한 SSH 서버 보기·지우기</button>
          <span class="muted small">처음 연결할 때 지문을 확인한 서버의 호스트 키 목록입니다 (~/.ssh/known_hosts).</span></div>
        <h4 data-section="session">세션</h4>
        ${check("sftpWithSsh", "SSH 연결 시 SFTP 파일 창을 옆에 함께 열기", "SSH 터미널 옆 칸에 같은 서버의 파일 브라우저를 엽니다. 터미널 툴바의 \"SFTP\" 버튼으로도 열 수 있습니다.")}
        ${check("remoteMonitor", "SSH·Telnet 접속 대상의 CPU·메모리를 상태 표시줄에 표시", "탭마다 연결을 하나 더 열어 읽기 전용 명령으로 확인합니다. 리눅스는 2초, 네트워크 장비는 15초, AIX·HP-UX는 10초마다 읽고, 그 장비의 탭이 화면에 없으면 멈춥니다. 터미널 화면에는 아무것도 입력하지 않습니다.")}
        ${check("confirmClose", "연결된 탭을 닫을 때 확인", "실수로 연결을 끊지 않도록 묻습니다.")}
        <h4 data-section="risk">위험 명령</h4>
        <p class="muted small">보내는 내용을 줄마다 정규식(대소문자 무시)으로 검사합니다. <b>차단</b>: 보내지 않습니다. <b>경고</b>: 확인한 뒤에만 보내고, 그 탭의 로그를 켜며 위험 명령 기록(risky-commands.log)에 남깁니다.</p>
        ${check("checkTypedCommands", "직접 입력한 명령도 검사", "Enter를 누를 때 화면에 보이는 명령 줄을 같은 규칙으로 검사합니다. 명령 기록(↑↓)이나 Tab 자동 완성으로 만든 명령도 검사하고, vi·less처럼 화면 전체를 쓰는 프로그램 안에서는 검사하지 않습니다.")}
        <div class="risk-test">
          <input data-risk-test class="mono" spellcheck="false" autocomplete="off" placeholder="명령을 입력해 어느 규칙에 걸리는지 시험 (예: sudo reboot)" />
          <span class="small" data-risk-test-out aria-live="polite"></span>
        </div>
        <div class="risk-rules" data-risk-rules></div>
        <div class="row">
          <button type="button" class="btn btn-sm" data-risk-add>${icon("Plus", 14)}규칙 추가</button>
          <button type="button" class="btn btn-sm" data-risk-reset>${icon("RefreshCw", 14)}기본 규칙으로</button>
          <button type="button" class="btn btn-sm" data-risk-log>${icon("FolderOpen", 14)}위험 명령 기록 보기</button>
        </div>
        <h4 data-section="trigger">트리거</h4>
        <p class="muted small">터미널 출력을 줄마다 정규식으로 검사해, 맞으면 동작을 실행합니다. 알림은 토스트로 알리고, 소리는 짧은 소리를 내며, 자동 응답은 정해 둔 텍스트를 터미널로 보냅니다(줄바꿈은 \\n, 탭은 \\t). 예를 들어 묻는 말에 자동으로 응답을 보낼 수 있습니다.</p>
        <p class="muted small">자동 응답은 로그인이 끝난 뒤에만 보내며, 줄바꿈 없이 기다리는 질문(Continue? (y/n), --More-- 등)에도 출력이 잠시 멈추면 줄마다 한 번 보냅니다. 로그인·비밀번호·인증 코드·호스트 키를 묻는 줄에는 보내지 않습니다. 거절된 값을 다시 보내 계정이 잠기거나 확인하지 않은 호스트 키를 받아들이는 일을 막기 위해서이며, 로그인 정보는 세션 편집의 사용자 이름과 자격 증명에 저장하세요.</p>
        <div class="trigger-test">
          <input data-trigger-test class="mono" spellcheck="false" autocomplete="off" placeholder="출력 한 줄을 붙여넣어 어느 트리거가 맞는지 시험 (예: %LINK-3-UPDOWN: Interface Gi0/1, changed state to down)" />
          <span class="small" data-trigger-test-out aria-live="polite"></span>
        </div>
        <div class="risk-rules" data-trigger-rules></div>
        <div class="row trigger-add-row">
          <button type="button" class="btn btn-sm" data-trigger-add>${icon("Plus", 14)}트리거 추가</button>
          <span class="muted small">예시로 추가:</span>
          <span class="trigger-examples" data-trigger-examples></span>
        </div>
        ${aiSettingsSection(check)}
        <h4 data-section="log">로그 (기본값 · 세션마다 따로 정할 수도 있습니다)</h4>
        ${logFields(
          {
            path: s.logTemplate,
            mode: s.logMode,
            linePrefix: s.logLinePrefix,
            midnight: s.logMidnight,
            onConnect: s.logOnConnect,
            onDisconnect: s.logOnDisconnect,
            auto: s.autoLog,
          },
          (k) => `log.${k}`,
          "모든 터미널 세션을 연결하면 자동으로 기록",
        )}
        <p class="muted small">저장되는 파일 예시: <b data-log-preview data-i18n-skip>${pathHtml(previewDefaultPath(s.logTemplate))}</b></p>
        ${check("logPrompt", "툴바의 로그 버튼으로 시작할 때 파일 이름 묻기", "기록을 시작하기 전에 파일 이름을 보여 주어 확인하고 고칠 수 있습니다 (SecureCRT의 Prompt for filename과 같은 기능).")}
        <div class="row"><button type="button" class="btn" data-logs>${icon("FolderOpen", 14)}기본 로그 폴더 열기</button></div>
        <h4 data-section="update">업데이트</h4>
        <p class="muted small">새 버전은 GitHub(github.com/NijG/bananaconn)에서 먼저 확인합니다. 보안 정책으로 GitHub에 접속할 수 없는 PC는 아래에 새 버전을 올려 두는 NAS 폴더를 지정하세요.</p>
        <label class="field"><span>NAS 업데이트 폴더 (GitHub에 접속할 수 없을 때, 예: \\\\NAS\\공유\\BananaConn)</span>
          <input name="updateFolder" value="${esc(s.updateFolder)}" spellcheck="false" autocomplete="off" placeholder="\\\\서버\\공유\\BananaConn"/></label>
        <label class="field"><span>NAS 계정 (공유 폴더가 Windows 계정을 받아 주지 않을 때 이 계정으로 로그인)</span><select name="updateCredentialId">
            <option value="">사용 안 함 (Windows 계정·저장된 자격 증명)</option>
            ${passwords.map((c) => `<option value="${esc(c.id)}" data-i18n-skip title="${esc(c.username)}" ${c.id === s.updateCredentialId ? "selected" : ""}>${esc(c.name)}</option>`).join("")}
          </select>${passwords.length ? "" : `<small class="muted">자격 증명 보관함에 NAS 계정(비밀번호 방식)을 먼저 추가하세요.</small>`}
          <small class="key-issue" data-nas-refused hidden>${icon("TriangleAlert", 12)}<span>NAS가 이 계정의 로그인을 거부해, 자동 확인에서는 이 계정을 쓰지 않습니다. 자격 증명 보관함에서 비밀번호를 고친 뒤 "지금 확인"을 누르세요.</span></small></label>
        ${check("autoUpdate", "새 버전 자동 확인 (시작할 때와 30분마다)", `새 버전이 있으면 설치할지 묻고, 상태 표시줄에도 업데이트 버튼이 나타납니다. 서명이 맞는 공식 빌드만 설치합니다.`)}
        <div class="row"><button type="button" class="btn" data-update-check>${icon("RefreshCw", 14)}지금 확인</button></div>
      </form>`,
    footer: `<button class="btn" data-close>취소</button><button class="btn btn-primary" data-save>${icon("Check", 14)}저장</button>`,
  });
  m.root.querySelector("[data-master]")!.addEventListener("click", () => openMasterPassword());
  m.root.querySelector("[data-known-hosts]")!.addEventListener("click", () => openKnownHosts());
  // Whether the app locks at all: without a master password the idle time does nothing.
  offLock = appLock.onChange(() => {
    m.root.querySelector("[data-master] span")!.textContent = appLock.enabled ? tr("바꾸기·해제") : tr("설정");
    m.root.querySelector("[data-master-state]")!.textContent = appLock.enabled ? tr(MASTER_ON) : tr(MASTER_OFF);
    m.root.querySelector<HTMLElement>("[data-lock-note]")!.hidden = appLock.enabled;
  });
  m.root.querySelector("[data-shortcuts]")!.addEventListener("click", () => void import("./shortcuts").then((x) => x.openShortcuts()));
  paginate(m.root.querySelector<HTMLFormElement>("form.settings")!, section, query, field);
  // Applies at once (and is saved at once): the whole app switches language.
  m.root.querySelector<HTMLSelectElement>("[name=uiLanguage]")!.addEventListener("change", (e) => {
    const value = (e.target as HTMLSelectElement).value;
    if (isLanguage(value)) updateSettings({ uiLanguage: value });
  });
  wireLogFields(m.root, (k) => `log.${k}`);
  // Keep the "example file name" in step with the template field (the Browse
  // button also dispatches an input event, so it updates on folder pick too).
  const logPathInput = m.root.querySelector<HTMLInputElement>('[name="log.path"]');
  const logPreview = m.root.querySelector<HTMLElement>("[data-log-preview]");
  if (logPathInput && logPreview) {
    // The whole path, the folder a name alone goes to included (as the start-logging prompt shows it).
    let logsFolder = "";
    const showLogPath = () => (logPreview.innerHTML = pathHtml(previewDefaultPath(logPathInput.value.trim() || s.logTemplate, logsFolder)));
    logPathInput.addEventListener("input", showLogPath);
    void api
      .logsFolder()
      .then((f) => {
        logsFolder = f;
        if (logPreview.isConnected) showLogPath();
      })
      .catch(() => {});
  }
  // Risky-command rules: edited here, saved with the other settings.
  let rules: RiskRule[] = riskRules().map((r) => ({ ...r }));
  const rulesEl = m.root.querySelector<HTMLElement>("[data-risk-rules]")!;
  const renderRules = () => {
    // Column names first: a row's boxes say what they hold only while empty.
    // A built-in rule's note in the screen's language (a box's value is not
    // translated on screen); kept as stored unless typed over (the input handler).
    rulesEl.innerHTML = rules.length
      ? `<div class="risk-rule rule-head"><span>처리</span><span>명령 (정규식)</span><span>설명</span><span></span></div>` +
        rules
          .map(
            (r, i) => `<div class="risk-rule" data-i="${i}">
              <select data-k="action"><option value="block" ${r.action === "block" ? "selected" : ""}>차단</option><option value="warn" ${r.action === "warn" ? "selected" : ""}>경고</option></select>
              <input data-k="pattern" class="mono${compile(r) ? "" : " invalid"}" value="${esc(r.pattern)}" title="${esc(r.pattern)}" spellcheck="false" placeholder="정규식, 예: ^\\s*reload\\b" />
              <input data-k="note" value="${esc(tr(r.note))}" placeholder="설명" />
              <button type="button" class="icon-btn" data-del title="삭제">${icon("Trash2", 14)}</button></div>`,
          )
          .join("")
      : `<p class="muted small">규칙이 없습니다. 모든 스니펫이 확인 없이 전송됩니다.</p>`;
  };
  // A command tried against the rules as they stand here (saved or not): the
  // rule it hits named and its row shown, so the regular expressions need not
  // be read to know what a rule catches.
  const testIn = m.root.querySelector<HTMLInputElement>("[data-risk-test]")!;
  const testOut = m.root.querySelector<HTMLElement>("[data-risk-test-out]")!;
  const runTest = (reveal = false) => {
    rulesEl.querySelector(".risk-rule.hit")?.classList.remove("hit");
    const line = testIn.value;
    if (!line.trim()) {
      testOut.textContent = "";
      testOut.className = "small";
      return;
    }
    const hit = testRiskRules(line, rules);
    if (!hit) {
      testOut.textContent = "걸리는 규칙이 없습니다. 확인 없이 보냅니다.";
      testOut.className = "small risk-test-ok";
      return;
    }
    const what = userText(hit.note || hit.pattern);
    testOut.textContent = hit.action === "block" ? `차단: ${what}` : `경고: ${what}`;
    testOut.className = `small risk-test-${hit.action}`;
    const row = rulesEl.querySelector<HTMLElement>(`.risk-rule[data-i="${rules.indexOf(hit)}"]`);
    row?.classList.add("hit");
    if (reveal) row?.scrollIntoView({ block: "nearest" });
  };
  testIn.addEventListener("input", () => runTest(true));
  testIn.addEventListener("keydown", (e) => {
    // Enter here would save the settings (the form's submit): it only shows the row.
    if (e.key === "Enter") {
      e.preventDefault();
      runTest(true);
    }
  });
  rulesEl.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const i = Number(el.closest<HTMLElement>("[data-i]")?.dataset.i);
    const k = el.dataset.k as keyof RiskRule | undefined;
    if (!k || !rules[i]) return;
    if (k === "action") rules[i].action = el.value === "block" ? "block" : "warn";
    else rules[i][k] = el.value;
    // Most patterns are longer than their box: the whole one on hover.
    if (k === "pattern") (el.classList.toggle("invalid", !compile(rules[i])), (el.title = el.value));
    runTest();
  });
  rulesEl.addEventListener("click", (e) => {
    const del = (e.target as HTMLElement).closest("[data-del]");
    if (!del) return;
    rules.splice(Number(del.closest<HTMLElement>("[data-i]")!.dataset.i), 1);
    renderRules();
    runTest();
  });
  m.root.querySelector("[data-risk-add]")!.addEventListener("click", () => {
    rules.push({ action: "warn", pattern: "", note: "" });
    renderRules();
    rulesEl.querySelector<HTMLInputElement>(".risk-rule:last-child [data-k=pattern]")?.focus();
  });
  m.root.querySelector("[data-risk-reset]")!.addEventListener("click", () => {
    rules = DEFAULT_RISK_RULES.map((r) => ({ ...r }));
    renderRules();
    runTest();
  });
  // Output trigger rules: edited here, saved with the other settings.
  let trigs: TriggerRule[] = (s.triggers ?? []).map((t) => ({ ...t }));
  const trigEl = m.root.querySelector<HTMLElement>("[data-trigger-rules]")!;
  const safeRe = (p: string) => {
    try {
      new RegExp(p);
      return true;
    } catch {
      return false;
    }
  };
  /** A pattern that finds `p` as written (each regex symbol escaped). */
  const escapeRe = (p: string) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Rules to start from when there are none: added as rows to adjust, saved
  // only with the settings. Patterns match case as typed (terminal.ts ruleRe).
  const TRIGGER_EXAMPLES: { label: string; icon: string; rule: TriggerRule }[] = [
    { label: "장비 심각 로그 알림", icon: "Bell", rule: { pattern: String.raw`%[A-Z0-9_]+-[0-3]-[A-Z0-9_]+`, action: "alert", value: "", enabled: true } },
    { label: "확인 질문에 소리", icon: "Volume2", rule: { pattern: String.raw`[[(](yes/no|y/n|confirm)[\])]`, action: "beep", value: "", enabled: true } },
    { label: "--More-- 자동으로 넘기기", icon: "ChevronsDown", rule: { pattern: String.raw`--\s?More\s?--`, action: "send", value: " ", enabled: true } },
  ];
  const exEl = m.root.querySelector<HTMLElement>("[data-trigger-examples]")!;
  const trigTestIn = m.root.querySelector<HTMLInputElement>("[data-trigger-test]")!;
  const trigTestOut = m.root.querySelector<HTMLElement>("[data-trigger-test-out]")!;
  const runTrigTest = () => {
    trigEl.querySelectorAll(".risk-rule.hit").forEach((r) => r.classList.remove("hit"));
    const line = trigTestIn.value;
    if (!line.trim()) {
      trigTestOut.textContent = "";
      trigTestOut.className = "small";
      return;
    }
    const hits = trigs.flatMap((t, i) => (t.enabled && t.pattern && safeRe(t.pattern) && new RegExp(t.pattern).test(line) ? [i] : []));
    for (const i of hits) trigEl.querySelector(`.risk-rule[data-i="${i}"]`)?.classList.add("hit");
    trigTestOut.textContent = hits.length ? tr(`맞는 트리거 ${hits.length}개`) : tr("맞는 트리거가 없습니다");
    trigTestOut.className = `small ${hits.length ? "risk-test-warn" : "risk-test-ok"}`;
    // Text typed as it appears ("Continue? (y/n)") is read as a regex, where
    // ? ( ) . mean something else: it is in the line but does not match. Said,
    // with the pattern made to find the text as written.
    const literal = hits.length ? -1 : trigs.findIndex((t) => t.enabled && t.pattern && line.includes(t.pattern) && escapeRe(t.pattern) !== t.pattern);
    if (literal >= 0) {
      trigTestOut.className = "small risk-test-warn";
      trigTestOut.innerHTML = `${esc(tr("트리거의 글자는 이 줄에 그대로 들어 있지만, ? ( ) . 같은 기호가 정규식으로 읽혀 맞지 않습니다."))} <button type="button" class="btn btn-sm" data-trig-literal="${literal}">${esc(tr("글자 그대로 찾도록 고치기"))}</button>`;
    }
  };
  trigTestOut.addEventListener("click", (e) => {
    const fix = (e.target as HTMLElement).closest<HTMLElement>("[data-trig-literal]");
    const t = fix && trigs[Number(fix.dataset.trigLiteral)];
    if (!t) return;
    t.pattern = escapeRe(t.pattern);
    renderTrigs();
    trigEl.querySelector<HTMLInputElement>(`.risk-rule[data-i="${fix.dataset.trigLiteral}"] [data-k=pattern]`)?.focus();
  });
  trigTestIn.addEventListener("input", runTrigTest);
  trigTestIn.addEventListener("keydown", (e) => {
    // Enter here would save the settings (the form's submit).
    if (e.key === "Enter") e.preventDefault();
  });
  const renderExamplesOnly = () => {
    exEl.querySelectorAll<HTMLButtonElement>("[data-example]").forEach((b) => {
      const x = TRIGGER_EXAMPLES[Number(b.dataset.example)];
      const added = trigs.some((t) => t.pattern === x.rule.pattern);
      b.disabled = added;
      b.title = added ? tr("이미 추가했습니다") : x.rule.pattern;
    });
  };
  const renderTrigs = () => {
    trigEl.innerHTML = trigs.length
      ? `<div class="risk-rule trigger-rule rule-head"><span></span><span>찾을 출력 (정규식)</span><span>동작</span><span>보낼 텍스트 (자동 응답)</span><span></span></div>` +
        trigs
          .map(
            (t, i) => `<div class="risk-rule trigger-rule" data-i="${i}">
              <input type="checkbox" data-k="enabled" ${t.enabled ? "checked" : ""} title="사용" />
              <input data-k="pattern" class="mono${t.pattern && !safeRe(t.pattern) ? " invalid" : ""}" value="${esc(t.pattern)}" spellcheck="false" placeholder="정규식, 예: \\(yes/no\\)" />
              <select data-k="action"><option value="alert" ${t.action === "alert" ? "selected" : ""}>알림</option><option value="beep" ${t.action === "beep" ? "selected" : ""}>소리</option><option value="send" ${t.action === "send" ? "selected" : ""}>자동 응답</option></select>
              <input data-k="value" value="${esc(t.value ?? "")}" placeholder="보낼 텍스트 (자동 응답, 예: yes\\n)" ${t.action === "send" ? "" : "disabled"}${
                // Spaces only (the --More-- example): a box that looks empty, said in words.
                t.value && /^ +$/.test(t.value) ? ` title="${esc(`공백 ${t.value.length}칸`)}" class="space-only"` : ""
              } />
              <button type="button" class="icon-btn" data-del title="삭제">${icon("Trash2", 14)}</button></div>`,
          )
          .join("")
      : `<p class="muted small">트리거가 없습니다. 예시를 눌러 추가한 뒤 고쳐 쓸 수 있습니다.</p>`;
    // Nothing to test a line against until there is a trigger.
    trigTestIn.closest<HTMLElement>(".trigger-test")!.hidden = !trigs.length;
    exEl.innerHTML = TRIGGER_EXAMPLES.map((x, i) => {
      const added = trigs.some((t) => t.pattern === x.rule.pattern);
      return `<button type="button" class="btn btn-sm" data-example="${i}" title="${esc(added ? "이미 추가했습니다" : x.rule.pattern)}" ${added ? "disabled" : ""}>${icon(x.icon, 14)}${x.label}</button>`;
    }).join("");
    runTrigTest();
  };
  trigEl.addEventListener("input", (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const i = Number(el.closest<HTMLElement>("[data-i]")?.dataset.i);
    const k = el.dataset.k as keyof TriggerRule | undefined;
    if (!k || !trigs[i]) return;
    if (k === "enabled") {
      trigs[i].enabled = (el as HTMLInputElement).checked;
      runTrigTest();
    } else if (k === "action") {
      trigs[i].action = el.value as TriggerRule["action"];
      renderTrigs(); // the "send" text box enables/disables
    } else if (k === "pattern") {
      trigs[i].pattern = el.value;
      el.classList.toggle("invalid", !!el.value && !safeRe(el.value));
      // The examples offer one again once its pattern is changed.
      renderExamplesOnly();
      runTrigTest();
    } else if (k === "value") {
      trigs[i].value = el.value;
      const spaces = /^ +$/.test(el.value);
      el.classList.toggle("space-only", spaces);
      el.title = spaces ? `공백 ${el.value.length}칸` : "";
    }
  });
  exEl.addEventListener("click", (e) => {
    const example = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-example]");
    if (!example || example.disabled) return;
    trigs.push({ ...TRIGGER_EXAMPLES[Number(example.dataset.example)].rule });
    renderTrigs();
    trigEl.querySelector<HTMLInputElement>(".trigger-rule:last-child [data-k=pattern]")?.focus();
  });
  trigEl.addEventListener("click", (e) => {
    const del = (e.target as HTMLElement).closest("[data-del]");
    if (!del) return;
    trigs.splice(Number(del.closest<HTMLElement>("[data-i]")!.dataset.i), 1);
    renderTrigs();
  });
  m.root.querySelector("[data-trigger-add]")!.addEventListener("click", () => {
    trigs.push({ pattern: "", action: "alert", value: "", enabled: true });
    renderTrigs();
    trigEl.querySelector<HTMLInputElement>(".trigger-rule:last-child [data-k=pattern]")?.focus();
  });
  renderTrigs();
  wireAiSettings(m.root);
  m.root.querySelector("[data-clear-history]")!.addEventListener("click", async () => {
    const n = commandHistoryCount();
    if (!n) return toast("지울 명령 기록이 없습니다", "info");
    const ok = await confirmDialog({ title: "명령 기록 지우기", icon: "Trash2", danger: true, message: `<p>자동 완성에 쓰는 명령 기록 ${n}개를 모두 지웁니다.</p>`, confirm: "지우기", cancel: "취소", focusCancel: true });
    if (!ok) return;
    clearCommandHistory();
    toast("명령 기록을 지웠습니다", "success");
  });
  m.root.querySelector("[data-risk-log]")!.addEventListener("click", async () => {
    try {
      const folder = await api.logsFolder();
      // Before the first risky command there is no file yet: show the folder.
      await revealInExplorer(`${folder}\\risky-commands.log`).catch(() => revealInExplorer(folder));
    } catch (err) {
      toast(String(err), "error");
    }
  });
  renderRules();
  // The chosen NAS account was refused on a check: automatic checks leave it out.
  const nasSelect = m.root.querySelector<HTMLSelectElement>("[name=updateCredentialId]")!;
  const showRefused = () => {
    const line = m.root.querySelector<HTMLElement>("[data-nas-refused]");
    if (line) line.hidden = !nasSelect.value || nasSelect.value !== refusedNasAccount();
  };
  nasSelect.addEventListener("change", showRefused);
  showRefused();
  // The language is not among them: it applies (and is saved) when picked.
  const shown = () => {
    const fields = JSON.parse(formValues(m.root.querySelector("form.settings")!)) as [string, unknown][];
    return JSON.stringify([fields.filter(([name]) => name !== "uiLanguage"), rules, trigs]);
  };
  const initial = shown();
  changed = () => shown() !== initial;
  m.root.querySelector("[data-update-check]")!.addEventListener("click", () => {
    // Check the folder as typed, and keep it.
    updateSettings({
      updateFolder: m.root.querySelector<HTMLInputElement>("[name=updateFolder]")!.value.trim(),
      updateCredentialId: nasSelect.value || null,
    });
    void checkForUpdate(true).then(showRefused);
  });
  m.root.querySelector("[data-logs]")!.addEventListener("click", async () => {
    try {
      await revealInExplorer(await api.logsFolder());
    } catch (err) {
      toast(String(err), "error");
    }
  });
  m.root.querySelector("[data-save]")!.addEventListener("click", () => {
    const form = m.root.querySelector("form")!;
    const val = (n: string) => form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${n}"]`)!;
    const bool = (n: string) => (val(n) as HTMLInputElement).checked;
    // A rule that does not compile never matches: saving it would quietly
    // turn off, say, the NTP block.
    const broken = rules.findIndex((r) => r.pattern.trim() && !compile(r));
    if (broken >= 0) {
      const input = rulesEl.querySelector<HTMLInputElement>(`[data-i="${broken}"] [data-k=pattern]`);
      input?.classList.add("invalid");
      revealPage(input);
      input?.scrollIntoView({ block: "center" });
      input?.focus();
      return toast("정규식이 잘못된 위험 명령 규칙이 있어 저장하지 않았습니다. 빨간 칸을 고치거나 지우세요", "error");
    }
    if (runnableLogName(val("log.path").value)) {
      revealPage(val("log.path"));
      val("log.path").focus();
      return toast("로그 파일 이름에 실행되는 확장자(.bat, .exe 등)는 쓸 수 없습니다", "error");
    }
    updateSettings({
      fontFamily: val("fontFamily").value,
      fontSize: Math.max(8, Math.min(32, Number(val("fontSize").value) || 14)),
      cursorStyle: val("cursorStyle").value as Settings["cursorStyle"],
      scrollback: Math.max(1000, Math.min(200000, Number(val("scrollback").value) || 10000)),
      renderer: val("renderer").value as Settings["renderer"],
      copyOnSelect: bool("copyOnSelect"),
      linkNeedsCtrl: bool("linkNeedsCtrl"),
      rightClickPaste: bool("rightClickPaste"),
      confirmMultiPaste: bool("confirmMultiPaste"),
      pasteMode: val("pasteMode").value === "fixed" ? "fixed" : "echo",
      pasteLineDelay: Math.max(0, Math.min(5000, Math.trunc(Number(val("pasteLineDelay").value)) || 0)),
      pasteCharDelay: Math.max(0, Math.min(200, Math.trunc(Number(val("pasteCharDelay").value)) || 0)),
      serialAutoReconnect: bool("serialAutoReconnect"),
      autoReconnect: bool("autoReconnect"),
      // Keep enabled rules and any with a pattern; a blank-pattern rule is dropped.
      triggers: trigs.filter((t) => t.pattern.trim()).map((t) => ({ pattern: t.pattern.trim(), action: t.action, value: t.action === "send" ? (t.value ?? "") : undefined, enabled: t.enabled })),
      serialIo: val("serialIo").value === "compat" ? "compat" : "fast",
      autoLog: bool("log.auto"),
      logTemplate: val("log.path").value.trim() || "%S_%Y%M%D_%h%m%s.log",
      logMode: val("log.mode").value as Settings["logMode"],
      logLinePrefix: val("log.linePrefix").value,
      logMidnight: bool("log.midnight"),
      logOnConnect: val("log.onConnect").value,
      logOnDisconnect: val("log.onDisconnect").value,
      logPrompt: bool("logPrompt"),
      sftpWithSsh: bool("sftpWithSsh"),
      remoteMonitor: bool("remoteMonitor"),
      confirmClose: bool("confirmClose"),
      updateFolder: val("updateFolder").value.trim(),
      updateCredentialId: val("updateCredentialId").value || null,
      autoUpdate: bool("autoUpdate"),
      highlightKeywords: bool("highlightKeywords"),
      cmdColor: bool("cmdColor"),
      lsColor: bool("lsColor"),
      cmdSuggest: bool("cmdSuggest"),
      aiPreview: bool("aiPreview"),
      aiMaskHosts: bool("aiMaskHosts"),
      checkTypedCommands: bool("checkTypedCommands"),
      autoLockMinutes: Math.max(0, Math.min(1440, Math.trunc(Number(val("autoLockMinutes").value)) || 0)),
      // Unchanged from the built-in list: keep following it (later versions may add rules).
      riskRules: (() => {
        const kept = rules.filter((r) => r.pattern.trim()).map((r) => ({ ...r, pattern: r.pattern.trim(), note: r.note.trim() }));
        return JSON.stringify(kept) === JSON.stringify(DEFAULT_RISK_RULES) ? undefined : kept;
      })(),
      terminalTheme: form.querySelector<HTMLInputElement>("[name=terminalTheme]:checked")?.value ?? "banana",
    });
    toast("설정을 저장했습니다", "success");
    m.close();
  });
}
