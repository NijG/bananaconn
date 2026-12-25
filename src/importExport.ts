// Session backup (JSON export/import) and imports from other tools (the
// parsers live in importers.ts; here: reading the files, review and saving).

import { api, pickFolder, pickOpenFile, pickSavePath, type ImportKeyKind } from "./api";
import {
  parseCsv,
  parseMobaXtermIni,
  parseMRemoteNg,
  parsePuttyReg,
  parseRdcMan,
  parseRdpFiles,
  parseSecureCrtFiles,
  parseSecureCrtXml,
  parseSshConfig,
  parseWinScp,
  parseXshellFiles,
  locateSecureCrt,
  secureCrtGlobalKey,
  sshAliasWord,
  SSH_EXPORT_HEADER,
  type ParsedImport,
} from "./importers";
import type { MenuItem } from "./ui";
import { icon } from "./icons";
import { endpoint, isSensitiveOption, normalizeFolder, normalizeJumpHost, normalizeSession, PROTOCOLS, sensitiveOptionKeys, type Protocol, type Session } from "./model";
import { addFolder, allFolders, reloadCredentials, saveSnippets, state, upsertSessions, type Snippet } from "./store";
import { addSavedTunnels, parseTunnel, savedTunnels, type SavedTunnel } from "./tunnels";
import { confirmDialog, errorText, esc, modal, sheetCell, timestamp, toast } from "./ui";

// ---- review & save -----------------------------------------------------------------------

/** What makes two sessions the same one for an import: protocol, host (any
 * case), port, user and name. One already here, or an earlier repeat in the
 * same file, is not added again. A key, so a large import is matched in one
 * pass instead of every pair compared. */
// The name trimmed: imports trim it (importers.add), a restored backup keeps
// it as stored, and " web" and "web" are the same session to the user.
const targetKey = (s: Session) => JSON.stringify([s.protocol, s.host.toLowerCase(), s.port, s.username, s.name.trim()]);

/** Why a key file a source names cannot be used, for the review. */
const KEY_PROBLEMS: Partial<Record<ImportKeyKind, string>> = {
  missing: "키 파일이 없습니다",
  foreign: "OpenSSH 형식이 아닙니다",
  unknown: "OpenSSH 형식이 아닙니다",
  public: "공개 키 파일입니다",
  store: "Windows 인증서 저장소의 키입니다",
};

/** Show what will be imported; resolves after the user saves or cancels. */
/** `tunnels`: SSH tunnels a backup carries; they come along only with the
 * security options (they are port forwards). */
/** `extras`: other things a backup restores (folders, snippets, tunnels)
 * that are missing here; with them the import can be confirmed even when
 * every session already exists. */
async function reviewImport(title: string, parsed: ParsedImport, tunnels = 0, extras = 0): Promise<{ saved: number; keep: boolean; confirmed: boolean }> {
  // Not already saved, and not a repeat within the file itself (a CSV with a
  // row twice): the first of each is kept, the rest count as existing.
  const saved0 = new Map(state.sessions.map((s) => [targetKey(s), s]));
  const seen = new Set(saved0.keys());
  const fresh: Session[] = [];
  // Sessions already here (an earlier import of the same tool) that have no
  // login set: a usable key this import names for them is linked to them too.
  const bare = new Map<string, Session>();
  for (const s of parsed.sessions) {
    const k = targetKey(s);
    if (seen.has(k)) {
      const old = saved0.get(k);
      if (old && !old.credentialId) bare.set(s.id, old);
      continue;
    }
    seen.add(k);
    fresh.push(s);
  }
  const dupes = parsed.sessions.length - fresh.length;
  const freshIds = new Set(fresh.map((s) => s.id));
  const target = new Map<string, Session>([...fresh.map((s) => [s.id, s] as const), ...bare]);
  // Key files named for those sessions, resolved and checked: a usable one is
  // linked as a key credential on save; one that is not is reported, as that
  // session will log in some other way (a password).
  const named = (parsed.keyLinks ?? []).filter((k) => target.has(k.sessionId));
  const raw = [...new Set(named.map((k) => k.keyPath))];
  const checks = raw.length ? await api.importCheckKeys(raw, parsed.configDir ?? null) : [];
  const checked = new Map(raw.map((r, i) => [r, checks[i]]));
  const keyLinks: { session: Session; keyPath: string; carried?: number[] }[] = [];
  /** Sessions whose key the logins cannot use, with that key file (absent for
   * a key kept in the source's own store) and why. */
  const keyProblems: { name: string; reason: string; path?: string }[] = [];
  let lockedPutty = 0;
  // A key file that is not on this PC but that the export itself carries is
  // saved to the .ssh folder on save, then linked.
  const carried = new Map((parsed.keyFiles ?? []).map((f) => [f.keyPath, f.contents]));
  for (const k of named) {
    const c = checked.get(k.keyPath);
    const session = target.get(k.sessionId)!;
    if (c && (c.kind === "openssh" || c.kind === "putty" || c.kind === "putty-encrypted")) {
      keyLinks.push({ session, keyPath: c.path });
      if (c.kind === "putty-encrypted") lockedPutty++;
    } else if (c?.kind === "missing" && carried.has(k.keyPath)) keyLinks.push({ session, keyPath: k.keyPath, carried: carried.get(k.keyPath) });
    else keyProblems.push({ name: session.name, reason: KEY_PROBLEMS[c?.kind ?? "unknown"] ?? "OpenSSH 형식이 아닙니다", path: c?.path ?? k.keyPath });
  }
  for (const n of parsed.keyNotes ?? []) {
    const session = target.get(n.sessionId);
    if (session && freshIds.has(session.id)) keyProblems.push({ name: session.name, reason: n.reason });
  }
  // One line per key file: many sessions often share one (SecureCRT's key for
  // all sessions), and the file is what needs fixing.
  const byFile = new Map<string, typeof keyProblems>();
  for (const p of keyProblems) {
    const k = JSON.stringify([p.path ?? "", p.reason]);
    byFile.set(k, [...(byFile.get(k) ?? []), p]);
  }
  const problemGroups = [...byFile.values()];
  // Linked key files other accounts can read: OpenSSH ignores them until the
  // vault fixes their permissions.
  const openKeys = new Set(named.map((k) => checked.get(k.keyPath)).filter((c) => c?.open).map((c) => c!.path)).size;
  const carriedFiles = new Set(keyLinks.filter((k) => k.carried).map((k) => k.keyPath)).size;
  const linkedFresh = keyLinks.filter((k) => freshIds.has(k.session.id)).length;
  const repairs = new Set(keyLinks.filter((k) => !freshIds.has(k.session.id)).map((k) => k.session)).size;
  const savedPasswords = (parsed.savedPasswords ?? []).filter((id) => freshIds.has(id)).length;
  const routeNotes = (parsed.routeNotes ?? []).filter((n) => freshIds.has(n.sessionId)).map((n) => ({ name: target.get(n.sessionId)!.name, route: n.route }));
  const charsetNotes = (parsed.charsetNotes ?? []).filter((id) => freshIds.has(id)).map((id) => target.get(id)!.name);
  return new Promise((resolve) => {
    const counts = Object.entries(
      fresh.reduce<Record<string, number>>((acc, s) => ((acc[s.protocol] = (acc[s.protocol] ?? 0) + 1), acc), {}),
    );
    let saved = 0;
    let keep = false;
    let confirmed = false;
    const SENSITIVE_TEXT: Record<string, string> = {
      allowInvalidCert: "인증서 오류 무시",
      agentForward: "SSH 에이전트 전달",
      forwards: "포트 포워딩",
      jumpHost: "점프 호스트",
      drives: "내 PC 드라이브를 RDP 서버에 공유",
      logCustom: "로그 파일 위치·자동 기록",
      logPath: "로그 파일 위치·자동 기록",
      logMode: "로그 파일 위치·자동 기록",
      logAuto: "로그 파일 위치·자동 기록",
      logOnConnect: "로그 파일 위치·자동 기록",
      logOnDisconnect: "로그 파일 위치·자동 기록",
      logLinePrefix: "로그 파일 위치·자동 기록",
      proxyLocalCommand: "로컬 프록시 명령 (이 PC에서 명령 실행)",
    };
    // Any other proxy option (host, port, credential...) shares one label.
    const labelOf = (k: string) => SENSITIVE_TEXT[k] ?? (k.startsWith("proxy") ? "프록시 경유 연결" : k);
    const sensitiveOf = (s: Session) => sensitiveOptionKeys(s.options);
    const risky = fresh.filter((s) => sensitiveOf(s).length);
    const rows = fresh
      .slice(0, 200)
      .map((s) => {
        const p = PROTOCOLS[s.protocol];
        const flags = sensitiveOf(s);
        return `<tr><td><span class="proto-chip" style="--proto:${p.color}">${p.label}</span></td>
          <td><span data-i18n-skip>${esc(s.name)}</span>${flags.length ? `<br><small class="warn-text">${icon("ShieldAlert", 12)}<span>${[...new Set(flags.map(labelOf))].map((l) => `<span>${esc(l)}</span>`).join(", ")}</span></small>` : ""}</td>
          <td class="mono" data-i18n-skip>${esc(endpoint(s))}</td><td class="muted" data-i18n-skip>${esc(s.folder || "—")}</td></tr>`;
      })
      .join("");
    const m = modal({
      title,
      icon: "Download",
      width: 760,
      body: `<div class="import-summary">
          <b>${fresh.length}개 세션을 가져옵니다</b> ${counts.map(([p, n]) => `<span class="muted">${PROTOCOLS[p as Protocol].label} ${n}</span>`).join(" · ")}
          ${dupes ? `<br><span class="muted">이미 있는 세션 ${dupes}개는 건너뜁니다.</span>` : ""}
          ${linkedFresh ? `<br><span class="muted">키 파일 ${linkedFresh}개를 자격 증명 보관함에 연결합니다. 비밀번호는 저장하지 않습니다.</span>` : ""}
          ${repairs ? `<br><span class="muted">이미 있는 세션 중 로그인 정보가 없는 ${repairs}개에 키 파일을 연결합니다.</span>` : ""}
          ${carriedFiles ? `<br><span class="muted">이 PC에 없는 키 파일 ${carriedFiles}개는 내보낸 파일에 든 것을 .ssh 폴더에 저장해 씁니다.</span>` : ""}
          ${openKeys ? `<br><span class="import-warn">다른 사용자도 읽을 수 있는 키 파일 ${openKeys}개는 OpenSSH가 쓰지 않으니, 가져온 뒤 자격 증명 보관함에서 권한을 고치세요.</span>` : ""}
          ${lockedPutty ? `<br><span class="muted">암호가 걸린 PuTTY 키를 쓰는 세션 ${lockedPutty}개는 자격 증명 보관함에서 키 암호를 저장해야 연결됩니다.</span>` : ""}
          ${
            // Each name kept as written (data-i18n-skip), each reason a text of its own to translate.
            keyProblems.length
              ? `<br><span class="import-warn">키 파일을 쓸 수 없는 세션 ${keyProblems.length}개:</span>${problemGroups
                  .slice(0, 3)
                  .map((g) => {
                    const { path, reason } = g[0];
                    const names = g.slice(0, 3).map((p) => esc(p.name)).join(", ");
                    return `<br><span class="import-warn import-key">${path ? `<code data-i18n-skip>${esc(path)}</code> ` : ""}(<span>${esc(reason)}</span>): <span data-i18n-skip>${names}</span>${g.length > 3 ? ` <span>외 ${g.length - 3}개 세션</span>` : ""}</span>`;
                  })
                  .join("")}${problemGroups.length > 3 ? " <span class=\"import-warn\">외</span>" : ""}`
              : ""
          }
          ${
            // Each name and route kept as written (data-i18n-skip).
            routeNotes.length
              ? `<br><span class="import-warn">다른 경로(방화벽·다른 세션)를 거쳐 접속하던 세션 ${routeNotes.length}개는 그 경로를 가져올 수 없어 직접 연결합니다:</span> ${routeNotes
                  .slice(0, 3)
                  .map((n) => `<span data-i18n-skip>${esc(n.name)} (${esc(n.route)})</span>`)
                  .join(", ")}${routeNotes.length > 3 ? ` <span>외 ${routeNotes.length - 3}개 세션</span>` : ""}`
              : ""
          }
          ${
            // Each name kept as written (data-i18n-skip).
            charsetNotes.length
              ? `<br><span class="import-warn">원래 프로그램에서 EUC-KR 같은 문자 인코딩을 쓰던 SSH 세션 ${charsetNotes.length}개는 한글이 깨지면 서버의 언어 설정을 UTF-8로 맞추세요(예: export LANG=ko_KR.UTF-8):</span> ${charsetNotes
                  .slice(0, 3)
                  .map((n) => `<span data-i18n-skip>${esc(n)}</span>`)
                  .join(", ")}${charsetNotes.length > 3 ? ` <span>외 ${charsetNotes.length - 3}개 세션</span>` : ""}`
              : ""
          }
          ${savedPasswords ? `<br><span class="muted">원래 프로그램에 비밀번호가 저장되어 있던 세션 ${savedPasswords}개는 비밀번호를 가져오지 않으므로 연결할 때 입력해야 합니다.</span>` : ""}
          ${keyProblems.length || savedPasswords ? `<br><span class="warn-text">${icon("ShieldAlert", 12)}비밀번호를 모르면 짐작해서 넣지 마세요. 여러 번 틀리면 서버가 접속을 차단할 수 있습니다.</span>` : ""}
          ${!fresh.length && extras ? `<br><span class="muted">세션은 모두 이미 있습니다. 백업의 폴더·스니펫·터널 중 없는 것만 복원합니다.</span>` : ""}
          ${
            // Each name kept as written (data-i18n-skip), each reason a text of its own to translate.
            parsed.skipped.length
              ? `<br><span class="muted">가져올 수 없는 항목 ${parsed.skipped.length}개: ${parsed.skipped
                  .slice(0, 4)
                  .map((s) => `<span data-i18n-skip>${esc(s.name)}</span> (<span>${esc(s.reason)}</span>)`)
                  .join(", ")}${parsed.skipped.length > 4 ? " <span>외</span>" : ""}</span>`
              : ""
          }
        </div>
        ${fresh.length ? `<div class="import-table"><table><thead><tr><th>종류</th><th>이름</th><th>대상</th><th>폴더</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
        ${risky.length || tunnels ? `<label class="check block import-risky"><input type="checkbox" name="keepSensitive"/>
          <span><b>보안 관련 옵션도 가져오기 (${risky.length}개 세션)</b>${tunnels ? `<small>백업의 SSH 터널 ${tunnels}개는 이 옵션을 켤 때만 가져옵니다.</small>` : ""}
          <small>인증서 오류 무시, 에이전트 전달, 포트 포워딩, 점프 호스트, 프록시, 드라이브 공유, 로그 파일 위치 설정입니다. 직접 만든 백업이 아니라면 끈 채로 두세요. 끄면 이 옵션만 빼고 가져옵니다.</small></span></label>` : ""}
        <p class="muted small">비밀번호는 가져오지 않습니다. 처음 연결할 때 입력하거나 자격 증명 보관함에서 지정하세요.</p>`,
      footer: `<button class="btn" data-close>취소</button>
               <button class="btn btn-primary" data-ok ${fresh.length || extras || repairs ? "" : "disabled"}>${icon("Check", 14)}${fresh.length ? `${fresh.length}개 가져오기` : extras ? "백업 복원" : "키 파일 연결"}</button>`,
      onClose: () => resolve({ saved, keep, confirmed }),
    });
    const ok = m.root.querySelector<HTMLButtonElement>("[data-ok]")!;
    let running = false;
    ok.addEventListener("click", async () => {
      // Once: a second click while saving made a second credential per key
      // file and saved carried keys twice ("id_rsa-1").
      if (running) return;
      running = true;
      ok.disabled = true;
      try {
        keep = m.root.querySelector<HTMLInputElement>("[name=keepSensitive]")?.checked ?? false;
        if (!keep)
          for (const s of fresh) for (const k of Object.keys(s.options)) if (isSensitiveOption(k)) delete s.options[k];
        // Key files the export carries go to the .ssh folder first (once per
        // file); one that cannot be saved leaves its sessions unlinked.
        const stored = new Map<string, string | null>();
        for (const k of keyLinks.filter((k) => k.carried)) {
          if (!stored.has(k.keyPath)) {
            const name = k.keyPath.split(/[\\/]/).pop() || "imported_key";
            stored.set(k.keyPath, await api.importStoreKey(name, k.carried!).catch((err) => (toast(errorText(err), "error"), null)));
          }
          k.keyPath = stored.get(k.keyPath) ?? "";
        }
        // Link key files first so the saved session already points at its key.
        const linkable = keyLinks.filter((k) => k.keyPath);
        if (linkable.length) await linkKeyCredentials(linkable);
        if (fresh.length) {
          await upsertSessions(fresh);
          saved = fresh.length;
          toast(`${saved}개 세션을 가져왔습니다`, "success");
        }
        // Only once the sessions are saved: a backup's extras (tunnels through
        // these sessions) are not restored after that save failed.
        confirmed = true;
        const repaired = [...new Set(keyLinks.filter((k) => !freshIds.has(k.session.id) && k.session.credentialId).map((k) => k.session))];
        if (repaired.length) {
          await upsertSessions(repaired);
          toast(`이미 있는 세션 ${repaired.length}개에 키 파일을 연결했습니다`, "success");
        }
      } catch (err) {
        toast(errorText(err), "error");
      }
      m.close();
    });
  });
}

/** Link the usable key files of an import (absolute paths, from
 * import_check_keys) to their sessions as key credentials, so each logs in
 * with its key instead of being asked for a password. One credential per key
 * file, shared by every session that uses it (SecureCRT's key for all
 * sessions), and an existing one for the same file is reused; it names no
 * user, so each session logs in as its own. No secret is stored: an encrypted
 * key still asks for its passphrase. */
async function linkKeyCredentials(keyLinks: { session: Session; keyPath: string }[]) {
  const forKey = new Map(state.credentials.filter((c) => c.kind === "key" && c.keyPath).map((c) => [c.keyPath!.toLowerCase(), c.id]));
  let made = 0;
  for (const { session: s, keyPath } of keyLinks) {
    if (s.credentialId) continue;
    let id = forKey.get(keyPath.toLowerCase());
    if (!id) {
      try {
        const name = `${keyPath.split(/[\\/]/).pop() || keyPath} 키`;
        id = (await api.vaultSave({ id: crypto.randomUUID(), name, username: "", kind: "key", keyPath, hasSecret: false }, null)).id;
        forKey.set(keyPath.toLowerCase(), id);
        made++;
      } catch {
        // Leave the session without a credential; it will ask for a password.
        continue;
      }
    }
    s.credentialId = id;
  }
  if (made) await reloadCredentials();
}

async function readChosenFile(title: string, defaultPath?: string): Promise<string | null> {
  const path = await pickOpenFile(title, defaultPath);
  if (!path) return null;
  return api.readTextFile(path);
}

export async function importFromMobaXterm() {
  const appData = await api.roamingDir().catch(() => "");
  try {
    const text = await readChosenFile("MobaXterm.ini 선택", appData ? `${appData}\\MobaXterm\\MobaXterm.ini` : undefined);
    if (text === null) return;
    const parsed = parseMobaXtermIni(text, "MobaXterm");
    if (!parsed.sessions.length && !parsed.skipped.length) {
      return toast("이 파일에서 MobaXterm 세션을 찾지 못했습니다", "warn");
    }
    await reviewImport("MobaXterm 세션 가져오기", parsed);
  } catch (err) {
    toast(errorText(err), "error");
  }
}

// ---- other tools --------------------------------------------------------------------------

/** Run an importer: read, parse, then review. Problems become a toast. */
async function runImport(title: string, what: string, load: () => Promise<ParsedImport | null>) {
  try {
    const parsed = await load();
    if (!parsed) return;
    if (!parsed.sessions.length && !parsed.skipped.length) return toast(`${what}에서 세션을 찾지 못했습니다`, "warn");
    await reviewImport(title, parsed);
  } catch (err) {
    toast(err instanceof Error ? err.message : errorText(err), "error", 7000);
  }
}

const appDataDir = () => api.roamingDir().catch(() => "");

export const importSecureCrtFolder = () =>
  runImport("SecureCRT 세션 가져오기", "SecureCRT 세션 폴더", async () => {
    const appData = await appDataDir();
    const dir = await pickFolder("SecureCRT 세션 폴더 선택 (Config\\Sessions)", appData ? `${appData}\\VanDyke\\Config\\Sessions` : undefined);
    if (!dir) return null;
    // The configuration folder keeps SSH2.ini, with the key file set for all
    // sessions, and is what ${VDS_CONFIG_PATH} in key paths means.
    const ssh2Of = new Map<string, string>();
    const exists = async (path: string) => {
      const text = await api.readTextFile(path).catch(() => null);
      if (text !== null) ssh2Of.set(path, text);
      return text !== null;
    };
    const { configDir, scanDir, subFolders } = await locateSecureCrt(dir, exists);
    const ssh2 = ssh2Of.get(`${configDir}\\SSH2.ini`) ?? "";
    const root = ["SecureCRT", ...subFolders].join("/");
    const scan = await api.importScan(scanDir, "ini");
    return { ...withLeftOut(parseSecureCrtFiles(scan.files, root, secureCrtGlobalKey(ssh2)), scan), configDir };
  });

/** A folder scan's session files that were not read, said in the review's
 * skipped list (not silently missing): too large, unreadable, or past the
 * scan's limits. */
function withLeftOut(parsed: ParsedImport, scan: Awaited<ReturnType<typeof api.importScan>>): ParsedImport {
  for (const rel of scan.tooLarge) parsed.skipped.push({ name: rel, reason: "2MB가 넘어 읽지 않았습니다" });
  for (const rel of scan.unreadable) parsed.skipped.push({ name: rel, reason: "읽을 수 없습니다" });
  if (scan.truncated) parsed.skipped.push({ name: "…", reason: "파일이 너무 많거나 폴더가 너무 깊어 일부만 읽었습니다 (최대 5000개, 12단계)" });
  return parsed;
}

export const importSecureCrtXml = () =>
  runImport("SecureCRT 세션 가져오기", "SecureCRT XML", async () => {
    const text = await readChosenFile("SecureCRT에서 내보낸 설정 XML 선택 (파일 → 설정 내보내기)");
    return text === null ? null : parseSecureCrtXml(text);
  });

export const importMRemoteNg = () =>
  runImport("mRemoteNG 연결 가져오기", "mRemoteNG 파일", async () => {
    const appData = await appDataDir();
    const text = await readChosenFile("mRemoteNG confCons.xml 선택", appData ? `${appData}\\mRemoteNG\\confCons.xml` : undefined);
    return text === null ? null : parseMRemoteNg(text);
  });

export const importPutty = (tool: "PuTTY" | "KiTTY") =>
  runImport(`${tool} 세션 가져오기`, `이 PC의 ${tool} 설정`, async () => {
    const key = tool === "PuTTY" ? "HKCU\\Software\\SimonTatham\\PuTTY\\Sessions" : "HKCU\\Software\\9bis.com\\KiTTY\\Sessions";
    return parsePuttyReg(await api.registryExport(key), tool);
  });

export const importWinScp = () =>
  runImport("WinSCP 세션 가져오기", "WinSCP 설정", async () => {
    const reg = await api.registryExport("HKCU\\Software\\Martin Prikryl\\WinSCP 2\\Sessions");
    const fromRegistry = parseWinScp(reg);
    if (fromRegistry.sessions.length || fromRegistry.skipped.length) return fromRegistry;
    // Portable WinSCP keeps its sessions in WinSCP.ini instead.
    const text = await readChosenFile("레지스트리에 WinSCP 세션이 없습니다. WinSCP.ini 선택");
    return text === null ? null : parseWinScp(text);
  });

export const importXshell = () =>
  runImport("Xshell 세션 가져오기", "Xshell 세션 폴더", async () => {
    const dir = await pickFolder("Xshell 세션 폴더 선택 (문서\\NetSarang Computer\\<버전>\\Xshell\\Sessions)");
    if (!dir) return null;
    const scan = await api.importScan(dir, "xsh");
    return withLeftOut(parseXshellFiles(scan.files), scan);
  });

export const importRdcMan = () =>
  runImport("RDCMan 서버 가져오기", "RDCMan 파일", async () => {
    const text = await readChosenFile("Remote Desktop Connection Manager 파일(.rdg) 선택");
    return text === null ? null : parseRdcMan(text);
  });

export const importRdpFiles = () =>
  runImport("원격 데스크톱 파일 가져오기", "선택한 폴더", async () => {
    const dir = await pickFolder(".rdp 파일이 있는 폴더 선택 (하위 폴더 포함)");
    if (!dir) return null;
    const scan = await api.importScan(dir, "rdp");
    return withLeftOut(parseRdpFiles(scan.files), scan);
  });

export const importCsv = () =>
  runImport("CSV에서 세션 가져오기", "CSV 파일", async () => {
    const text = await readChosenFile("CSV 선택 (첫 줄: Name, Protocol, Host, Port, Username, Folder, Domain)");
    return text === null ? null : parseCsv(text);
  });

export const importSshConfig = () =>
  runImport("OpenSSH 설정 가져오기", "OpenSSH 설정 파일", async () => {
    const text = await readChosenFile("OpenSSH 설정 파일 선택 (보통 .ssh 폴더의 config)");
    return text === null ? null : parseSshConfig(text);
  });

/** Menu of every import source (sidebar, home screen). */
export function importMenuItems(): MenuItem[] {
  return [
    { label: "MobaXterm (MobaXterm.ini)…", icon: "Download", action: () => importFromMobaXterm() },
    { label: "SecureCRT (세션 폴더)…", icon: "Download", action: () => importSecureCrtFolder() },
    { label: "SecureCRT (내보낸 XML)…", icon: "Download", action: () => importSecureCrtXml() },
    { label: "mRemoteNG (confCons.xml)…", icon: "Download", action: () => importMRemoteNg() },
    { label: "PuTTY (이 PC)", icon: "Download", action: () => importPutty("PuTTY") },
    { label: "KiTTY (이 PC)", icon: "Download", action: () => importPutty("KiTTY") },
    { label: "WinSCP (이 PC 또는 WinSCP.ini)", icon: "Download", action: () => importWinScp() },
    { label: "Xshell (세션 폴더)…", icon: "Download", action: () => importXshell() },
    { label: "OpenSSH (~/.ssh/config)…", icon: "Download", action: () => importSshConfig() },
    { label: "RDCMan (.rdg)…", icon: "Download", action: () => importRdcMan() },
    { label: "원격 데스크톱 파일 (.rdp 폴더)…", icon: "Download", action: () => importRdpFiles() },
    { label: "CSV…", icon: "Download", action: () => importCsv() },
  ];
}

export async function importFromBackup() {
  try {
    const text = await readChosenFile("BananaConn 세션 백업(JSON) 선택");
    if (text === null) return;
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return toast("JSON 형식이 아닙니다", "error");
    }
    const list = Array.isArray(data) ? data : Array.isArray((data as { sessions?: unknown }).sessions) ? (data as { sessions: unknown[] }).sessions : null;
    if (!list) return toast("세션 목록을 찾지 못했습니다", "error");
    // Entries that are not sessions (an unknown kind, a hand-edited line) are
    // listed in the review instead of being dropped unseen.
    const skipped: ParsedImport["skipped"] = [];
    const parsed = list.flatMap((raw): Session[] => {
      const s = normalizeSession(raw);
      if (s) return [s];
      const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const name = typeof r?.name === "string" && r.name.trim() ? r.name : typeof r?.host === "string" && r.host.trim() ? r.host : "(이름 없음)";
      skipped.push({ name, reason: r ? "알 수 없는 종류" : "세션 정보가 올바르지 않습니다" });
      return [];
    });
    // New ids for imported sessions. One already here keeps its id, and a
    // repeat within the backup gets the first one's (the review adds only that
    // one), so SSH gateway and tunnel references in the backup still point at
    // a session that exists.
    const idByKey = new Map<string, string>();
    for (const e of state.sessions) if (!idByKey.has(targetKey(e))) idByKey.set(targetKey(e), e.id);
    const newIds = parsed.map((s) => {
      const k = targetKey(s);
      if (!idByKey.has(k)) idByKey.set(k, crypto.randomUUID());
      return idByKey.get(k)!;
    });
    // Backup id → new id, for those references. A hand-edited backup may give
    // two sessions one id: references go to the first of them.
    const ids = new Map<string, string>();
    parsed.forEach((s, i) => {
      if (!ids.has(s.id)) ids.set(s.id, newIds[i]);
    });
    const sessions = parsed.map((s, i) => {
      const options = { ...s.options };
      if (typeof options.gateway === "string") {
        const gw = options.gateway;
        const mapped = ids.get(gw) ?? (state.sessions.some((e) => e.id === gw && e.protocol === "ssh") ? gw : undefined);
        if (mapped) options.gateway = mapped;
        else delete options.gateway;
      }
      // Credentials live in this PC's vault: a link is kept when that
      // credential exists here (a restore on the same PC), dropped otherwise.
      const credentialId = s.credentialId && state.credentials.some((c) => c.id === s.credentialId) ? s.credentialId : null;
      return { ...s, id: newIds[i], credentialId, options };
    });
    // What else would be restored, counted as the restore will find it.
    const plan = extrasPlan(data, ids, sessions);
    const extras = plan.folders.length + plan.snippets.length + plan.tunnels.length;
    const { keep, confirmed } = await reviewImport("세션 백업 가져오기", { sessions, skipped }, plan.tunnels.length, extras);
    if (!confirmed) return;
    // Again, after the save: the review may have stood open while things changed.
    const now = extrasPlan(data, ids, sessions);
    const tunnels = keep ? now.tunnels : [];
    for (const f of now.folders) addFolder(f);
    if (now.snippets.length) saveSnippets([...state.snippets, ...now.snippets]);
    // Only the tunnels that were saved count (storage full: none, said by saveLocal).
    const restored = tunnels.length ? addSavedTunnels(tunnels) : 0;
    if (now.folders.length || now.snippets.length || restored)
      toast(`백업에서 폴더 ${now.folders.length}개, 스니펫 ${now.snippets.length}개, 터널 ${restored}개를 복원했습니다`, "success");
  } catch (err) {
    toast(errorText(err), "error");
  }
}

/** A backup's snippets that are not here yet, parsed field by field. Each gets
 * a fresh id: the backup's id is untrusted text (it ends up in markup), so a
 * snippet counts as present when its content matches, not its id. */
function missingSnippets(raw: unknown[]): Snippet[] {
  const key = (s: Pick<Snippet, "name" | "text" | "macro" | "group">) => JSON.stringify([s.name, s.text, !!s.macro, s.group ?? ""]);
  const have = new Set(state.snippets.map(key));
  return raw.flatMap((x): Snippet[] => {
    if (!x || typeof x !== "object") return [];
    const s = x as Record<string, unknown>;
    if (typeof s.name !== "string" || typeof s.text !== "string") return [];
    const snippet: Snippet = { id: crypto.randomUUID(), name: s.name, text: s.text, run: s.run === true };
    if (s.macro === true) snippet.macro = true;
    if (typeof s.group === "string" && s.group.trim()) snippet.group = s.group.trim();
    const k = key(snippet);
    if (have.has(k)) return [];
    have.add(k);
    return [snippet];
  });
}

/** Folders, snippets and tunnels of a backup that are missing here: what the
 * review counts and the restore adds, from one reading. A folder its sessions
 * bring along is no folder of its own; a tunnel whose gateway session is
 * neither in the backup nor here, or one already saved (by id), is none to add. */
function extrasPlan(data: unknown, ids: Map<string, string>, sessions: Session[]): { folders: string[]; snippets: Snippet[]; tunnels: SavedTunnel[] } {
  const d = (data ?? {}) as { folders?: unknown; snippets?: unknown; tunnels?: unknown };
  const have = new Set(allFolders());
  // Only the backup's sessions that are not here: those are saved with their
  // folders. One already here (perhaps moved to another folder since) is
  // skipped by the review and brings no folder.
  const here = new Set(state.sessions.map(targetKey));
  for (const s of sessions) {
    if (here.has(targetKey(s))) continue;
    const parts = s.folder.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) have.add(parts.slice(0, i).join("/"));
  }
  const folders: string[] = [];
  for (const raw of Array.isArray(d.folders) ? d.folders : []) {
    const f = typeof raw === "string" ? normalizeFolder(raw) : "";
    if (f && !have.has(f)) (have.add(f), folders.push(f));
  }
  const saved = new Set(savedTunnels().map((t) => t.id));
  const tunnels = (Array.isArray(d.tunnels) ? d.tunnels : [])
    .flatMap((raw) => parseTunnel(raw) ?? [])
    .flatMap((t) => {
      // A tunnel goes through a gateway session: point it at that session here.
      const gatewayId = ids.get(t.gatewayId) ?? (state.sessions.some((s) => s.id === t.gatewayId) ? t.gatewayId : null);
      if (!gatewayId || saved.has(t.id)) return [];
      saved.add(t.id);
      return [{ ...t, gatewayId }];
    });
  return { folders, snippets: Array.isArray(d.snippets) ? missingSnippets(d.snippets) : [], tunnels };
}

export async function exportBackup() {
  if (!state.sessions.length) return toast("내보낼 세션이 없습니다", "warn");
  const path = await pickSavePath(`BananaConn-세션-${timestamp()}.json`, [{ name: "JSON", extensions: ["json"] }]);
  if (!path) return;
  const payload = {
    format: "bananaconn-sessions",
    version: 2,
    exportedAt: new Date().toISOString(),
    // No secrets are stored on sessions. Credential ids only matter on this
    // PC (a restore after an accidental delete keeps the links).
    sessions: state.sessions,
    folders: [...state.extraFolders],
    snippets: state.snippets,
    tunnels: savedTunnels(),
  };
  try {
    await api.saveTextFile(path, JSON.stringify(payload, null, 2));
    toast(`세션 ${state.sessions.length}개를 내보냈습니다`, "success");
  } catch (err) {
    toast(errorText(err), "error");
  }
}

/** The saved SSH sessions as an OpenSSH client config, in the keywords
 * parseSshConfig reads back (Host, HostName, User, Port, ProxyJump), so ssh.exe
 * and other tools reach the same devices by name. The Host name is the
 * session's name made one word (spaces to "-", ssh's pattern characters left
 * out), numbered when two come out the same; the session's own name and folder
 * go in a comment above it. No secrets and no key paths: a key or password
 * stays with the app's vault. */
export function sshConfigText(sessions: Session[]): string {
  const used = new Set<string>();
  // ssh splits on blanks and reads "*?!,%" in Host patterns; quotes, too.
  // Control characters (a line break in an imported host or user name) would
  // start a line of their own in the file: blanks instead, before anything else.
  const plain = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  // The import reads a session's name back by this same word (exportedLabel).
  const word = sshAliasWord;
  const arg = (v: string) => {
    const p = plain(v);
    // A leading "=" would be read as the keyword's separator ("User =x").
    return /[\s"]|^=/.test(p) ? `"${p.replace(/"/g, "")}"` : p;
  };
  const blocks = sessions
    .filter((s) => sshConfigKeeps(s) && plain(s.host))
    .map((s) => {
      const base = word(s.name) || word(s.host);
      let alias = base;
      for (let n = 2; used.has(alias.toLowerCase()); n++) alias = `${base}-${n}`;
      used.add(alias.toLowerCase());
      // One line each: a name or folder with a line break would end the comment.
      const label = plain([s.folder, s.name].filter(Boolean).join("/"));
      // A jump list is one word to ssh ("a@b:22,c"): no blanks inside.
      const jump = normalizeJumpHost(plain(String(s.options.jumpHost ?? ""))).replace(/\s+/g, "");
      return [
        `# ${label || plain(s.host)}`,
        `Host ${alias}`,
        // "%" starts a token there ("%h"); a literal one (an IPv6 zone, "fe80::1%12")
        // is "%%", which parseSshConfig reads back as "%".
        `    HostName ${arg(s.host).replace(/%/g, "%%")}`,
        ...(plain(s.username) ? [`    User ${arg(s.username)}`] : []),
        ...(s.port && s.port !== 22 ? [`    Port ${s.port}`] : []),
        ...(jump ? [`    ProxyJump ${jump}`] : []),
      ].join("\n");
    });
  return blocks.length ? `${SSH_EXPORT_HEADER}${new Date().toISOString()}\n\n${blocks.join("\n\n")}\n` : "";
}

/** SSH sessions the export writes. Not one through an SSH gateway (another
 * saved session the app tunnels through): written without it, ssh would go
 * straight to the address, perhaps another machine's on a private network. */
function sshConfigKeeps(s: Session): boolean {
  return s.protocol === "ssh" && !String(s.options.gateway ?? "");
}

/** Save the SSH sessions as an OpenSSH config file (sshConfigText). */
export async function exportSshConfig() {
  const text = sshConfigText(state.sessions);
  const viaGateway = state.sessions.filter((s) => s.protocol === "ssh" && !sshConfigKeeps(s)).length;
  const left = viaGateway ? ` · SSH 게이트웨이를 거치는 세션 ${viaGateway}개는 뺐습니다` : "";
  if (!text) return toast(`내보낼 SSH 세션이 없습니다${left}`, "warn", 6000);
  // A name of its own, not "config": picking the real ~/.ssh/config by
  // default would replace it (its Include, Match and IdentityFile lines,
  // none of which this writes). ssh reads this one through "Include".
  const path = await pickSavePath("bananaconn_ssh_config");
  if (!path) return;
  // The user's own ssh config chosen after all: asked, and kept as a backup.
  let backup: string | null = null;
  if (/[\\/]\.ssh[\\/]config$/i.test(path)) {
    const d = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    backup = `${path}.bak-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const ok = await confirmDialog({
      title: "SSH 설정 파일 바꾸기",
      message: `<b data-i18n-skip>${esc(path)}</b>은(는) ssh가 읽는 설정 파일입니다. 이 내용으로 바꾸면 지금 있는 설정은 <b data-i18n-skip>${esc(backup)}</b>에 백업해 둡니다.`,
      confirm: "백업하고 바꾸기",
      danger: true,
    });
    if (!ok) return;
  }
  try {
    if (backup) {
      // Not there yet: nothing to keep. Any other failure stops the export.
      // (Windows: 2 is no such file, 3 no such folder.)
      const old = await api.readTextFile(path).catch((err) => (/\(os error [23]\)/.test(errorText(err)) ? null : Promise.reject(err)));
      if (old !== null) await api.saveTextFile(backup, old);
    }
    await api.saveTextFile(path, text);
    toast(`SSH 세션 ${(text.match(/^Host /gm) ?? []).length}개를 OpenSSH 설정 파일로 내보냈습니다${left}`, "success", left ? 7000 : 3800);
  } catch (err) {
    toast(errorText(err), "error");
  }
}

/** Export the session list as CSV (the columns parseCsv reads back), for editing
 * in a spreadsheet or sharing. No secrets — passwords live only in the vault. */
export async function exportCsv() {
  if (!state.sessions.length) return toast("내보낼 세션이 없습니다", "warn");
  const path = await pickSavePath(`BananaConn-세션-${timestamp()}.csv`, [{ name: "CSV", extensions: ["csv"] }]);
  if (!path) return;
  const field = (v: unknown) => {
    const s = sheetCell(String(v ?? ""));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // Domain: an RDP session's Windows domain, which parseCsv reads back.
  const header = ["Name", "Protocol", "Host", "Port", "Username", "Folder", "Domain"];
  const rows = state.sessions.map((s) =>
    [s.name, s.protocol, s.host, s.port ?? "", s.username, s.folder, s.protocol === "rdp" ? (s.options.domain ?? "") : ""].map(field).join(","),
  );
  // A UTF-8 BOM so Excel reads Korean names correctly; parseCsv strips it on import.
  const csv = `\uFEFF${[header.join(","), ...rows].join("\r\n")}\r\n`;
  try {
    await api.saveTextFile(path, csv);
    toast(`세션 ${state.sessions.length}개를 내보냈습니다`, "success");
  } catch (err) {
    toast(errorText(err), "error");
  }
}
