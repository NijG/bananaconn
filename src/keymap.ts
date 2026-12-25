// Keyboard shortcuts: every action that has (or can have) a shortcut, with
// its default keys, in one place. The user's changes live in
// settings.keybindings (action id -> keys; an empty list means "no shortcut")
// and are edited in the shortcut editor (shortcuts.ts).
//
// Keys are matched by their physical key (KeyboardEvent.code), so they work
// the same with the Korean IME on (key would be "ㅊ") and on any layout.

import { state, subscribe, type Snippet } from "./store";

/** Where an action applies. "global" works everywhere (a terminal passes it
 * on); the others only while that part of the window has the focus. */
export type Scope = "global" | "terminal" | "tree" | "files";

export interface ActionDef {
  id: string;
  label: string;
  scope: Scope;
  /** Default keys, e.g. "Ctrl+Shift+N". */
  keys: string[];
  /** Shown under the label. */
  note?: string;
  /** Global action that a terminal keeps for the remote program (F1 for htop, Ctrl+F for less). */
  terminalKeeps?: boolean;
  /** The label is the user's own text (their snippet's name): never translated. */
  userLabel?: boolean;
  /** More words the command palette finds it by, never shown: what people
   * call it in Korean and English ("핑", "ping", "폰트"). Not translated. */
  words?: string;
  /** The command palette's icon for it: the one it has on the toolbar or in
   * the menu where it also is, so the two are recognised as the same. */
  icon?: string;
}

export const SCOPES: { scope: Scope; label: string }[] = [
  { scope: "global", label: "앱 전체" },
  { scope: "terminal", label: "터미널" },
  { scope: "tree", label: "세션 트리" },
  { scope: "files", label: "파일 브라우저" },
];

const g = (id: string, label: string, keys: string[] = [], more: Partial<ActionDef> = {}): ActionDef => ({ id, label, scope: "global", keys, ...more });
const t = (id: string, label: string, keys: string[] = [], more: Partial<ActionDef> = {}): ActionDef => ({ id, label, scope: "terminal", keys, ...more });

export const ACTIONS: ActionDef[] = [
  // App
  g("app.help", "도움말", ["F1"], { words: "help manual guide 사용법 설명서 가이드 안내", icon: "CircleHelp", note: "터미널 안에서는 원격 프로그램으로 보냄", terminalKeeps: true }),
  g("app.newSession", "새 세션", ["Ctrl+Shift+N"], { words: "new session tab add connect host 새 탭 추가 만들기 접속 연결 등록", icon: "Plus" }),
  // Ctrl+Shift+P too: the palette's key in Windows Terminal and VS Code, tried first by many.
  g("app.commandPalette", "명령 팔레트", ["Ctrl+K", "Ctrl+Shift+P"], { words: "command palette 명령어 검색", note: "명령·세션 빠른 검색" }),
  g("app.quickConnect", "빠른 연결 칸으로", ["Ctrl+Shift+K"], { words: "quick connect 바로 접속 주소 입력", icon: "CornerDownLeft" }),
  g("app.toggleSidebar", "사이드바 접기·펴기", ["Ctrl+Shift+B"], { words: "sidebar hide show 숨기기 보이기 세션 목록", icon: "PanelLeft" }),
  // Not from a remote desktop's screen (it takes every key): its bar has a button.
  g("app.fullscreen", "전체 화면 켜기·끄기", ["F11"], { words: "fullscreen full screen maximize 최대화", icon: "Fullscreen", note: "원격 데스크톱 화면 안에서는 위쪽 막대의 버튼" }),
  g("app.searchSessions", "세션 검색", ["Ctrl+F"], { words: "search find session 찾기", icon: "Search", note: "열린 탭이 없을 때", terminalKeeps: true }),
  g("app.settings", "설정 열기", ["Ctrl+,"], { words: "settings preferences options config 옵션 환경설정 환경 설정 구성", icon: "Settings" }),
  g("app.shortcuts", "단축키 설정 열기", [], { words: "shortcuts keyboard hotkey keybinding 바로 가기 핫키 키 설정", icon: "Keyboard" }),
  g("app.vault", "자격 증명 보관함", [], { words: "vault password credentials key passphrase 비밀번호 암호 계정 인증 키", icon: "KeyRound" }),
  // Otherwise in Settings → 보안 only.
  g("app.knownHosts", "신뢰한 SSH 서버", [], { icon: "ShieldCheck", note: "호스트 키 지문 보기·지우기", words: "known_hosts known hosts host key fingerprint trust 호스트 키 지문 핑거프린트 신뢰" }),
  g("app.clipboardHistory", "클립보드 히스토리", [], { words: "clipboard history 복사 기록", icon: "ClipboardList", note: "최근 복사한 내용에서 골라 붙여넣기" }),
  // Otherwise only in a terminal's snippet menu: found by name in the palette too.
  g("app.snippets", "명령 스니펫 관리", [], { words: "snippets commands macro template 자주 쓰는 명령 템플릿", icon: "ClipboardType", note: "자주 쓰는 명령을 저장해 두고 터미널에 보내기" }),
  g("app.tunnels", "SSH 터널 관리자", [], { icon: "Waypoints", words: "포트 포워딩 port forwarding socks tunnel tunneling 터널링" }),
  g("app.netTools", "네트워크 도구", [], { icon: "Activity", words: "ping 핑 traceroute tracert 경로 추적 포트 확인 port dns nslookup 조회 ip 스캔 scan" }),
  g("app.subnet", "서브넷 계산", [], { words: "subnet calculator cidr netmask mask 넷마스크 마스크 계산기", icon: "Network", note: "IP와 접두사로 네트워크·호스트 범위 계산" }),
  // The toolbar's server menu, found by name too (the same icons as there).
  g("app.ftpServer", "FTP 서버", [], { icon: "Server", note: "장비·다른 PC와 파일 주고받기", words: "ftp ftps server 서버 파일 공유 share" }),
  g("app.tftpServer", "TFTP 서버", [], { icon: "Upload", note: "네트워크 장비용", words: "tftp server 서버 펌웨어 firmware 이미지 image ios 백업 backup" }),
  g("app.httpServer", "HTTP 서버", [], { icon: "Globe", note: "브라우저로 내려받기", words: "http web 웹 서버 server 파일 공유 share" }),
  g("app.syslog", "Syslog 수신", [], { icon: "ScrollText", note: "장비 로그 받기", words: "syslog 시스로그 로그 log 수신 server 서버 514" }),
  // The session list's buttons, found by name too.
  g("app.importExport", "세션 가져오기·내보내기", [], { icon: "Download", note: "다른 프로그램·백업에서 가져오고, 백업·CSV로 내보내기", words: "import export 가져오기 내보내기 옮기기 이전 migrate 백업 backup csv json putty ssh config" }),
  g("app.newFolder", "새 폴더", [], { icon: "FolderPlus", note: "세션 목록에 폴더 만들기", words: "folder 폴더 그룹 group 분류" }),
  g("app.watchClipboard", "클립보드의 주소들을 연속 ping으로 지켜보기", [], { words: "ping watch monitor 감시 모니터링 장비 목록", icon: "Radar", note: "메일·표에서 복사한 장비 주소 목록" }),
  g("app.compare", "출력 비교", [], { words: "compare diff 차이", icon: "Columns2", note: "두 내용을 줄 단위로 비교" }),
  g("app.connectHistory", "전체 연결 기록", [], { words: "history log connections 기록 이력 접속 기록", icon: "History", note: "모든 세션의 연결·끊김·실패를 최신순으로" }),
  g("app.lock", "앱 잠그기", [], { words: "lock master password 잠금 마스터", icon: "LockKeyhole", note: "마스터 비밀번호를 설정했을 때" }),
  g("app.checkUpdate", "업데이트 확인", [], { words: "update upgrade version 새 버전 최신 버전 업그레이드", icon: "RefreshCw" }),
  // Tabs and panes
  g("tab.next", "다음 탭", ["Ctrl+Tab"], { words: "next tab switch 탭 전환", icon: "ArrowRight" }),
  g("tab.prev", "이전 탭", ["Ctrl+Shift+Tab"], { words: "previous tab switch 탭 전환", icon: "ArrowLeft" }),
  // No key by default (any would take one a terminal program may want); the palette has it.
  g("tab.nextAlert", "경고 표시된 다음 탭으로", [], { words: "alert warning 경보 알림", icon: "TriangleAlert", note: "Syslog 경보나 연속 ping 끊김이 있는 장비의 탭" }),
  g("tab.close", "탭 닫기", ["Ctrl+F4", "Ctrl+Shift+W"], { words: "close tab 종료 끄기", icon: "X" }),
  g("tab.closeOthers", "다른 탭 모두 닫기", [], { words: "close other tabs 나머지 탭", icon: "X" }),
  g("tab.closeEnded", "연결이 끊긴 탭 모두 닫기", [], { words: "close disconnected ended dead failed tabs 끊긴 끊어진 종료된 오류 실패 탭 정리", icon: "Unplug" }),
  g("tab.duplicate", "같은 세션 하나 더 열기", [], { words: "duplicate clone new tab 복제 탭 복사", icon: "CopyPlus", note: "탭 더블클릭과 같음" }),
  g("tab.reopenClosed", "닫은 탭 다시 열기", ["Ctrl+Shift+T"], { words: "reopen undo closed tab 되살리기 복원", icon: "Undo2" }),
  g("tab.reconnect", "다시 연결", [], { words: "reconnect retry 재연결 재접속", icon: "RotateCw" }),
  g("tab.copyList", "열린 탭 목록 복사", [], { words: "copy tab list 탭 목록", icon: "Table", note: "이름·주소·상태·연결 시각·장비를 표로" }),
  ...Array.from({ length: 9 }, (_, i) => g(`tab.go${i + 1}`, `${i + 1}번째 탭으로`)),
  g("pane.next", "다음 칸으로 이동", [], { words: "next pane focus 칸 이동", icon: "ArrowLeftRight", note: "화면을 나눴을 때" }),
  g("layout.single", "화면: 한 칸", [], { words: "single pane layout 분할 해제 하나", icon: "Square" }),
  g("layout.cols", "화면: 좌우 나누기", [], { words: "split vertical columns layout 분할 세로 2분할", icon: "Columns2" }),
  g("layout.rows", "화면: 상하 나누기", [], { words: "split horizontal rows layout 분할 가로 2분할", icon: "Rows2" }),
  g("layout.grid", "화면: 4분할", [], { words: "split grid quad four panes layout 분할 네 칸", icon: "LayoutGrid" }),
  g("broadcast.toggle", "동시 입력 켜기·끄기", [], { words: "broadcast multi input send all 모든 탭 일괄 입력 브로드캐스트", icon: "Radio" }),
  // Terminal
  t("term.copy", "복사", ["Ctrl+Shift+C"], { words: "copy", icon: "Copy" }),
  t("term.copySelection", "선택 영역 복사", ["Ctrl+C"], { words: "copy selection", icon: "Copy", note: "선택 영역이 없으면 원격으로 Ctrl+C를 보냄" }),
  t("term.paste", "붙여넣기", ["Ctrl+Shift+V", "Ctrl+V"], { words: "paste 붙여 넣기", icon: "ClipboardPaste" }),
  t("term.find", "터미널에서 찾기", ["Ctrl+Shift+F"], { icon: "Search", words: "검색 search find" }),
  t("term.prevCommand", "이전 명령 줄로", ["Ctrl+Shift+Up"], { words: "previous command prompt jump", icon: "ArrowUp", note: "긴 출력에서 명령을 입력한 줄로 이동" }),
  t("term.nextCommand", "다음 명령 줄로", ["Ctrl+Shift+Down"], { words: "next command prompt jump", icon: "ArrowDown" }),
  t("term.copyOutput", "명령 출력 복사", ["Ctrl+Shift+O"], { words: "copy output result 결과", icon: "Copy", note: "마지막 명령(또는 이동해 간 명령)의 출력만" }),
  t("term.saveOutput", "명령 출력을 파일로 저장", [], { words: "save output file export 결과 내보내기", icon: "Save", note: "마지막 명령(또는 이동해 간 명령)의 출력만 텍스트 파일로 (장비 이름·명령·시각이 든 이름)" }),
  t("term.compareRuns", "이전 실행과 비교", [], { words: "compare diff previous run 차이 변경 전후", icon: "Columns2", note: "마지막 명령(또는 이동해 간 명령)의 출력을 같은 명령을 앞서 실행했을 때와 줄 단위로 비교 (변경 전후 확인)" }),
  t("term.compare", "선택 영역 비교", ["Ctrl+Shift+D"], { words: "compare diff selection 차이", icon: "Columns2", note: "두 번 담으면 비교 창이 열림" }),
  t("term.copyTable", "표로 복사 (엑셀용)", ["Ctrl+Shift+X"], { words: "excel table csv copy 엑셀 표", icon: "Table", note: "선택한 줄을 머리글 기준 열로 나눠 탭으로 구분" }),
  t("term.timer", "작업 타이머", [], { icon: "Timer", words: "알림 timer", note: "정한 시간 1분 전과 끝날 때 알림 (reload in·commit confirmed 확인용) · 다시 누르면 멈춤" }),
  t("term.repeat", "명령 반복 실행", [], { icon: "Repeat", words: "watch", note: "프롬프트에서 같은 명령을 몇 초마다 다시 보냄 · 다시 누르면 멈춤" }),
  t("term.complete", "명령 후보 목록", ["Ctrl+Space"], { words: "complete autocomplete suggestion 자동 완성 추천", icon: "ListFilter", note: "입력 중인 명령이 있을 때" }),
  t("term.aiCommand", "AI: 명령 만들기", ["Ctrl+Shift+A"], { words: "ai command generate 생성", icon: "Sparkles" }),
  t("term.aiExplain", "AI: 선택 영역·화면 출력 설명", ["Ctrl+Shift+E"], { words: "ai explain 설명", icon: "Sparkles" }),
  t("term.aiChat", "AI 대화 열기·닫기", ["Ctrl+Shift+L"], { words: "ai chat 채팅 대화", icon: "Sparkles" }),
  t("term.selectAll", "전체 선택", [], { words: "select all 모두 선택" }),
  t("term.clear", "화면 지우기", [], { words: "clear cls reset 지우기 초기화", icon: "Eraser" }),
  t("term.log", "로그 켜기·끄기", [], { icon: "ScrollText", words: "log 기록 저장 logging session 로깅" }),
  t("term.save", "출력을 파일로 저장", [], { words: "save output file export 저장 내보내기", icon: "Save" }),
  t("term.zoomIn", "글자 크게", ["Ctrl+=", "Ctrl+Shift+=", "Ctrl+Num+"], { icon: "ZoomIn", words: "폰트 글꼴 글씨 font 확대 zoom" }),
  t("term.zoomOut", "글자 작게", ["Ctrl+-", "Ctrl+Num-"], { icon: "ZoomOut", words: "폰트 글꼴 글씨 font 축소 zoom" }),
  t("term.zoomReset", "글자 크기 기본값", ["Ctrl+0", "Ctrl+Num0"], { icon: "RotateCcw", words: "폰트 글꼴 글씨 font zoom" }),
  t("term.sftp", "옆 칸에 SFTP 열기", [], { words: "sftp file browser transfer upload download 파일 전송 업로드 다운로드", icon: "FolderLock", note: "SSH 탭" }),
  t("term.snippets", "스니펫 메뉴 열기", [], { words: "snippets commands 스니펫", icon: "ClipboardType" }),
  t("term.record", "매크로 기록 시작·끝", [], { icon: "Circle", words: "macro record 녹화" }),
  t("term.break", "Break 보내기", [], { words: "break signal rommon 브레이크", icon: "Zap", note: "시리얼·Telnet" }),
  // Session tree
  { id: "tree.connect", label: "연결", scope: "tree", keys: ["Enter"] },
  { id: "tree.edit", label: "편집", scope: "tree", keys: ["F2"] },
  { id: "tree.delete", label: "삭제", scope: "tree", keys: ["Delete"] },
  { id: "tree.selectAll", label: "모두 선택", scope: "tree", keys: ["Ctrl+A"] },
  { id: "tree.copy", label: "세션 복사", scope: "tree", keys: ["Ctrl+C"] },
  { id: "tree.copyAddress", label: "주소 복사", scope: "tree", keys: ["Ctrl+Shift+C"] },
  { id: "tree.paste", label: "세션 붙여넣기", scope: "tree", keys: ["Ctrl+V"] },
  { id: "tree.moveUp", label: "세션을 위로 옮기기", scope: "tree", keys: ["Alt+Up"] },
  { id: "tree.moveDown", label: "세션을 아래로 옮기기", scope: "tree", keys: ["Alt+Down"] },
  // File browser
  { id: "files.refresh", label: "새로 고침", scope: "files", keys: ["F5"] },
  { id: "files.open", label: "열기", scope: "files", keys: ["Enter"] },
  { id: "files.parent", label: "상위 폴더", scope: "files", keys: ["Backspace"] },
  { id: "files.back", label: "이전 폴더로", scope: "files", keys: ["Alt+Left"] },
  { id: "files.forward", label: "다음 폴더로", scope: "files", keys: ["Alt+Right"] },
  { id: "files.rename", label: "이름 바꾸기", scope: "files", keys: ["F2"] },
  { id: "files.delete", label: "삭제", scope: "files", keys: ["Delete"] },
  { id: "files.selectAll", label: "모두 선택", scope: "files", keys: ["Ctrl+A"] },
];

/** Keys that work everywhere and cannot be changed, listed for reference. */
export const FIXED: { keys: string; label: string }[] = [
  { keys: "Esc", label: "대화 상자·메뉴 닫기, 찾기 막대 닫기" },
  { keys: "Enter", label: "대화 상자의 기본 버튼" },
  { keys: "↑ ↓", label: "세션 트리에서 이동 (Shift와 함께: 여러 개 선택)" },
  { keys: "Ctrl+휠", label: "터미널 글자 크기" },
  { keys: "Shift+Enter", label: "터미널 찾기 막대에서 이전 결과" },
];

/** A snippet or macro can be given a shortcut too (terminal scope). */
export const SNIPPET_PREFIX = "snippet:";
export function snippetAction(s: Snippet): ActionDef {
  return { id: SNIPPET_PREFIX + s.id, label: s.name, scope: "terminal", keys: [], note: s.macro ? "매크로 재생" : "스니펫 보내기", userLabel: !s.group };
}

/** Every action, the snippets included. */
export function allActions(): ActionDef[] {
  return [...ACTIONS, ...state.snippets.map(snippetAction)];
}

const byId = (id: string) => allActions().find((a) => a.id === id);

// ---- key chords -----------------------------------------------------------------------

const NAMED: Record<string, string> = {
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Space: "Space", Enter: "Enter", NumpadEnter: "Enter", Tab: "Tab", Escape: "Esc", Backspace: "Backspace",
  Delete: "Delete", Insert: "Insert", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
  Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`",
  NumpadAdd: "Num+", NumpadSubtract: "Num-", NumpadMultiply: "Num*", NumpadDivide: "Num/", NumpadDecimal: "Num.",
  Pause: "Pause", ContextMenu: "Menu",
};

/** The key part of a chord, from the physical key; null for a modifier alone. */
function keyName(e: KeyboardEvent): string | null {
  const c = e.code;
  if (/^Key[A-Z]$/.test(c)) return c.slice(3);
  if (/^Digit\d$/.test(c)) return c.slice(5);
  if (/^Numpad\d$/.test(c)) return "Num" + c.slice(6);
  if (/^F\d{1,2}$/.test(c)) return c;
  if (NAMED[c]) return NAMED[c];
  // Synthetic events (and some remote-desktop tools) carry no code.
  const k = e.key;
  if (!c && k.length === 1) return /[a-z]/i.test(k) ? k.toUpperCase() : k;
  if (!c && /^(F\d{1,2}|Tab|Enter|Escape|Backspace|Delete|Home|End|PageUp|PageDown|Insert)$/.test(k)) return k === "Escape" ? "Esc" : k;
  if (!c && k.startsWith("Arrow")) return k.slice(5);
  return null;
}

/** "Ctrl+Alt+Shift+K" for a key event, or null when only a modifier is down. */
export function chordOf(e: KeyboardEvent): string | null {
  const key = keyName(e);
  if (!key) return null;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", key].filter(Boolean).join("+");
}

/** Same chord written another way ("shift+ctrl+n" -> "Ctrl+Shift+N"). */
export function normalizeChord(chord: string): string {
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  let key = parts[parts.length - 1] ?? "";
  if (key.length === 1) key = key.toUpperCase();
  return [mods.has("ctrl") && "Ctrl", mods.has("alt") && "Alt", mods.has("shift") && "Shift", key].filter(Boolean).join("+");
}

/** A chord that would type a character (no Ctrl/Alt): fine for the tree and
 * the file list, never for the whole app or a terminal. */
export function typesText(chord: string): boolean {
  const parts = chord.split("+");
  const key = parts[parts.length - 1];
  const hasCtrlAlt = parts.includes("Ctrl") || parts.includes("Alt");
  const printable = key.length === 1 || key === "Space" || /^Num[\d+\-*/.]$/.test(key) || ["Enter", "Tab", "Backspace", "Delete", "Esc"].includes(key);
  return !hasCtrlAlt && printable && !/^F\d/.test(key);
}

// ---- bindings ---------------------------------------------------------------------------

/** The keys an action has now (the user's, else the defaults). */
export function bindings(id: string): string[] {
  const own = state.settings.keybindings?.[id];
  if (own) return own;
  return byId(id)?.keys ?? [];
}

/** The key an action is bound to now, for a menu hint ("" when it has none):
 * a hint written into the menu would go stale once the user changes it. */
export const keyHint = (id: string) => bindings(id)[0] ?? "";

/** A button's tooltip with the key of its action now: "새 세션 (Ctrl+Shift+N)". */
export function withKey(label: string, id: string): string {
  const key = keyHint(id);
  return key ? `${label} (${key})` : label;
}

/** Chord → action per scope, and the chords a terminal hands to the app.
 * Every keydown looks a chord up, so it is built once from the bindings and
 * dropped when the settings (keybindings) or the snippets change. */
interface ChordIndex {
  byScope: Map<Scope, Map<string, string>>;
  appKeys: Set<string>;
}
let index: ChordIndex | null = null;
subscribe("settings", () => (index = null));
subscribe("snippets", () => (index = null));

function chordIndex(): ChordIndex {
  if (index) return index;
  const byScope = new Map<Scope, Map<string, string>>();
  const appKeys = new Set<string>();
  const own = state.settings.keybindings ?? {};
  for (const a of allActions()) {
    let chords = byScope.get(a.scope);
    if (!chords) byScope.set(a.scope, (chords = new Map()));
    // bindings(a.id) without looking the action up again.
    for (const chord of own[a.id] ?? a.keys) {
      // The first action in list order keeps a chord, as before.
      if (!chords.has(chord)) chords.set(chord, a.id);
      if (a.scope === "global" && !a.terminalKeeps) appKeys.add(chord);
    }
  }
  return (index = { byScope, appKeys });
}

/** First action of `scope` bound to this event's keys. */
export function actionFor(e: KeyboardEvent, scope: Scope): string | null {
  const chord = chordOf(e);
  if (!chord) return null;
  return chordIndex().byScope.get(scope)?.get(chord) ?? null;
}

/** A terminal passes these keys on to the app instead of the remote program. */
export function appTakesInTerminal(e: KeyboardEvent): boolean {
  const chord = chordOf(e);
  if (!chord) return false;
  return chordIndex().appKeys.has(chord);
}

/** Actions that would also react to `chord` if `id` had it: the same scope,
 * or the whole app (which applies everywhere). */
export function conflicts(id: string, chord: string): ActionDef[] {
  const self = byId(id);
  if (!self) return [];
  return allActions().filter(
    (a) => a.id !== id && (a.scope === self.scope || a.scope === "global" || self.scope === "global") && bindings(a.id).includes(chord),
  );
}

/** For display: "Ctrl+Shift+N" with keycaps. */
export function chordHtml(chord: string, kbd: (k: string) => string): string {
  return chord.split("+").map(kbd).join("+");
}
