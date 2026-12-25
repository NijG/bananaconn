// Forgetting a server's recorded host key after it changed (a reinstalled
// server): the user confirms, ssh-keygen removes the old lines, and the next
// connection shows the new key's fingerprint for approval. Nothing is trusted
// here, so a key changed by an attacker is still caught at that approval.

import { api, type KnownHost } from "./api";
import { writeClipboard } from "./clipboard";
import { icon } from "./icons";
import { userText } from "./i18n";
import { state } from "./store";
import { confirmDialog, errorText, esc, modal, toast } from "./ui";

/** True when a recorded key was removed (the caller may reconnect). */
export async function forgetHostKey(host: string, port: number, username: string): Promise<boolean> {
  const ok = await confirmDialog({
    title: "저장된 호스트 키 지우기",
    icon: "ShieldAlert",
    message: `<b data-i18n-skip>${esc(host)}</b>의 저장된 호스트 키를 <code>~/.ssh/known_hosts</code>에서 지웁니다.<br><br>
      서버를 다시 설치했거나 키를 바꾼 것이 확실할 때만 지우세요. 다음에 연결할 때 새 키의 지문이 나오면, 서버 관리자가 알려 준 지문과 같은지 확인한 뒤 신뢰하세요.`,
    confirm: "키 지우기",
    danger: true,
    focusCancel: true,
  });
  if (!ok) return false;
  try {
    const removed = await api.knownHostForget(host, port, username);
    if (removed) toast("저장된 호스트 키를 지웠습니다. 다시 연결하면 새 키의 지문을 확인합니다.", "success", 5000);
    else toast(`${userText(host)}의 저장된 호스트 키를 찾지 못했습니다`, "warn");
    return removed;
  } catch (err) {
    toast(errorText(err), "error");
    return false;
  }
}

/** "[db]:2222" → db, 2222; "10.0.0.5" → 10.0.0.5, 22. */
function knownName(name: string): { host: string; port: number } {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(name);
  return m ? { host: m[1], port: Number(m[2]) } : { host: name, port: 22 };
}

/** The servers the user trusted (~/.ssh/known_hosts), with the saved session
 * each belongs to, to find one by address or fingerprint and remove a server
 * reinstalled or gone. A removal asks first, takes only that line's names as
 * written, and the next connection asks to trust the key again. */
export function openKnownHosts() {
  let list: KnownHost[] = [];
  let query = "";
  const m = modal({
    title: "신뢰한 SSH 서버",
    icon: "ShieldCheck",
    width: 720,
    body: `<p class="muted small">처음 연결할 때 지문을 확인하고 신뢰한 서버의 호스트 키입니다. 다시 설치해 키가 바뀌었거나 더는 쓰지 않는 서버는 지울 수 있고, 지운 서버는 다음에 연결할 때 지문을 다시 확인합니다.</p>
      <input type="search" class="kh-filter" spellcheck="false" placeholder="주소·세션 이름·지문으로 찾기" />
      <div class="kh-list"><p class="muted">불러오는 중…</p></div>
      <p class="muted small kh-foot"></p>`,
    footer: `<button class="btn" data-close>닫기</button>`,
  });
  const box = m.root.querySelector<HTMLElement>(".kh-list")!;
  const foot = m.root.querySelector<HTMLElement>(".kh-foot")!;
  const filter = m.root.querySelector<HTMLInputElement>(".kh-filter")!;
  // The saved SSH/SFTP session at each address, looked up once a load.
  let sessionAt = new Map<string, string>();
  const render = () => {
    const shown = list.filter((k) => !k.hashed);
    const hidden = list.length - shown.length;
    const q = query.trim().toLowerCase();
    const rows = shown.filter((k) => !q || `${k.hosts} ${k.fingerprint} ${k.keyType} ${namesOf(k).join(" ")}`.toLowerCase().includes(q));
    if (!list.length) box.innerHTML = `<p class="muted">아직 신뢰한 서버가 없습니다. SSH·SFTP로 처음 연결할 때 지문을 확인하면 여기에 추가됩니다.</p>`;
    else if (!rows.length) box.innerHTML = `<p class="muted">${esc(q ? "찾는 서버가 없습니다" : "이름이 보이는 항목이 없습니다")}</p>`;
    else
      box.innerHTML = `<table class="nettools-table kh-table"><thead><tr><th>주소</th><th>키 종류</th><th>지문 (SHA-256)</th><th></th></tr></thead><tbody>${rows
        .map((k) => {
          const pattern = /[*?!]/.test(k.hosts) || !!k.marker;
          const names = namesOf(k);
          const mark = k.marker === "@cert-authority" ? "인증 기관" : k.marker === "@revoked" ? "폐기됨" : "";
          // Each name on its line, as an address is written elsewhere ("nas.local:2222").
          const hosts = pattern ? [k.hosts] : k.hosts.split(",").map((n) => knownName(n)).map((n) => (n.port === 22 ? n.host : `${n.host}:${n.port}`));
          return `<tr><td>${hosts.map((n) => `<code data-i18n-skip>${esc(n)}</code>`).join("<br>")}${names.length ? `<div class="muted small" data-i18n-skip>${esc(names.join(", "))}</div>` : ""}${mark ? ` <span class="kh-mark">${esc(mark)}</span>` : ""}</td>
            <td class="muted small" data-i18n-skip>${esc(k.keyType)}</td>
            <td>${k.fingerprint ? `<button type="button" class="kh-fp" data-fp="${esc(k.fingerprint)}" title="지문 복사"><code data-i18n-skip>${esc(k.fingerprint.replace(/^SHA256:/, ""))}</code></button>` : `<span class="muted small">읽을 수 없는 키</span>`}</td>
            <td>${
              pattern
                ? `<span class="muted small" title="패턴이나 표시가 붙은 줄은 known_hosts 파일에서 직접 고치세요">직접 편집</span>`
                : `<button type="button" class="btn btn-sm" data-forget="${k.line}">${icon("Trash2", 13)}키 지우기</button>`
            }</td></tr>`;
        })
        .join("")}</tbody></table>`;
    foot.textContent = hidden
      ? `이름이 숨겨진 항목 ${hidden}개는 목록에 나오지 않습니다(HashKnownHosts). 그런 서버의 키가 바뀌면 연결할 때 나오는 창에서 지울 수 있습니다.`
      : "";
  };
  const namesOf = (k: KnownHost) =>
    k.hosts
      .split(",")
      .map((n) => sessionAt.get(n.toLowerCase()))
      .filter((n): n is string => !!n)
      .filter((n, i, all) => all.indexOf(n) === i);
  const load = async () => {
    try {
      list = await api.knownHostsList();
    } catch (err) {
      box.innerHTML = `<p class="danger-text">${esc(errorText(err))}</p>`;
      return;
    }
    sessionAt = new Map();
    for (const s of state.sessions) {
      if (s.protocol !== "ssh" && s.protocol !== "sftp") continue;
      const port = s.port || 22;
      const key = (port === 22 ? s.host : `[${s.host}]:${port}`).toLowerCase();
      if (!sessionAt.has(key)) sessionAt.set(key, s.name || s.host);
    }
    render();
  };
  filter.addEventListener("input", () => {
    query = filter.value;
    render();
  });
  box.addEventListener("click", async (e) => {
    const fp = (e.target as HTMLElement).closest<HTMLElement>("[data-fp]")?.dataset.fp;
    if (fp) {
      await writeClipboard(fp);
      return void toast("지문을 복사했습니다", "success", 1600);
    }
    const line = Number((e.target as HTMLElement).closest<HTMLElement>("[data-forget]")?.dataset.forget);
    const k = list.find((x) => x.line === line);
    if (!k) return;
    const names = k.hosts.split(",").filter(Boolean);
    const shown = names.map((n) => knownName(n)).map((n) => (n.port === 22 ? n.host : `${n.host}:${n.port}`));
    const ok = await confirmDialog({
      title: "저장된 호스트 키 지우기",
      icon: "ShieldAlert",
      message: `<b data-i18n-skip>${esc(shown.join(", "))}</b>의 저장된 호스트 키를 <code>~/.ssh/known_hosts</code>에서 지웁니다.<br><br>
        서버를 다시 설치했거나 키를 바꾼 것이 확실할 때만 지우세요. 다음에 연결할 때 새 키의 지문이 나오면, 서버 관리자가 알려 준 지문과 같은지 확인한 뒤 신뢰하세요.`,
      confirm: "키 지우기",
      danger: true,
      focusCancel: true,
    });
    if (!ok) return;
    try {
      if (await api.knownHostsRemove(names)) toast("저장된 호스트 키를 지웠습니다. 다시 연결하면 새 키의 지문을 확인합니다.", "success", 5000);
      else toast(`${userText(shown.join(", "))}의 저장된 호스트 키를 찾지 못했습니다`, "warn");
    } catch (err) {
      toast(errorText(err), "error");
    }
    await load();
  });
  void load();
  filter.focus();
}
