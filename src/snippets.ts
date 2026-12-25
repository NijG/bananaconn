// Command snippets: saved commands sent to a terminal with one click.

import { icon } from "./icons";
import { saveSnippets, state, type Snippet } from "./store";
import { groupForKind } from "./snippetLibrary";
import { confirmDialog, confirmDiscard, contextMenu, enterSubmits, esc, formValues, listKeys, markTerms, matchesTerms, modal, promptDialog, searchTerms, toast, type MenuItem } from "./ui";
import { tr, userText } from "./i18n";
import { onSwitchedSearch, switchedSearchButton } from "./switchedSearch";
import { fillSnippetVars, snippetVars } from "./snippetVars";

/** Recorded keystrokes made readable: Enter ⏎, Tab ⇥, Esc ␛, other controls ^X. */
export function showKeys(data: string): string {
  return [...data]
    .map((c) => {
      const code = c.charCodeAt(0);
      if (c === "\r") return "⏎\n";
      if (c === "\t") return "⇥";
      if (code === 27) return "␛";
      if (code === 127) return "⌫";
      if (code < 32) return `^${String.fromCharCode(code + 64)}`;
      return c;
    })
    .join("");
}

/** The values last typed for each snippet's {{?name}}, offered the next time
 * it is sent (while the app runs; not saved). */
const lastValues = new Map<string, string>();

/** Whether sending `s` asks for values first ({{?name}} in its text; never a macro). */
export function asksValues(s: Snippet): boolean {
  return !s.macro && snippetVars(s.text).length > 0;
}

/** Ask for the values of `s`'s {{?name}}s and give its text with them filled
 * in; null when cancelled. Each value starts as the one typed last time, else
 * the default written in the snippet. One without a default must be given.
 * `suggest`: values to offer for a {{?name}} as it is typed (the caller's: a
 * terminal offers the interfaces or the addresses its output shows). */
export function askSnippetValues(s: Snippet, suggest?: (name: string, text: string) => string[]): Promise<string | null> {
  const vars = snippetVars(s.text);
  const key = (name: string) => `${s.id}\n${name}`;
  const lists = vars.map((v) => (suggest?.(v.name, s.text) ?? []).slice(0, 50));
  const listId = (i: number) => `snippet-var-list-${i}`;
  return new Promise((resolve) => {
    let result: string | null = null;
    const m = modal({
      title: "스니펫 값 입력",
      icon: "Braces",
      width: 520,
      body: `<form class="form snippet-vars" autocomplete="off" novalidate>
          <p class="muted small"${s.group ? "" : " data-i18n-skip"}>${esc(s.name)}</p>
          ${vars
            .map(
              (v, i) => `<label class="field"><span data-i18n-skip>${esc(v.name)}</span>
                <input name="v${i}" value="${esc(lastValues.get(key(v.name)) ?? v.value)}" spellcheck="false" autocomplete="off"${lists[i].length ? ` list="${listId(i)}"` : ""}/>${
                  lists[i].length ? `<datalist id="${listId(i)}">${lists[i].map((x) => `<option value="${esc(x)}"></option>`).join("")}</datalist>` : ""
                }</label>`,
            )
            .join("")}
          <div class="field"><span>보낼 내용</span><pre class="mono snippet-preview" data-i18n-skip></pre></div>
        </form>`,
      footer: `<button class="btn" data-close>취소</button><button class="btn btn-primary" data-ok>${icon("Send", 14)}보내기</button>`,
      onClose: () => resolve(result),
    });
    const form = m.root.querySelector<HTMLFormElement>("form")!;
    const inputs = vars.map((_, i) => form.querySelector<HTMLInputElement>(`[name=v${i}]`)!);
    const ok = m.root.querySelector<HTMLButtonElement>("[data-ok]")!;
    const preview = form.querySelector<HTMLElement>(".snippet-preview")!;
    const values = () => new Map(vars.map((v, i) => [v.name, inputs[i].value]));
    /** The first box still to fill: one without a default, left empty. */
    const missing = () => inputs.find((el, i) => !vars[i].hasDefault && !el.value.trim());
    const update = () => {
      // Exactly what goes out, the Enter added on sending aside; a value
      // still to give shows as its {{?name}}.
      const given = new Map([...values()].filter(([, v], i) => vars[i].hasDefault || v.trim()));
      preview.textContent = fillSnippetVars(s.text, given);
      ok.disabled = !!missing();
    };
    const send = () => {
      const empty = missing();
      if (empty) return void empty.focus();
      const v = values();
      for (const [name, value] of v) lastValues.set(key(name), value);
      result = fillSnippetVars(s.text, v);
      m.close();
    };
    form.addEventListener("input", update);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      send();
    });
    // Enter in any box: to the first one still empty, else send.
    enterSubmits(form, send);
    ok.addEventListener("click", send);
    update();
    // The first box still to fill, else the first one, its text selected to type over.
    setTimeout(() => (missing() ?? inputs[0])?.select(), 40);
  });
}

/** Text selected in a terminal (a command that worked) kept as one of the
 * user's own snippets, after its name is asked (its first line offered).
 * Not run on sending (no Enter), so a prompt selected with it can be taken
 * out first; changed in the manager, which the saved toast opens. */
export async function saveSelectionAsSnippet(selected: string) {
  // Its lines as "\n" (xterm joins a selection's lines with "\r\n" on
  // Windows; sending turns them into Enter either way), then the blanks it
  // carries at its lines' ends (a terminal's cells), and after it.
  const text = selected.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\s+$/, "");
  if (!text.trim()) return;
  const first = text.trim().split("\n")[0];
  const res = await promptDialog({ title: "스니펫으로 저장", label: "스니펫 이름", value: first.length > 40 ? `${first.slice(0, 40)}…` : first, icon: "ClipboardType", confirm: "저장", validate: (v) => (v.trim() ? null : "이름을 입력하세요") });
  const name = res?.value.trim();
  if (!name) return;
  saveSnippets([...state.snippets, { id: crypto.randomUUID(), name, text, run: false }]);
  toast(`스니펫 "${userText(name)}"을(를) 저장했습니다`, "success", 5000, { label: "스니펫 관리", run: () => openSnippetManager() });
}

/** Save a recorded macro. */
export function addMacro(name: string, keys: string) {
  saveSnippets([...state.snippets, { id: crypto.randomUUID(), name, text: keys, run: false, macro: true }]);
}

/** The snippets sent from the menu lately, the latest first (their ids: a
 * library one's is fixed); a convenience of this PC, so not in the backup. */
const RECENT = "bx.snippetRecent";
function recentIds(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(0, 5) : [];
  } catch {
    return [];
  }
}
function noteRecent(id: string) {
  try {
    localStorage.setItem(RECENT, JSON.stringify([id, ...recentIds().filter((x) => x !== id)].slice(0, 5)));
  } catch {
    // Only the menu's shortcut: nothing lost.
  }
}

/** Show the snippet menu at a toolbar button; `send` delivers the text.
 * The user's own snippets come first, then the group for the operating system
 * recognised in this tab (`kind`, devmon.rs); every other group is one click
 * further, so the menu stays short with the whole library loaded.
 * `extra`: the terminal's own sending items, above the manager. */
export function snippetMenu(anchor: HTMLElement, send: (s: Snippet) => Promise<true | void> | void, kind?: string, extra: MenuItem[] = []) {
  const r = anchor.getBoundingClientRect();
  const entry = (s: Snippet): MenuItem => ({
    label: s.name,
    // The built-in library's names are translated; the user's own are not (as in the keymap).
    userLabel: !s.group,
    icon: s.macro ? "Circle" : s.run ? "Play" : "ClipboardType",
    hint: s.macro ? "매크로 재생" : s.text.split("\n")[0].slice(0, 28),
    // The command is the user's (or a device's) text: never translated.
    userHint: !s.macro,
    action: () => {
      // Only what the recent list shows (a group's): one's own five would push
      // those out. Once sent: not one whose values were cancelled, or refused.
      void Promise.resolve(send(s)).then((sent) => {
        if (sent && s.group) noteRecent(s.id);
      });
    },
  });
  const groups = [...new Set(state.snippets.flatMap((s) => (s.group ? [s.group] : [])))];
  const detected = groupForKind(kind);
  const show = (group: string | undefined) => {
    // The ones sent lately that this menu would not show at once (another
    // group's, one level further): first, so a command used again and again
    // is one click away whatever the tab.
    const recent = recentIds()
      .map((id) => state.snippets.find((s) => s.id === id))
      .filter((s): s is Snippet => !!s && !!s.group && s.group !== group)
      .slice(0, 3);
    const items: (MenuItem | "-")[] = recent.length ? [{ label: "최근 사용", icon: "History", heading: true }, ...recent.map(entry), "-"] : [];
    items.push(...state.snippets.filter((s) => !s.group).map(entry));
    if (group) {
      if (items.length) items.push("-");
      items.push({ label: group, icon: "Server", heading: true });
      items.push(...state.snippets.filter((s) => s.group === group).map(entry));
    }
    const others = groups.filter((g) => g !== group);
    // Each opens that group's menu in place of this one.
    const groupItems = () =>
      others.map((g): MenuItem => ({ label: `${g} 스니펫`, icon: "ChevronRight", hint: `${state.snippets.filter((s) => s.group === g).length}개`, action: () => setTimeout(() => show(g)) }));
    if (others.length) {
      items.push("-");
      // A group shown already (this device's): the others behind one item, so
      // the menu's own actions below stay on screen, not under a dozen groups.
      if (group && others.length > 3) {
        items.push({
          label: "다른 장비 스니펫",
          icon: "ChevronRight",
          hint: `${others.length}개`,
          action: () => setTimeout(() => contextMenu(r.left, r.bottom + 4, [{ label: "다른 장비 스니펫", icon: "Server", heading: true }, ...groupItems()])),
        });
      } else items.push(...groupItems());
    }
    items.push("-");
    items.push(...extra);
    items.push({ label: "스니펫 관리…", icon: "Pencil", action: () => openSnippetManager() });
    // One line between parts: with none of one's own, the recent part and the
    // next one would each bring theirs.
    contextMenu(
      r.left,
      r.bottom + 4,
      items.filter((it, i) => it !== "-" || (i > 0 && items[i - 1] !== "-")),
    );
  };
  show(detected && groups.includes(detected) ? detected : undefined);
}

export function openSnippetManager() {
  let list: Snippet[] = state.snippets.map((s) => ({ ...s }));
  let selected = list[0]?.id ?? null;

  const m = modal({
    title: "명령 스니펫",
    icon: "ClipboardType",
    width: 720,
    body: `<div class="vault vault-snips">
        <aside class="vault-list">
          <button class="btn btn-primary btn-block" data-new>${icon("Plus", 14)}새 스니펫</button>
          <input type="search" class="list-search" placeholder="이름·내용 검색" spellcheck="false" autocomplete="off" />
          <div class="vault-items"></div>
        </aside>
        <section class="vault-detail"></section>
      </div>
      <p class="vault-note">${icon("Info", 14)}터미널 툴바의 스니펫 버튼으로 보냅니다. 동시 입력이 켜져 있으면 같은 단계(셸 프롬프트 등)에 있는 다른 터미널 탭에도 갑니다.</p>`,
    footer: `<button class="btn" data-close>닫기</button>`,
    beforeDismiss: () => formValues(detail) === detailShown || confirmDiscard(),
  });
  const listEl = m.root.querySelector<HTMLElement>(".vault-items")!;
  const detail = m.root.querySelector<HTMLElement>(".vault-detail")!;
  /** The edit form's values when its snippet was opened or last saved (see the
   * vault's); `shownFor` names that snippet. */
  let detailShown = "[]";
  let shownFor: string | null = "";
  const search = m.root.querySelector<HTMLInputElement>(".list-search")!;
  /** Search terms: each must appear in the name, text or group. A built-in
   * snippet (one with a group) is shown translated, so its name is searched
   * as shown too ("disk" finds "디스크 사용량" in English); the user's own
   * snippets are never translated. */
  let terms: string[] = [];
  const hay = (s: Snippet) => `${s.name} ${s.group ? tr(s.name) : ""} ${s.text} ${s.group ?? ""}`.toLowerCase();
  const shown = (s: Snippet) => !terms.length || matchesTerms(hay(s), terms);

  /** Created with "새 스니펫" but never saved: not written by other commits. */
  const unsaved = new Set<string>();
  const commit = () => saveSnippets(list.filter((s) => !unsaved.has(s.id)).map((s) => ({ ...s })));

  /** `listOnly`: the search changed: the edit form (and its typing) stays. */
  const render = (listOnly = false) => {
    if (!listOnly) {
      const key = selected;
      queueMicrotask(() => {
        if (key === shownFor) return;
        shownFor = key;
        detailShown = formValues(detail);
      });
    }
    // The user's own snippets first, then one section per operating system.
    const visible = list.filter(shown);
    const groups = [...new Set(visible.flatMap((s) => (s.group ? [s.group] : [])))];
    const item = (s: Snippet) => `<button class="vault-item${s.id === selected ? " on" : ""}" data-id="${esc(s.id)}">
              ${icon(s.macro ? "Circle" : s.run ? "Play" : "ClipboardType", 15)}
              <span data-i18n-skip><b>${
                // The user's own snippets are kept as written; the built-in
                // library (grouped by OS) is app text, translated here (not on
                // screen) so the search's marks do not split it.
                markTerms(s.group ? tr(s.name) : s.name, terms)
              }</b><small class="mono-ellipsis">${markTerms(s.macro ? showKeys(s.text) : s.text.split("\n")[0], terms)}</small></span></button>`;
    const own = visible.filter((s) => !s.group);
    listEl.innerHTML = visible.length
      ? [
          own.length ? `<div class="vault-group">내 스니펫</div>${own.map(item).join("")}` : "",
          ...groups.map((g) => `<div class="vault-group">${esc(g)}</div>${visible.filter((s) => s.group === g).map(item).join("")}`),
        ].join("")
      : list.length
        ? // "tjqj": "서버" typed with 한/영 the other way.
          `<div class="list-none"><p class="muted small">일치하는 스니펫이 없습니다.</p>${switchedSearchButton(search.value, (t) => list.some((s) => matchesTerms(hay(s), t)))}</div>`
        : `<p class="muted small pad">스니펫이 없습니다.</p>`;
    listEl.querySelectorAll<HTMLElement>("[data-id]").forEach((b) =>
      b.addEventListener("click", async () => {
        // The one already open: nothing to switch, the typing stays.
        if (b.dataset.id === selected) return;
        if (formValues(detail) !== detailShown && !(await confirmDiscard("저장하지 않은 내용이 있습니다. 저장하지 않고 다른 항목으로 넘어갈까요?", "저장하지 않고 넘어가기"))) return;
        selected = b.dataset.id!;
        render();
      }),
    );
    if (listOnly) return;
    const s = list.find((x) => x.id === selected);
    if (!s) {
      detail.innerHTML = `<div class="empty-state">${icon("ClipboardType", 30)}<p>왼쪽에서 스니펫을 고르거나 새로 만드세요.</p></div>`;
      return;
    }
    detail.innerHTML = `<form class="form" autocomplete="off">
        <div class="grid-2">
          <label class="field"><span>이름</span><input name="name" value="${esc(s.name)}" /></label>
          <label class="field"><span>OS 분류 (비우면 내 스니펫)</span><input name="group" list="snippet-groups" value="${esc(s.group ?? "")}" placeholder="예: Linux" />
            <datalist id="snippet-groups">${[...new Set(list.flatMap((x) => (x.group ? [x.group] : [])))].map((g) => `<option value="${esc(g)}"></option>`).join("")}</datalist></label>
        </div>
        ${
          s.macro
            ? `<div class="field"><span>기록된 키 입력 (터미널 툴바에서 다시 기록)</span>
                 <pre class="macro-keys mono" data-i18n-skip>${esc(showKeys(s.text))}</pre></div>`
            : `<label class="field"><span>보낼 내용 (여러 줄 가능)</span>
                 <textarea name="text" rows="6" spellcheck="false" class="mono">${esc(s.text)}</textarea></label>
               <p class="muted small">{{?이름}}을 넣으면 보낼 때 값을 묻습니다 (예: show interface {{?인터페이스}}). 기본값은 {{?횟수=5}}처럼 씁니다.</p>
               <label class="check"><input type="checkbox" name="run" ${s.run ? "checked" : ""}/> 보낸 뒤 Enter 로 실행</label>`
        }
        <div class="row end">
          <button type="button" class="btn btn-danger-ghost" data-del>${icon("Trash2", 14)}삭제</button>
          <button type="submit" class="btn btn-primary">${icon("Check", 14)}저장</button>
        </div>
      </form>`;
    const form = detail.querySelector("form")!;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const get = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
      s.group = get("group").value.trim() || undefined;
      if (s.macro) {
        s.name = get("name").value.trim() || s.name;
      } else {
        const text = (form.querySelector("textarea") as HTMLTextAreaElement).value;
        if (!text.trim()) return toast("보낼 내용을 입력하세요", "warn");
        s.name = get("name").value.trim() || text.split("\n")[0].slice(0, 30);
        s.text = text;
        s.run = get("run").checked;
      }
      unsaved.delete(s.id);
      commit();
      shownFor = "";
      render();
      toast("저장했습니다", "success");
    });
    detail.querySelector("[data-del]")!.addEventListener("click", async () => {
      // A never-saved new snippet has nothing to lose; a saved one confirms,
      // since the delete is immediate and cannot be undone.
      if (!unsaved.has(s.id)) {
        const ok = await confirmDialog({
          title: "스니펫 삭제",
          message: `<b data-i18n-skip>${esc(s.name)}</b>을(를) 삭제합니다.`,
          confirm: "삭제",
          danger: true,
        });
        if (!ok) return;
      }
      list = list.filter((x) => x.id !== s.id);
      unsaved.delete(s.id);
      selected = list[0]?.id ?? null;
      commit();
      render();
    });
  };

  listKeys(search, listEl, "[data-id]");
  onSwitchedSearch(listEl, search);
  search.addEventListener("input", () => {
    terms = searchTerms(search.value);
    render(true);
  });
  m.root.querySelector("[data-new]")!.addEventListener("click", async () => {
    if (formValues(detail) !== detailShown && !(await confirmDiscard("저장하지 않은 내용이 있습니다. 저장하지 않고 다른 항목으로 넘어갈까요?", "저장하지 않고 넘어가기"))) return;
    // A new snippet must be visible in the list it is added to.
    search.value = "";
    terms = [];
    const s: Snippet = { id: crypto.randomUUID(), name: "새 스니펫", text: "", run: true };
    unsaved.add(s.id);
    list.push(s);
    selected = s.id;
    render();
    detail.querySelector<HTMLInputElement>("[name=name]")?.select();
  });
  render();
}
