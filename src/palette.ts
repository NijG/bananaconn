// Command palette (Ctrl+K): type to find and run any app command or open any
// saved session, so nothing depends on remembering where a button is. It reads
// the action list and sessions; the caller runs the chosen action or session.

import { icon } from "./icons";
import { endpoint, parseTarget, PROTOCOLS, sessionDefaultsFor, sessionSearchText, type Session } from "./model";
import { ACTIONS, bindings, SNIPPET_PREFIX } from "./keymap";
import { state, updateSettings, type Snippet } from "./store";
import { TERM_THEMES } from "./themes";
import { deviceAlert, deviceAlertAt } from "./deviceAlerts";
import { esc, markTerms, matchesTerms, searchTerms, toast } from "./ui";
import { language, LANGUAGES, tr, userText } from "./i18n";
import { otherKeyboard } from "./hangulKeys";
import { parseSubnetInput, subnetMatcher } from "./ipLinks";

/** The network tools a typed command starts. */
type NetCommandTool = "ping" | "trace" | "dns";
/** Commands as typed at a Windows or Unix prompt, and the tool each is. */
const NET_COMMANDS = new Map<string, NetCommandTool>([["ping", "ping"], ["tracert", "trace"], ["traceroute", "trace"], ["nslookup", "dns"], ["dig", "dns"]]);
/** The network tools' own tabs, each found by its name and the words for it
 * ("dns", "경로", "port"…): the tool command alone opens at Ping. */
type NetTab = "trace" | "ports" | "dns" | "sweep";
const NET_TABS: [NetTab, string, string, string][] = [
  ["trace", "경로 추적", "Waypoints", "traceroute tracert route hop 경로 추적 라우트"],
  ["ports", "포트 확인", "Unplug", "port tcp 포트 열림 열렸 확인 telnet"],
  ["dns", "DNS 조회", "Globe", "dns nslookup dig 도메인 조회 이름"],
  ["sweep", "IP 스캔", "Radar", "ip scan sweep 스캔 살아 있는 주소 찾기"],
];

interface Item {
  label: string;
  sub: string;
  icon: string;
  keys: string[];
  hay: string;
  run: () => void;
  /** A session's or tab's address: found by a subnet typed too ("10.0.0.0/24"). */
  host?: string;
  /** A saved session: its protocol written out on the colour badge of the session list. */
  badge?: { text: string; color: string };
  /** Listed only for a search, not before anything is typed. */
  searchedOnly?: boolean;
  /** The heading it is listed under ("세션", "명령"…), translated. */
  group: string;
}

/** Sessions listed before anything is typed: the most recent ones, so the
 * commands after them are in sight with hundreds saved (the rest are found by
 * typing). */
const RECENT = 10;

/** Open the palette. Only one at a time. */
export function openCommandPalette(opts: {
  runAction: (id: string) => void;
  openSession: (s: Session) => void;
  /** Open tabs to switch to (the shown one left out), in tab-bar order. */
  tabs?: { id: string; title: string; endpoint: string; session: Session }[];
  showTab?: (id: string) => void;
  /** Sessions of recently closed tabs, newest first, to open again. */
  closed?: Session[];
  reopen?: (s: Session) => void;
  /** An address typed into the palette: a new session for it (the editor
   * opens filled in; nothing connects before it is saved), its network tools. */
  newSession?: (defaults: Partial<Session>) => void;
  /** The same address connected to at once, as the quick connect bar does
   * (nothing saved; the bar remembers it as typed). */
  connectNow?: (defaults: Partial<Session>) => void;
  /** `run`: that tool started on it at once ("ping 10.0.0.1" typed as a command). */
  netTools?: (host: string, run?: { tool: NetCommandTool; continuous: boolean }) => void;
  /** A subnet typed into the palette ("10.0.0.0/24"): the network tools'
   * IP scan or subnet calculator with it filled in (a scan runs with its own button). */
  subnetTools?: (ip: string, prefix: number, tool: "sweep" | "subnet") => void;
  /** A network tool's tab opened (nothing run), found by its name. */
  netTab?: (tool: NetTab) => void;
  /** The tab in front takes snippets (a terminal): searched snippets and
   * macros are sent to it, `tab` named on each. */
  snippets?: { tab: string; send: (s: Snippet) => void };
  /** The terminal in front: its own commands (keymap.ts, terminal scope)
   * that apply there, found by a search, `tab` named on each. `run` is false
   * when the command does not apply now. */
  terminal?: { tab: string; actions: string[]; run: (id: string) => boolean };
  /** The words typed, looked for among the settings (the palette lists no
   * setting by its name: "글꼴", "자동 잠금"…). */
  searchSettings?: (query: string) => void;
}): void {
  if (document.querySelector(".cmdk-backdrop")) return;

  // Sessions first (most recently used), then the app-wide commands. Per-tab
  // "go to tab N" entries are left out — they would only clutter the list.
  const items: Item[] = [];
  // Tabs already open first: picking one switches to it instead of opening the
  // same device a second time.
  for (const t of opts.tabs ?? []) {
    const info = PROTOCOLS[t.session.protocol];
    items.push({
      label: t.title,
      sub: `${tr("열린 탭")} · ${info.label} · ${t.endpoint}`,
      icon: "AppWindow",
      keys: [],
      // "탭" / "tab" (the word in the screen language) lists the open tabs.
      hay: `${t.title} ${t.endpoint} ${sessionSearchText(t.session)} 열린 탭 ${tr("열린 탭")}`.toLowerCase(),
      run: () => opts.showTab?.(t.id),
      host: t.session.host,
      group: tr("지금 열린 탭"),
    });
  }
  for (const s of opts.closed ?? []) {
    const info = PROTOCOLS[s.protocol];
    const ep = endpoint(s);
    items.push({
      label: s.name || s.host,
      sub: `${tr("닫은 탭")} · ${info.label} · ${ep}`,
      icon: "RotateCcw",
      keys: [],
      hay: `${sessionSearchText(s)} 닫은 탭 ${tr("닫은 탭")}`.toLowerCase(),
      run: () => opts.reopen?.(s),
      host: s.host,
      group: tr("최근에 닫은 탭"),
    });
  }
  const sessionsWord = tr("세션");
  // Devices needing attention (deviceAlerts.ts) first, then pinned sessions (the
  // home screen's), then by last use.
  // The newest mark first (an unmarked session's time is 0).
  for (const s of [...state.sessions].sort((a, b) => deviceAlertAt(b.host) - deviceAlertAt(a.host) || Number(!!b.pinned) - Number(!!a.pinned) || (b.lastUsed ?? 0) - (a.lastUsed ?? 0))) {
    const info = PROTOCOLS[s.protocol];
    const ep = endpoint(s);
    const alert = deviceAlert(s.host);
    // Session names are the user's own data — never run them through translation.
    // The alert is app text: translated here (the list is skipped on screen).
    items.push({
      label: s.name || s.host,
      sub: alert ? `${tr(alert)} · ${info.label} · ${ep}` : `${info.label} · ${ep}`,
      icon: alert ? "TriangleAlert" : info.icon,
      badge: alert ? undefined : { text: info.badge, color: info.color },
      keys: [],
      hay: sessionSearchText(s),
      run: () => opts.openSession(s),
      host: s.host,
      group: sessionsWord,
    });
  }
  const commandsWord = tr("앱 명령");
  for (const a of ACTIONS) {
    if (a.scope !== "global" || a.id === "app.commandPalette" || /^tab\.go\d/.test(a.id)) continue;
    // Command labels are app strings — translate them (the list is i18n-skipped).
    const label = tr(a.label);
    // Listed under "앱 명령": a line under it only when it says more.
    const sub = a.note ? tr(a.note) : "";
    items.push({ label, sub, icon: a.icon ?? "Zap", keys: bindings(a.id), hay: `${label} ${a.label} ${a.note ?? ""} ${a.words ?? ""} 명령 ${tr("명령")} ${commandsWord}`.toLowerCase(), run: () => opts.runAction(a.id), group: commandsWord });
  }
  // The terminal in front: its commands (output to a file, compare runs, the
  // timer, text size…), otherwise only in its menus and keys; only when
  // searched for, so the list shown before typing stays as it is.
  if (opts.terminal) {
    const { tab, actions, run } = opts.terminal;
    const group = tr("이 터미널");
    for (const id of actions) {
      const a = ACTIONS.find((x) => x.id === id);
      if (!a) continue;
      const label = tr(a.label);
      items.push({
        label,
        sub: [a.note ? tr(a.note) : "", tab].filter(Boolean).join(" · "),
        icon: a.icon ?? "SquareTerminal",
        keys: bindings(a.id),
        hay: `${label} ${a.label} ${a.note ?? ""} ${a.note ? tr(a.note) : ""} ${a.words ?? ""} 터미널 ${tr("터미널")} ${group}`.toLowerCase(),
        run: () => {
          if (!run(id)) toast("지금은 쓸 수 없는 명령입니다", "info", 2500);
        },
        searchedOnly: true,
        group,
      });
    }
  }
  // Snippets and macros for the terminal in front, found by name or group
  // ("스니펫", "snippet" lists them all); only when searched for. Their
  // commands are not searched: an address typed would match half of them.
  if (opts.snippets) {
    const { tab, send } = opts.snippets;
    for (const s of state.snippets) {
      // The built-in library's names are translated; the user's own are not (as in the snippet menu).
      const name = s.group ? tr(s.name) : s.name;
      const kind = tr(s.macro ? "매크로 재생" : "스니펫 보내기");
      items.push({
        label: name,
        sub: [kind, s.group ? tr(s.group) : "", tab].filter(Boolean).join(" · "),
        icon: s.macro ? "Circle" : s.run ? "Play" : "ClipboardType",
        keys: bindings(SNIPPET_PREFIX + s.id),
        hay: `${name} ${s.name} ${s.group ?? ""} ${s.group ? tr(s.group) : ""} 스니펫 매크로 snippet macro ${kind}`.toLowerCase(),
        run: () => send(s),
        searchedOnly: true,
        group: tr(s.macro ? "매크로" : "스니펫"),
      });
    }
  }
  // The terminal color themes, each applied at once ("테마", "theme",
  // "banana"…), the one in use marked; only when searched for, so the list
  // shown before typing stays the sessions and commands.
  const themeWord = tr("터미널 테마");
  for (const [key, t] of Object.entries(TERM_THEMES)) {
    const current = state.settings.terminalTheme === key;
    items.push({
      label: `${themeWord}: ${tr(t.label)}`,
      sub: current ? tr("지금 쓰는 테마") : "",
      icon: current ? "Check" : "Palette",
      keys: [],
      hay: `${themeWord} 터미널 테마 terminal theme ${t.label} ${tr(t.label)} ${key}`.toLowerCase(),
      run: () => updateSettings({ terminalTheme: key }),
      searchedOnly: true,
      group: themeWord,
    });
  }
  // The screen languages, each named in itself and applied at once: someone
  // who finds the app in a language they do not read types "English",
  // "language", "日本語"… Only when searched for, the one shown marked.
  const langWord = tr("화면 언어");
  for (const [code, name] of LANGUAGES) {
    const current = language() === code;
    items.push({
      label: `${langWord}: ${name}`,
      sub: current ? tr("지금 쓰는 언어") : "",
      icon: current ? "Check" : "Globe",
      keys: [],
      hay: `${langWord} 화면 언어 language langue sprache idioma 言語 语言 語言 ngôn ngữ ${name} ${code}`.toLowerCase(),
      run: () => updateSettings({ uiLanguage: code }),
      searchedOnly: true,
      group: langWord,
    });
  }

  // Each network tool by its name, its tab opened: "dns" or "경로 추적"
  // finds the tool itself, not only the window opening at Ping. Only when searched for.
  if (opts.netTab) {
    const netWord = tr("네트워크 도구");
    for (const [tool, label, icon, words] of NET_TABS)
      items.push({
        label: `${netWord}: ${tr(label)}`,
        sub: "",
        icon,
        keys: [],
        hay: `${netWord} 네트워크 도구 network tools ${label} ${tr(label)} ${words}`.toLowerCase(),
        run: () => opts.netTab!(tool),
        searchedOnly: true,
        group: netWord,
      });
  }

  const root = document.createElement("div");
  root.className = "cmdk-backdrop";
  root.innerHTML = `<div class="cmdk" role="dialog" aria-modal="true">
      <div class="cmdk-input">${icon("Search", 16)}<input type="text" placeholder="${esc(tr("명령 또는 세션 검색…"))}" spellcheck="false" autocomplete="off" /></div>
      <div class="cmdk-list" data-i18n-skip></div>
      <div class="cmdk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> 고르기</span><span><kbd>Enter</kbd> 실행</span><span><kbd>Esc</kbd> 닫기</span></div>
    </div>`;
  document.body.appendChild(root);
  const input = root.querySelector<HTMLInputElement>("input")!;
  const list = root.querySelector<HTMLElement>(".cmdk-list")!;

  let shown: Item[] = [];
  let sel = 0;

  /** What can be done with the query when it is an address ("10.0.0.9",
   * "root@sw1:22"), after what it matched: one not saved yet starts a session. */
  const forAddress = (q: string): Item[] => {
    const target = /[.@:]/.test(q) ? parseTarget(q) : null;
    if (!target?.host) return [];
    // A session only for what this app opens ("https://host" is none); the
    // network tools for any host (a web server answering ping or not).
    const defaults = sessionDefaultsFor(q);
    const host = target.host;
    // With its protocol: ":23" or "telnet://" makes it Telnet, not SSH.
    const group = tr("입력한 주소로");
    const shown = defaults && `${PROTOCOLS[defaults.protocol ?? "ssh"].label} · ${endpoint({ protocol: defaults.protocol ?? "ssh", host, port: defaults.port ?? null, username: defaults.username ?? "" })}`;
    return [
      ...(opts.newSession && defaults && shown ? [{ label: tr("이 주소로 새 세션 만들기…"), sub: shown, icon: "Plus", keys: [], hay: "", run: () => opts.newSession!(defaults), group }] : []),
      // After it: Enter still opens the editor (nothing connects unasked).
      ...(opts.connectNow && defaults && shown ? [{ label: tr("바로 연결 (저장하지 않음)"), sub: shown, icon: "Zap", keys: [], hay: "", run: () => opts.connectNow!(defaults), group }] : []),
      ...(opts.netTools ? [{ label: tr("네트워크 도구"), sub: host, icon: "Activity", keys: [], hay: "", run: () => opts.netTools!(host), group }] : []),
    ];
  };

  /** A network command typed as at a prompt ("ping 10.0.0.1", "tracert sw1",
   * "nslookup example.com"): that tool, started on the host. "-t" pings until stopped. */
  const forCommand = (q: string): Item[] => {
    const m = /^(\S+)\s+(.+)$/.exec(q);
    const tool = m ? NET_COMMANDS.get(m[1].toLowerCase()) : undefined;
    if (!m || !tool || !opts.netTools) return [];
    const args = m[2].split(/\s+/);
    const continuous = tool === "ping" && args.some((a) => /^[-/]t$/i.test(a));
    // The host: the first word not a switch ("-n 4" takes the 4 as a count, not a host;
    // dig's "@server" and "+short" are not it either).
    const words = args.filter((a, i) => !/^[-/+@]/.test(a) && !(i > 0 && /^[-/]/.test(args[i - 1]) && /^\d+$/.test(a)));
    const host = words[0]?.replace(/^\[(.*)\]$/, "$1");
    if (!host || !/^[\w.:%-]+$/.test(host)) return [];
    const label = tool === "trace" ? tr("경로 추적") : tool === "dns" ? tr("DNS 조회") : continuous ? tr("Ping 계속 보내기") : tr("Ping 보내기");
    const run = { tool, continuous };
    return [{ label, sub: host, icon: tool === "trace" ? "Waypoints" : tool === "dns" ? "Globe" : "Activity", keys: [], hay: "", run: () => opts.netTools!(host, run), group: tr("입력한 명령으로") }];
  };

  /** What can be done with the query when it is a subnet: scan it (what the
   * scan takes, /22 to /32) or work it out. */
  const forSubnet = (q: string): Item[] => {
    const s = parseSubnetInput(q);
    if (!s || s.prefix === null || !opts.subnetTools) return [];
    const { ip, prefix } = s;
    const sub = `${ip}/${prefix}`;
    const group = tr("입력한 서브넷으로");
    return [
      ...(prefix >= 22 ? [{ label: tr("이 서브넷 스캔…"), sub, icon: "Radar", keys: [], hay: "", run: () => opts.subnetTools!(ip, prefix, "sweep"), group }] : []),
      { label: tr("서브넷 계산"), sub, icon: "Network", keys: [], hay: "", run: () => opts.subnetTools!(ip, prefix, "subnet"), group },
    ];
  };

  /** How many sessions and commands the query matched (not counting what
   * is offered for it: an address's new session, the settings search). */
  let hits = 0;
  /** What was searched instead of the typed text: the same keys with 한/영 the other way. */
  let switched: string | null = null;
  const matches = (q: string): Item[] => {
    hits = 0;
    switched = null;
    if (!q) {
      let n = 0;
      return items.filter((it) => !it.searchedOnly && (it.group !== sessionsWord || n++ < RECENT));
    }
    const terms = searchTerms(q);
    // A subnet ("10.0.0.0/24") also finds what is in it, as the session list's search does.
    const inSubnet = subnetMatcher(q);
    const command = forCommand(q);
    const typed = command.length ? command : [...forAddress(q), ...forSubnet(q)];
    let found = items.filter((it) => matchesTerms(it.hay, terms) || (inSubnet !== null && it.host !== undefined && inSubnet(it.host))).slice(0, 50);
    // Nothing for "ㅈ듀" or "tjfwjd": "web" or "설정" typed with 한/영 the other way.
    const other = found.length ? null : otherKeyboard(q);
    if (other) {
      const otherTerms = searchTerms(other);
      const again = items.filter((it) => matchesTerms(it.hay, otherTerms)).slice(0, 50);
      if (again.length) {
        found = again;
        switched = other;
      }
    }
    hits = found.length;
    return [
      ...found,
      ...typed,
      // Last, for words (not an address): the same words among the settings.
      ...(!typed.length && opts.searchSettings ? [{ label: tr("설정에서 찾기"), sub: switched ?? q, icon: "Settings", keys: [], hay: "", run: () => opts.searchSettings!(switched ?? q), group: tr("설정") }] : []),
    ];
  };

  // Over the sessions before anything is typed, when not all are listed.
  const moreSessions = state.sessions.length > RECENT ? tr(`최근 ${RECENT}개 · 전체 ${state.sessions.length}개는 이름이나 주소를 입력해 찾기`) : "";

  const render = () => {
    const q = input.value.trim();
    shown = matches(q);
    const terms = searchTerms(switched ?? q);
    if (sel >= shown.length) sel = Math.max(0, shown.length - 1);
    // A heading where the kind changes: sessions, commands… told apart at a glance.
    const head = (it: Item, i: number) =>
      i > 0 && shown[i - 1].group === it.group
        ? ""
        : `<div class="cmdk-group">${esc(it.group)}${!q && it.group === sessionsWord && moreSessions ? `<small>${esc(moreSessions)}</small>` : ""}</div>`;
    // Only offers for what was typed: said first that nothing saved matched.
    const none =
      q && !hits && shown.length
        ? `<div class="cmdk-empty cmdk-none">${esc(tr("일치하는 세션이나 명령이 없습니다"))}</div>`
        : switched
          ? `<div class="cmdk-empty cmdk-none cmdk-switched">${icon("Keyboard", 14)}${esc(tr(`한/영 키가 바뀐 채 입력된 것 같아 바꿔서 찾았습니다: ${userText(switched)}`))}</div>`
          : "";
    list.innerHTML = shown.length
      ? none + shown
          .map(
            (it, i) =>
              `${head(it, i)}<div class="cmdk-item${i === sel ? " sel" : ""}" data-i="${i}">${it.badge ? `<span class="proto-tag" style="--proto:${it.badge.color}">${it.badge.text}</span>` : icon(it.icon, 15)}
                <span class="cmdk-text"><b>${markTerms(it.label, terms)}</b>${it.sub ? `<small>${markTerms(it.sub, terms)}</small>` : ""}</span>
                ${it.keys.length ? `<span class="cmdk-keys">${it.keys[0].split("+").map((k) => `<kbd>${esc(k)}</kbd>`).join("+")}</span>` : ""}</div>`,
          )
          .join("")
      : `<div class="cmdk-empty">${esc(tr("결과 없음"))}</div>`;
    list.querySelector(".cmdk-item.sel")?.scrollIntoView({ block: "nearest" });
  };

  // Move the highlight without rebuilding the list (a full re-render on every
  // arrow press / mousemove would flicker and re-run layout for 50 rows).
  const moveSel = (i: number) => {
    if (!shown.length) return;
    sel = ((i % shown.length) + shown.length) % shown.length;
    const rows = list.querySelectorAll<HTMLElement>(".cmdk-item");
    rows.forEach((el, j) => el.classList.toggle("sel", j === sel));
    rows[sel]?.scrollIntoView({ block: "nearest" });
    // The first of its kind: its heading in sight too (going up to it).
    const before = rows[sel]?.previousElementSibling;
    if (before?.classList.contains("cmdk-group")) before.scrollIntoView({ block: "nearest" });
  };

  const close = () => {
    root.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const choose = (i: number) => {
    const it = shown[i];
    if (!it) return;
    close();
    it.run();
  };

  // Capture so navigation keys never reach the page behind the palette.
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      moveSel(sel + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveSel(sel - 1);
    } else if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      choose(sel);
    }
  };
  document.addEventListener("keydown", onKey, true);
  input.addEventListener("input", () => {
    sel = 0;
    render();
  });
  list.addEventListener("click", (e) => {
    const i = (e.target as HTMLElement).closest<HTMLElement>("[data-i]")?.dataset.i;
    if (i !== undefined) choose(+i);
  });
  list.addEventListener("mousemove", (e) => {
    const i = (e.target as HTMLElement).closest<HTMLElement>("[data-i]")?.dataset.i;
    if (i !== undefined && +i !== sel) moveSel(+i);
  });
  root.addEventListener("mousedown", (e) => {
    if (e.target === root) close();
  });

  render();
  input.focus();
}
