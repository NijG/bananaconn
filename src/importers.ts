// Parsers for other tools' saved sessions (pure functions; no side effects).
// Passwords are never imported: most tools store them encrypted with their
// own keys, and BananaConn keeps secrets only in the Windows vault.
//
// Formats:
// - SecureCRT: one INI per session under Config\Sessions (folders = tree),
//   lines like  S:"Hostname"=10.0.0.1  D:"[SSH2] Port"=00000016 (hex DWORD);
//   or the XML from File → Export Settings (<key name=…> tree).
// - mRemoteNG: confCons.xml, nested <Node Type="Container|Connection">.
// - PuTTY / KiTTY / WinSCP: registry keys exported as .reg text, or WinSCP.ini.
// - Xshell: *.xsh INI files ([CONNECTION] Host=, Port=, Protocol=).
// - Remote Desktop Connection Manager: *.rdg XML; mstsc: *.rdp files.
// - CSV with a header row (comma, semicolon or tab separated).
// - OpenSSH client config; the bookmark sections of a MobaXterm.ini.
// Every parser hands its sessions to add(), so all imports share one set of
// rules (host field splitting, unusable hosts, ports, notes).

import { forwardSpecOk, jumpHop, normalizeJumpHost, parseTarget, PROTOCOLS, unusableHost, type Protocol, type Session } from "./model";

/** What a parser found: sessions to review, and entries it could not take. */
export interface ParsedImport {
  sessions: Session[];
  skipped: { name: string; reason: string }[];
  /** Private-key files a source names for a session (SecureCRT "Identity
   * Filename", OpenSSH IdentityFile), as written there: the import resolves
   * and checks them (import_check_keys) and turns the usable ones into key
   * credentials, so the session logs in with the key instead of being asked
   * for a password. Keyed by the session's id; never read here. */
  keyLinks?: { sessionId: string; keyPath: string }[];
  /** The folder SecureCRT's "${VDS_CONFIG_PATH}" in key paths stands for. */
  configDir?: string;
  /** Sessions whose password the source had saved. Passwords are not
   * imported, so these will ask for one. */
  savedPasswords?: string[];
  /** Key files the source itself carries (SecureCRT's Export Settings), by
   * the path its sessions name them with: used when that file is not on
   * this PC. */
  keyFiles?: { keyPath: string; contents: number[] }[];
  /** Sessions that log in with a key the import cannot link (one kept in the
   * source's own key store), with why: shown in the review, since they will
   * ask for a password instead. */
  keyNotes?: { sessionId: string; reason: string }[];
  /** Sessions the source reached through a route the import cannot carry over
   * (SecureCRT: a firewall, or another session not imported): they connect
   * directly, which may not get through. `route`: the source's setting. */
  routeNotes?: { sessionId: string; route: string }[];
  /** SSH sessions the source read in a character set other than UTF-8
   * (PuTTY's EUC-KR): SSH output reaches this app as UTF-8 (ssh.exe), so
   * the review says how to fix text that shows garbled. */
  charsetNotes?: string[];
}

const empty = (): ParsedImport => ({ sessions: [], skipped: [] });
const joinFolder = (...parts: (string | undefined)[]) =>
  parts
    .flatMap((p) => String(p ?? "").split(/[\\/]/))
    .map((p) => p.trim())
    .filter(Boolean)
    .join("/");

function add(
  out: ParsedImport,
  source: string,
  s: {
    protocol: Protocol | null;
    name: string;
    host: string;
    port?: number | string | null;
    username?: string;
    folder?: string;
    options?: Record<string, unknown>;
    keyPath?: string;
    savedPassword?: boolean;
    keyNote?: string;
    /** The source's own description of the session, kept in the notes. */
    description?: string;
    /** The source's name for the host's character set (PuTTY "CP949"). */
    charset?: string;
  },
  unsupported?: string,
) {
  const name = s.name.trim() || s.host.trim();
  if (!s.protocol) return out.skipped.push({ name: name || "(이름 없음)", reason: unsupported ? `${unsupported}은(는) 지원하지 않습니다` : "알 수 없는 종류" });
  let host = s.host.trim();
  if (!host) return out.skipped.push({ name: name || "(이름 없음)", reason: "호스트가 비어 있습니다" });
  const n = typeof s.port === "string" ? Number(s.port) : s.port;
  const given = n && Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  let username = (s.username ?? "").trim();
  // "root@10.0.0.1:2222" or "ssh://host:22/" in the host field (a hand-edited
  // CSV): split it as Quick connect reads it. Port and user columns win.
  const t = s.protocol === "serial" ? null : parseTarget(host);
  if (t && t.host !== host) {
    host = t.host;
    username ||= t.username;
  }
  // Reported rather than added as a session that only fails later.
  if (unusableHost(host)) return out.skipped.push({ name, reason: "호스트 이름이 올바르지 않습니다" });
  const port = s.protocol === "serial" ? 0 : (given ?? t?.port ?? PROTOCOLS[s.protocol].port);
  const id = crypto.randomUUID();
  // Telnet and serial read the host's character set themselves; SSH cannot
  // (its output comes decoded by ssh.exe), so the review tells.
  const charset = importedCharset(s.charset);
  const options = { ...(s.options ?? {}) };
  if (charset && (s.protocol === "telnet" || s.protocol === "serial")) options.charset = charset;
  if (charset && s.protocol === "ssh") (out.charsetNotes ??= []).push(id);
  out.sessions.push({
    id,
    name,
    protocol: s.protocol,
    host,
    port,
    username,
    credentialId: null,
    folder: s.folder ?? "",
    notes: [s.description?.trim(), `${source}에서 가져옴`].filter(Boolean).join("\n"),
    options,
    createdAt: Date.now(),
    lastUsed: null,
  });
  const keyPath = s.keyPath?.trim();
  if (keyPath) (out.keyLinks ??= []).push({ sessionId: id, keyPath });
  if (s.savedPassword) (out.savedPasswords ??= []).push(id);
  if (s.keyNote) (out.keyNotes ??= []).push({ sessionId: id, reason: s.keyNote });
}

// ---- MobaXterm.ini --------------------------------------------------------------------------
//
// Seen in MobaXterm.ini files: bookmark sections named "Bookmarks",
// "Bookmarks_N" with "SubRep" (folder) and "ImgNum" keys; session values start
// with " #<type>#<icon>%" using these type codes, and these escape tokens.
// The field order after the icon (host%port%user%…) follows the commonly
// documented MobaXterm format; imports are shown for review before saving.

const MOBA_TYPES: Record<string, Protocol> = {
  "109": "ssh",
  "98": "telnet",
  "91": "rdp",
  "128": "vnc",
  "130": "ftp",
  "140": "sftp",
};

const MOBA_UNSUPPORTED: Record<string, string> = {
  "100": "rlogin",
  "313": "웹 브라우저",
};

const MOBA_ESCAPES: [string, string][] = [
  ["__PTVIRG__", ";"],
  ["__DIEZE__", "#"],
  ["__EQQUAL__", "="],
  ["__EQUAL__", "="],
  ["__POURCENT__", "%"],
  ["__PERCENT__", "%"],
  ["__PIIPE__", "|"],
  ["__PIPE__", "|"],
  ["__DBLQUO__", '"'],
  ["__BACKSLASH__", "\\"],
  ["__DBLDOT__", ":"],
  ["__INF__", "<"],
  ["__SUP__", ">"],
];

function mobaUnescape(s: string): string {
  let out = s;
  for (const [token, ch] of MOBA_ESCAPES) out = out.split(token).join(ch);
  return out.trim();
}

/** The bookmark sessions of a MobaXterm.ini. */
export function parseMobaXtermIni(text: string, rootFolder: string): ParsedImport {
  const out = empty();
  let inBookmarks = false;
  let folder = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";")) continue;
    const section = line.match(/^\[(.+)\]$/);
    if (section) {
      inBookmarks = /^Bookmarks(_\d+)?$/i.test(section[1]);
      folder = "";
      continue;
    }
    if (!inBookmarks) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (/^SubRep$/i.test(key)) {
      folder = mobaUnescape(value);
      continue;
    }
    if (/^ImgNum$/i.test(key)) continue;
    const parts = value.trim().split("#");
    // " #109#0%host%22%user%…#MobaFont%…" → ["", "109", "0%host%22%user%…", …]
    if (parts.length < 3 || parts[0] !== "") continue;
    const name = mobaUnescape(key);
    const code = parts[1];
    // An unknown type keeps its code in the reason, for a report of what was left out.
    if (!MOBA_TYPES[code] && !MOBA_UNSUPPORTED[code]) {
      out.skipped.push({ name, reason: `알 수 없는 종류 (${code})` });
      continue;
    }
    const protocol = MOBA_TYPES[code] ?? null;
    const fields = parts[2].split("%");
    add(
      out,
      "MobaXterm",
      {
        protocol,
        name,
        host: mobaUnescape(fields[1] ?? ""),
        port: fields[2],
        // A VNC bookmark's third field is not a user name.
        username: protocol === "vnc" ? "" : mobaUnescape(fields[3] ?? ""),
        folder: joinFolder(rootFolder, folder),
      },
      MOBA_UNSUPPORTED[code],
    );
  }
  return out;
}

// ---- SecureCRT -------------------------------------------------------------------------------

const CRT_PROTOCOLS: Record<string, Protocol> = { ssh2: "ssh", ssh1: "ssh", telnet: "telnet", serial: "serial", "telnet/ssl": "telnet" };
const CRT_PARITY = ["none", "odd", "even", "none", "none"];

/** The key file SecureCRT's SSH2.ini sets for all sessions (Global Options →
 * SSH2), from the file's text. */
export function secureCrtGlobalKey(ssh2Ini: string): string | undefined {
  const values = new Map<string, string>();
  for (const line of ssh2Ini.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const m = line.match(/^S:"(Identity Filename(?: V2)?)"=(.*)$/);
    if (m) values.set(m[1], m[2].trim());
  }
  return values.get("Identity Filename V2") || values.get("Identity Filename") || undefined;
}

/** Session values from SecureCRT, however they were stored. `globalKey`: the
 * key file set for all sessions (SSH2.ini, or the SSH2 key of an export). */
function crtSession(out: ParsedImport, get: (key: string) => string | undefined, name: string, folder: string, globalKey?: string, firewalls?: CrtFirewall[]) {
  const before = out.sessions.length;
  const protoName = (get("Protocol Name") ?? "").trim();
  const protocol = CRT_PROTOCOLS[protoName.toLowerCase()] ?? null;
  const num = (key: string) => {
    const v = get(key);
    return v === undefined ? undefined : Number(v);
  };
  const options: Record<string, unknown> = {};
  let host = get("Hostname") ?? "";
  if (protocol === "serial") {
    host = (get("Com Port") ?? "").toUpperCase();
    const parity = num("Parity");
    const stop = num("Stop Bits");
    Object.assign(options, {
      baud: num("Baud Rate") ?? 9600,
      dataBits: num("Data Bits") ?? 8,
      parity: CRT_PARITY[parity ?? 0] ?? "none",
      stopBits: stop === 2 ? 2 : 1,
      flow: num("CTS Flow") || num("RTS Flow") ? "hardware" : num("XON Flow") ? "software" : "none",
      keyMode: "network",
    });
  }
  // Log settings use the same %-tokens as BananaConn.
  const logPath = get("Log Filename V2") ?? get("Log Filename");
  if (logPath) {
    Object.assign(options, {
      logCustom: "session",
      logPath,
      logMode: "append",
      logAuto: num("Start Log Upon Connect") === 1,
      logOnConnect: get("Custom Log Message Connect") ?? "",
      logOnDisconnect: get("Custom Log Message Disconnect") ?? "",
      logLinePrefix: get("Custom Log Message Each Line") ?? "",
    });
  }
  // "Send protocol NO-OP every N seconds" (Terminal > Anti-idle) keeps an SSH
  // connection alive as the keepalive interval does here. Off, the session
  // keeps BananaConn's default.
  const noop = num("Idle NO-OP Timeout") ?? 0;
  if (protocol === "ssh" && num("Idle NO-OP Check") === 1 && Number.isInteger(noop) && noop > 0 && noop <= 3600) options.keepalive = noop;
  // An SSH session keeps its port under its own protocol's key first.
  const port =
    protocol !== "ssh" ? num("Port") : protoName.toLowerCase() === "ssh1" ? (num("[SSH1] Port") ?? num("[SSH2] Port")) : (num("[SSH2] Port") ?? num("[SSH1] Port"));
  // A session that logs in with a key is imported with it as a key credential
  // (importExport), so it uses the key rather than asking for a password. The
  // key is the one set for all sessions while "Use Global Public Key" is on (as
  // it is by default; an older session without the setting uses its own key
  // file if it names one), else the session's own. Only when public-key auth is
  // in use: SecureCRT lists the methods in "SSH2 Authentications V2"; a session
  // without that list is taken as using it.
  let keyPath: string | undefined;
  if (protocol === "ssh") {
    const own = (get("Identity Filename V2") ?? get("Identity Filename") ?? "").trim();
    const useGlobal = get("Use Global Public Key");
    const key = useGlobal === "0" ? own : useGlobal === undefined ? own || globalKey : globalKey;
    const methods = get("SSH2 Authentications V2")?.trim();
    if (key && (!methods || methods.split(",").some((m) => m.trim().toLowerCase() === "publickey"))) keyPath = key;
  }
  // A password SecureCRT kept is not imported: the review says which sessions
  // will ask for one.
  const savedPassword = protocol !== "serial" && (get("Session Password Saved") === "1" || !!get("Password V2")?.trim() || !!get("Password")?.trim());
  add(out, "SecureCRT", { protocol, name, host, port, username: get("Username"), folder, options, keyPath, savedPassword, description: get("Description") }, protoName || undefined);
  // "Session:<folder/name>": reached through another session (a jump host).
  // Another firewall (a proxy set up in SecureCRT by name) has no counterpart.
  const firewall = (get("Firewall Name") ?? "").trim();
  if (firewall && !/^none$/i.test(firewall) && protocol === "ssh" && out.sessions.length > before)
    firewalls?.push({ session: out.sessions[before], name: firewall, via: /^session:(.+)$/i.exec(firewall)?.[1] });
}

/** A session SecureCRT reaches through another one ("Firewall Name" =
 * "Session:Jump/Bastion"). */
interface CrtFirewall {
  session: Session;
  /** The setting as written. */
  name: string;
  /** The session it goes through, for "Session:…". */
  via?: string;
}

/** Point each such session's jump host at the session its firewall names,
 * found among the imported ones by its path under Sessions (any case, either
 * slash). A firewall naming a session that is not imported (or not SSH) is
 * left out: the session then connects directly. The jump host is a security
 * option, applied only when the review keeps those. */
function linkCrtFirewalls(out: ParsedImport, firewalls: CrtFirewall[]) {
  if (!firewalls.length) return;
  const norm = (p: string) =>
    p
      .split(/[\\/]+/)
      .filter(Boolean)
      .join("/")
      .toLowerCase();
  // A session's path under Sessions: its folder without the import's root.
  const byPath = new Map(out.sessions.map((s) => [norm([...s.folder.split("/").slice(1), s.name].join("/")), s]));
  for (const { session, name, via } of firewalls) {
    const jump = via ? byPath.get(norm(via)) : undefined;
    if (!jump || jump === session || jump.protocol !== "ssh") {
      // Said in the review: it will connect directly and may not get through.
      (out.routeNotes ??= []).push({ sessionId: session.id, route: name });
      continue;
    }
    session.options.jumpHost = jumpHop(jump);
  }
}

/** Where SecureCRT's files are for a folder the user chose: its configuration
 * folder (with SSH2.ini, and what ${VDS_CONFIG_PATH} stands for), the folder to
 * scan for session files, and the session folders between Sessions and the
 * chosen one (kept in the imported folder names). The choice may be the
 * Sessions folder, a folder inside it, the configuration folder, or the
 * VanDyke folder above it. A session folder may itself be called "Sessions":
 * the real one is the one whose parent holds SSH2.ini. `exists` tells whether
 * a file is there. */
export async function locateSecureCrt(dir: string, exists: (path: string) => Promise<boolean>): Promise<{ configDir: string; scanDir: string; subFolders: string[] }> {
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  const at = parts.map((p, i) => (p.toLowerCase() === "sessions" ? i : -1)).filter((i) => i > 0);
  for (const i of at) if (await exists([...parts.slice(0, i), "SSH2.ini"].join("\\"))) return { configDir: parts.slice(0, i).join("\\"), scanDir: dir, subFolders: parts.slice(i + 1) };
  const base = parts.join("\\");
  for (const config of [base, `${base}\\Config`]) if (await exists(`${config}\\SSH2.ini`)) return { configDir: config, scanDir: `${config}\\Sessions`, subFolders: [] };
  // No SSH2.ini anywhere (a copied Sessions folder): the first "Sessions" in
  // the path, else the chosen folder itself.
  const i = at[0];
  return i ? { configDir: parts.slice(0, i).join("\\"), scanDir: dir, subFolders: parts.slice(i + 1) } : { configDir: base, scanDir: dir, subFolders: [] };
}

/** One session INI file. `rel` is its path under the Sessions folder.
 * `globalKey`: the key file SSH2.ini sets for all sessions. */
export function parseSecureCrtFiles(files: { rel: string; text: string }[], rootFolder = "SecureCRT", globalKey?: string): ParsedImport {
  const out = empty();
  const firewalls: CrtFirewall[] = [];
  for (const f of files) {
    const parts = f.rel.split("/");
    const file = parts.pop() ?? "";
    if (/^(__FolderData__|Default)\.ini$/i.test(file)) continue;
    const values = new Map<string, string>();
    // A list (Z:"Name"=<count in hex>) has its items on the lines after it,
    // each after a space: kept one per line.
    let list: { key: string; left: number; items: string[] } | null = null;
    for (const line of f.text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      if (list && list.left > 0 && line.startsWith(" ")) {
        list.items.push(line.slice(1));
        if (--list.left === 0) values.set(list.key, list.items.join("\n"));
        continue;
      }
      list = null;
      const m = line.match(/^([SDBZ]):"([^"]+)"=(.*)$/);
      if (!m) continue;
      if (m[1] === "Z") {
        const left = parseInt(m[3], 16) || 0;
        values.set(m[2], "");
        if (left > 0) list = { key: m[2], left, items: [] };
        continue;
      }
      values.set(m[2], m[1] === "D" ? String(parseInt(m[3], 16)) : m[3]);
    }
    if (!values.has("Protocol Name")) continue;
    crtSession(out, (k) => values.get(k), file.replace(/\.ini$/i, ""), joinFolder(rootFolder, ...parts), globalKey, firewalls);
  }
  linkCrtFirewalls(out, firewalls);
  return out;
}

/** SecureCRT "Export Settings" XML. Its SSH2 key holds the key file set for
 * all sessions. */
export function parseSecureCrtXml(xml: string, rootFolder = "SecureCRT"): ParsedImport {
  const out = empty();
  const doc = parseXml(xml);
  const top = (name: string) => [...doc.querySelectorAll("key")].find((k) => k.getAttribute("name") === name && k.parentElement?.tagName === "VanDyke");
  const sessions = top("Sessions");
  if (!sessions) return out;
  const ssh2 = new Map([...(top("SSH2")?.children ?? [])].map((v) => [v.getAttribute("name") ?? "", (v.textContent ?? "").trim()]));
  const globalKey = ssh2.get("Identity Filename V2") || ssh2.get("Identity Filename") || undefined;
  const walk = (node: Element, path: string[]) => {
    for (const child of [...node.children].filter((c) => c.tagName === "key")) {
      const name = child.getAttribute("name") ?? "";
      const values = new Map<string, string>();
      // An <array> holds one <string> per item: kept one per line.
      for (const v of child.children)
        if (v.tagName === "array") values.set(v.getAttribute("name") ?? "", [...v.children].map((i) => i.textContent ?? "").join("\n"));
        else if (v.tagName !== "key") values.set(v.getAttribute("name") ?? "", v.textContent ?? "");
      if (values.has("Protocol Name")) {
        if (name !== "Default") crtSession(out, (k) => values.get(k), name, joinFolder(rootFolder, ...path), globalKey, firewalls);
      } else walk(child, [...path, name]);
    }
  };
  const firewalls: CrtFirewall[] = [];
  walk(sessions, []);
  linkCrtFirewalls(out, firewalls);
  // The export's Files key holds the files its settings name, each as a Path
  // string and Contents in hex: kept for the key files the sessions use.
  const named = new Set((out.keyLinks ?? []).map((k) => k.keyPath));
  for (const file of [...(top("Files")?.children ?? [])].filter((c) => c.tagName === "key")) {
    const value = (name: string) => [...file.children].find((v) => v.getAttribute("name") === name)?.textContent?.trim() ?? "";
    const keyPath = value("Path");
    const hex = value("Contents").split(/\s+/).filter(Boolean);
    if (!named.has(keyPath) || !hex.length || hex.length > 64 * 1024 || hex.some((b) => !/^[0-9a-f]{2}$/i.test(b))) continue;
    (out.keyFiles ??= []).push({ keyPath, contents: hex.map((b) => parseInt(b, 16)) });
  }
  return out;
}

// ---- mRemoteNG --------------------------------------------------------------------------------

const MRNG_PROTOCOLS: Record<string, Protocol> = { rdp: "rdp", vnc: "vnc", ssh1: "ssh", ssh2: "ssh", telnet: "telnet" };
/** The settings an import takes that mRemoteNG lets a node inherit. */
const MRNG_INHERITED = ["Protocol", "Port", "Username", "Domain"] as const;
type MrngValues = Partial<Record<(typeof MRNG_INHERITED)[number], string>>;

export function parseMRemoteNg(xml: string, rootFolder = "mRemoteNG"): ParsedImport {
  const out = empty();
  const doc = parseXml(xml);
  const root = doc.documentElement;
  if (root.getAttribute("FullFileEncryption") === "true" || root.getAttribute("FullFileEncryption") === "True") {
    throw new Error("mRemoteNG 파일 전체가 암호화되어 있습니다. mRemoteNG의 옵션 → 보안에서 '전체 파일 암호화'를 끄고 저장한 뒤 다시 가져오세요");
  }
  // A connection (or folder) with InheritUsername="true" and so on takes that
  // value from the folder above it, which may itself inherit: a folder's
  // effective values are passed down the walk.
  const effective = (n: Element, above: MrngValues): MrngValues => {
    const v: MrngValues = {};
    for (const k of MRNG_INHERITED) v[k] = (n.getAttribute(`Inherit${k}`) ?? "").toLowerCase() === "true" ? above[k] : (n.getAttribute(k) ?? undefined);
    return v;
  };
  const walk = (node: Element, path: string[], above: MrngValues) => {
    for (const n of [...node.children].filter((c) => c.tagName === "Node")) {
      const name = n.getAttribute("Name") ?? "";
      const v = effective(n, above);
      if ((n.getAttribute("Type") ?? "").toLowerCase() === "container") {
        walk(n, [...path, name], v);
        continue;
      }
      const protocol = MRNG_PROTOCOLS[(v.Protocol ?? "").toLowerCase()] ?? null;
      add(
        out,
        "mRemoteNG",
        {
          protocol,
          name,
          host: n.getAttribute("Hostname") ?? "",
          port: v.Port,
          username: v.Username ?? "",
          folder: joinFolder(rootFolder, ...path),
          options: protocol === "rdp" && v.Domain ? { domain: v.Domain } : {},
        },
        v.Protocol,
      );
    }
  };
  walk(root, [], {});
  return out;
}

// ---- registry (.reg) and WinSCP.ini -----------------------------------------------------------

/** .reg / INI sections → name → values. Section names keep their path tail after `base`. */
function iniSections(text: string, base: RegExp): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      const m = sec[1].match(base);
      current = m ? new Map() : null;
      if (m && m[1]) sections.set(m[1], current!);
      continue;
    }
    if (!current) continue;
    // .reg: "Name"="value" / "Name"=dword:00000016 ; INI: Name=value
    const reg = line.match(/^"((?:[^"\\]|\\.)*)"=(?:"((?:[^"\\]|\\.)*)"|dword:([0-9a-fA-F]{8}))$/);
    if (reg) current.set(reg[1], reg[3] !== undefined ? String(parseInt(reg[3], 16)) : reg[2].replace(/\\(.)/g, "$1"));
    else {
      const eq = line.indexOf("=");
      if (eq > 0 && !line.startsWith(";")) current.set(line.slice(0, eq), line.slice(eq + 1));
    }
  }
  return sections;
}

/** PuTTY/WinSCP escape session names as %XX bytes, in UTF-8 or in the
 * system code page (CP949 on Korean Windows): decode the bytes, UTF-8 first. */
const unescapeName = (s: string) => {
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (const part of s.match(/%[0-9a-fA-F]{2}|[^%]+|%/g) ?? []) {
    if (/^%[0-9a-fA-F]{2}$/.test(part)) bytes.push(parseInt(part.slice(1), 16));
    else bytes.push(...enc.encode(part));
  }
  const raw = Uint8Array.from(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return new TextDecoder("euc-kr").decode(raw);
  }
};

/** "host", "host:port", "[v6]:port" or a bare IPv6 address (several colons, no port). */
function splitHostPort(address: string): [string, string | undefined] {
  const bracket = address.match(/^\[(.+)\](?::(\d+))?$/);
  if (bracket) return [bracket[1], bracket[2]];
  const colons = address.split(":").length - 1;
  if (colons === 1) {
    const [h, port] = address.split(":");
    return [h, port];
  }
  return [address, undefined];
}

/** An XML document, or an error when the file is malformed (the browser's
 * parser does not throw; it would silently return what it read so far). */
function parseXml(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const bad = doc.querySelector("parsererror");
  if (bad) throw new Error(`XML 파일이 손상되어 읽을 수 없습니다: ${(bad.querySelector("div")?.textContent ?? bad.textContent ?? "").trim().split("\n")[0]}`);
  return doc;
}

const PUTTY_PROTOCOLS: Record<string, Protocol> = { ssh: "ssh", telnet: "telnet", serial: "serial" };

/** PuTTY's Connection → Proxy settings as session options (proxy.ts). The
 * proxy's username and password are not taken: PuTTY keeps the password in
 * the registry in plain text, and BananaConn keeps secrets in the vault only.
 * SSH proxies (ProxyMethod 6–8) have no counterpart and are left out. */
function puttyProxy(v: Map<string, string>): Record<string, unknown> {
  const kind = ["", "socks4", "socks5", "http", "telnet", "local"][Number(v.get("ProxyMethod") ?? 0)] ?? "";
  if (!kind) return {};
  const o: Record<string, unknown> = {
    proxyType: kind,
    proxyHost: v.get("ProxyHost") ?? "",
    proxyPort: Number(v.get("ProxyPort") ?? 80) || 80,
    proxyExclude: v.get("ProxyExcludeList") ?? "",
    proxyLocal: v.get("ProxyLocalhost") === "1",
    proxyDns: ["no", "auto", "yes"][Number(v.get("ProxyDNS") ?? 1)] ?? "auto",
    // PuTTY: 0 yes, 1 no, 2 only until the session starts.
    proxyDiag: (v.get("ProxyLogToTerm") ?? "1") !== "1",
  };
  const command = v.get("ProxyTelnetCommand") ?? "";
  if (kind === "telnet" && command) o.proxyTelnetCommand = command;
  if (kind === "local") o.proxyLocalCommand = command;
  return o;
}

/** PuTTY's port forwards ("L8080=localhost:80,4R9000=127.0.0.1:3000,D1080";
 * a leading 4 or 6 limits the address family, a local address may come before
 * the port) as BananaConn's lines ("L 8080:localhost:80"). Entries in another
 * shape are left out. */
export function puttyForwards(text: string): string {
  const lines: string[] = [];
  for (const entry of text.split(",").map((e) => e.trim()).filter(Boolean)) {
    const m = /^[46]?([LRD])([^=\s]+)(?:=(\S*))?$/i.exec(entry);
    if (!m) continue;
    const kind = m[1].toUpperCase();
    const spec = kind === "D" ? m[2] : m[3] ? `${m[2]}:${m[3]}` : "";
    // One connecting would refuse would stop the session: leave it out.
    if (forwardSpecOk(spec)) lines.push(`${kind} ${spec}`);
  }
  return lines.join("\n");
}

/** Another program's name for a host's character set (PuTTY "CP949",
 * "EUC-KR") as a session's charset option (sessionEditor.ts CHARSETS,
 * charset.rs); undefined for UTF-8 and the ones with no counterpart here. */
export function importedCharset(name: string | undefined): string | undefined {
  const n = (name ?? "").toLowerCase().replace(/[\s_-]/g, "");
  if (/^(euckr|cp949|ms949|uhc|ksc5601|windows949|949\b)/.test(n)) return "euc-kr";
  if (/^(shiftjis|sjis|cp932|ms932|windows31j|932\b)/.test(n)) return "shift_jis";
  if (/^(gbk|gb2312|gb18030|euccn|cp936|ms936|936\b)/.test(n)) return "gbk";
  if (/^(big5|cp950|ms950|950\b)/.test(n)) return "big5";
  return undefined;
}

/** PuTTY's SSH settings that have a counterpart here: port forwards, agent
 * forwarding (both security options, kept only when the review keeps them),
 * compression and the keepalive interval (seconds; older versions: minutes). */
function puttySsh(v: Map<string, string>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  const forwards = puttyForwards(v.get("PortForwardings") ?? "");
  if (forwards) o.forwards = forwards;
  if (v.get("AgentFwd") === "1") o.agentForward = true;
  if (v.get("Compression") === "1") o.compression = true;
  const secs = Number(v.get("PingIntervalSecs") ?? 0) || Number(v.get("PingInterval") ?? 0) * 60;
  if (secs > 0 && secs <= 3600) o.keepalive = secs;
  return o;
}

/** PuTTY or KiTTY sessions from `reg export` text. */
export function parsePuttyReg(text: string, source: "PuTTY" | "KiTTY"): ParsedImport {
  const out = empty();
  const sections = iniSections(text, /\\Sessions\\([^\\]+)$/i);
  for (const [raw, v] of sections) {
    const name = unescapeName(raw);
    if (name === "Default Settings") continue;
    const proto = (v.get("Protocol") ?? "ssh").toLowerCase();
    const protocol = PUTTY_PROTOCOLS[proto] ?? null;
    const serial = protocol === "serial";
    // HostName may carry the user: "root@10.0.0.1".
    const hostName = v.get("HostName") ?? "";
    const at = hostName.lastIndexOf("@");
    const host = at > 0 ? hostName.slice(at + 1) : hostName;
    const username = v.get("UserName") || (at > 0 ? hostName.slice(0, at) : "");
    // PuTTY: parity 0 none / 1 odd / 2 even; stop bits in halves; flow 0 none,
    // 1 XON/XOFF (its default), 2 RTS/CTS.
    const parity = ["none", "odd", "even"][Number(v.get("SerialParity") ?? 0)] ?? "none";
    const flow = ({ "0": "none", "1": "software", "2": "hardware" } as Record<string, string>)[v.get("SerialFlowControl") ?? "1"] ?? "none";
    add(
      out,
      source,
      {
        protocol,
        name,
        host: serial ? (v.get("SerialLine") ?? "").toUpperCase() : host,
        port: v.get("PortNumber"),
        username,
        folder: source,
        options: serial
          ? { baud: Number(v.get("SerialSpeed") ?? 9600), dataBits: Number(v.get("SerialDataBits") ?? 8), parity, stopBits: Number(v.get("SerialStopHalfbits") ?? 2) >= 4 ? 2 : 1, flow, keyMode: "network" }
          : { ...puttyProxy(v), ...(protocol === "ssh" ? puttySsh(v) : {}) },
        // Window → Translation → "Remote character set".
        charset: v.get("LineCodePage"),
        // Connection → SSH → Auth → private key file (.ppk), linked as a key
        // credential on import like SecureCRT's.
        keyPath: protocol === "ssh" ? v.get("PublicKeyFile") : undefined,
      },
      proto,
    );
  }
  return out;
}

/** A path as WinSCP stores it: backslashes and colons written as %5C and %3A (other
 * %XX bytes with them). Left as it is without those, so a path with an
 * environment variable ("%USERPROFILE%\key.ppk") is not taken apart. */
const winScpPath = (s: string) => (/%(5C|3A)/i.test(s) ? unescapeName(s) : s);

/** WinSCP sessions from the registry export or WinSCP.ini ("Folder/Name" names). */
export function parseWinScp(text: string): ParsedImport {
  const out = empty();
  const sections = iniSections(text, /^(?:.*\\)?Sessions\\(.+)$/i);
  for (const [raw, v] of sections) {
    const full = unescapeName(raw);
    if (full === "Default Settings") continue;
    const parts = full.split("/");
    const name = parts.pop() ?? full;
    // FSProtocol: 0 SCP, 1 SFTP (SCP fallback), 2 SFTP, 5 FTP, 6 WebDAV, 7 S3. Ftps: 0 none, 1 implicit, 3 explicit.
    const fs = Number(v.get("FSProtocol") ?? 2);
    const ftps = Number(v.get("Ftps") ?? 0);
    const protocol: Protocol | null = fs === 5 ? (ftps ? "ftps" : "ftp") : fs <= 2 ? "sftp" : null;
    add(
      out,
      "WinSCP",
      {
        protocol,
        name,
        host: v.get("HostName") ?? "",
        port: v.get("PortNumber") ?? (protocol === "ftps" && ftps === 1 ? 990 : undefined),
        username: v.get("UserName"),
        folder: joinFolder("WinSCP", ...parts),
        options: protocol === "ftps" ? { ftpsMode: ftps === 1 ? "implicit" : "explicit" } : {},
        keyPath: protocol === "sftp" ? winScpPath(v.get("PublicKeyFile") ?? "") : undefined,
      },
      fs === 6 ? "WebDAV" : fs === 7 ? "S3" : undefined,
    );
  }
  return out;
}

// ---- Xshell -----------------------------------------------------------------------------------

export function parseXshellFiles(files: { rel: string; text: string }[]): ParsedImport {
  const out = empty();
  for (const f of files) {
    const parts = f.rel.split("/");
    const file = parts.pop() ?? "";
    const sections = iniSections(f.text, /^(.+)$/);
    const conn = sections.get("CONNECTION");
    if (!conn) continue;
    const proto = (conn.get("Protocol") ?? "").toUpperCase();
    const protocol: Protocol | null = proto === "SSH" ? "ssh" : proto === "TELNET" ? "telnet" : null;
    const auth = sections.get("CONNECTION:AUTHENTICATION");
    // UserKey names a key in Xshell's own key store (Tools → User Key
    // Manager), not a file: it cannot be linked, so the review says so.
    const userKey = protocol === "ssh" ? (auth?.get("UserKey") ?? "").trim() : "";
    add(
      out,
      "Xshell",
      {
        protocol,
        name: file.replace(/\.xsh$/i, ""),
        host: conn.get("Host") ?? "",
        port: conn.get("Port"),
        username: auth?.get("UserName"),
        folder: joinFolder("Xshell", ...parts),
        savedPassword: !!(auth?.get("Password") ?? "").trim(),
        keyNote: userKey ? "Xshell 키 저장소의 키입니다" : undefined,
      },
      proto || undefined,
    );
  }
  return out;
}

// ---- RDCMan and .rdp ----------------------------------------------------------------------------

export function parseRdcMan(xml: string): ParsedImport {
  const out = empty();
  const doc = parseXml(xml);
  const direct = (el: Element, tag: string) => [...el.children].find((c) => c.tagName === tag);
  const prop = (el: Element, tag: string) => (direct(el, "properties") ? direct(direct(el, "properties")!, tag) : direct(el, tag))?.textContent?.trim() ?? "";
  const walk = (node: Element, path: string[]) => {
    for (const child of node.children) {
      if (child.tagName === "group" || child.tagName === "file") walk(child, [...path, prop(child, "name")]);
      else if (child.tagName === "server") {
        const host = prop(child, "name");
        const creds = direct(child, "logonCredentials");
        const [hostOnly, port] = splitHostPort(host);
        const settings = direct(child, "connectionSettings");
        const settingsPort = settings ? direct(settings, "port")?.textContent?.trim() : undefined;
        add(out, "RDCMan", {
          protocol: "rdp",
          name: prop(child, "displayName") || host,
          host: hostOnly,
          port: port ?? settingsPort ?? 3389,
          username: creds ? (direct(creds, "userName")?.textContent ?? "") : "",
          folder: joinFolder("RDCMan", ...path),
          options: creds && direct(creds, "domain")?.textContent ? { domain: direct(creds, "domain")!.textContent!.trim() } : {},
        });
      }
    }
  };
  walk(doc.documentElement, []);
  return out;
}

export function parseRdpFiles(files: { rel: string; text: string }[]): ParsedImport {
  const out = empty();
  for (const f of files) {
    const parts = f.rel.split("/");
    const file = parts.pop() ?? "";
    const v = new Map<string, string>();
    for (const line of f.text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const m = line.match(/^([^:]+):[si]:(.*)$/);
      if (m) v.set(m[1].trim().toLowerCase(), m[2].trim());
    }
    const address = v.get("full address") ?? "";
    const [host, port] = splitHostPort(address);
    let user = v.get("username") ?? "";
    let domain = "";
    if (user.includes("\\")) [domain, user] = user.split("\\");
    add(out, "원격 데스크톱 파일", {
      protocol: "rdp",
      name: file.replace(/\.rdp$/i, ""),
      host,
      port: port ?? v.get("server port") ?? 3389,
      username: user,
      folder: joinFolder("RDP 파일", ...parts),
      options: domain ? { domain } : {},
    });
  }
  return out;
}

// ---- CSV ----------------------------------------------------------------------------------------

/** CSV records: a quoted field may contain the separator, "" and line breaks. */
function csvRecords(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) row.push(cur.trim()), (cur = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cur.trim());
      rows.push(row);
      row = [];
      cur = "";
    } else cur += c;
  }
  row.push(cur.trim());
  rows.push(row);
  return rows.filter((r) => r.some((c) => c));
}

// ---- OpenSSH client config (~/.ssh/config) ---------------------------------------------------

/** The keywords an imported session takes from an OpenSSH config. */
const SSH_CONFIG_KEYS = new Set([
  "hostname", "user", "port", "proxyjump", "identityfile", "forwardagent", "compression", "serveraliveinterval",
]);

/** Forward keywords; unlike the others, every one that applies is used. */
const SSH_FORWARDS: Record<string, "L" | "R" | "D"> = { localforward: "L", remoteforward: "R", dynamicforward: "D" };

/** One ssh_config forward ("8080 localhost:80", "127.0.0.1:8080 db:5432",
 * "1080") as a BananaConn line ("L 8080:localhost:80"). Unix socket paths and
 * a one-argument RemoteForward (a reverse SOCKS proxy) have no counterpart. */
function sshConfigForward(kind: "L" | "R" | "D", value: string): string | null {
  const [listen, target, ...rest] = value.split(/\s+/).filter(Boolean);
  if (!listen || rest.length) return null;
  if (kind === "D") return !target && forwardSpecOk(listen) ? `D ${listen}` : null;
  const spec = `${listen}:${target}`;
  return target?.includes(":") && forwardSpecOk(spec) ? `${kind} ${spec}` : null;
}

/** The SSH settings of one ssh_config host, as puttySsh reads PuTTY's. */
function sshConfigOptions(f: Record<string, string>, forwards: string[]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  if (forwards.length) o.forwards = forwards.join("\n");
  if (/^yes$/i.test(f.forwardagent ?? "")) o.agentForward = true;
  if (/^yes$/i.test(f.compression ?? "")) o.compression = true;
  const secs = Number(f.serveraliveinterval ?? 0);
  if (Number.isInteger(secs) && secs > 0 && secs <= 3600) o.keepalive = secs;
  return o;
}

/** An ssh_config Host pattern list against a host name, as ssh matches it:
 * case-insensitive, "*" and "?" wildcards, and a matching "!pattern" rules the
 * whole line out whatever else on it matches. */
function sshHostMatches(host: string, patterns: string[]): boolean {
  const name = host.toLowerCase();
  let matched = false;
  for (const p of patterns) {
    const negated = p.startsWith("!");
    const glob = (negated ? p.slice(1) : p).toLowerCase();
    const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
    if (!re.test(name)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/** The first line of an OpenSSH config this app exports (sshConfigText). */
export const SSH_EXPORT_HEADER = "# Exported from BananaConn ";

/** A session name made one Host word, as the export writes it: blanks to "-",
 * ssh's pattern characters and quotes left out. */
export function sshAliasWord(v: string): string {
  return v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().replace(/\s+/g, "-").replace(/[*?!,%"'#=]/g, "");
}

/** An exported block's "# folder/name" label read back: the split whose name
 * part makes the block's Host word (the word itself, or numbered "-2", "-3"
 * when two names came out the same). A name or folder may hold "/", so each
 * split is tried, the longest name first; none fits: undefined (a label edited
 * by hand, kept as the file has it). */
export function exportedLabel(label: string | undefined, alias: string, host = ""): { name: string; folder: string } | undefined {
  if (!label) return undefined;
  const a = alias.toLowerCase();
  const word = (w: string) => !!w && (a === w || (a.startsWith(`${w}-`) && /^\d+$/.test(a.slice(w.length + 1))));
  // A name that makes no word at all ("*") was written under its host's word.
  const fits = (name: string) => {
    const w = sshAliasWord(name).toLowerCase();
    return w ? word(w) : word(sshAliasWord(host).toLowerCase());
  };
  for (let i = -1; i < label.length; i = label.indexOf("/", i + 1)) {
    const name = label.slice(i + 1);
    if (fits(name)) return { name, folder: i < 0 ? "" : label.slice(0, i) };
    if (label.indexOf("/", i + 1) < 0) break;
  }
  return undefined;
}

/** OpenSSH client config (~/.ssh/config), read the way ssh reads it: every
 * Host block whose patterns match a host applies, in file order, and the first
 * value found for a keyword wins, so "Host *" defaults fill in only what is
 * left (and settings before the first Host apply to every host). One session
 * per name written literally on a Host line; wildcard patterns ("*", "web?")
 * and negations only contribute settings. "Match" blocks are conditional and
 * are left out. Keywords: HostName (with %h, the host's own name), User, Port,
 * ProxyJump (to the jump-host option, which the import review shows), and
 * IdentityFile (the private-key path, imported as a key credential so the
 * session logs in with the key). A key's passphrase and other secrets are never
 * imported. */
export function parseSshConfig(text: string): ParsedImport {
  const out = empty();
  type Block = { patterns: string[]; fields: Record<string, string>; forwards: string[]; label?: string };
  const blocks: Block[] = [{ patterns: ["*"], fields: {}, forwards: [] }];
  // A file this app exported (sshConfigText): each Host line has "# folder/name"
  // right above it, so the sessions come back with their own names and folders
  // and a re-import finds them instead of adding copies.
  const ours = text.replace(/^\uFEFF/, "").startsWith(SSH_EXPORT_HEADER);
  let comment: string | undefined;
  // The block settings go into; null inside a Match block.
  let cur: Block | null = blocks[0];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#")) {
      comment = line.replace(/^#\s?/, "");
      continue;
    }
    const above = comment;
    comment = undefined;
    if (!line) continue;
    // "Keyword value" or "Keyword=value"; a value may be quoted.
    const m = /^(\S+?)[\s=]+(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let value = m[2].trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (key === "host") {
      cur = { patterns: value.split(/\s+/).filter(Boolean), fields: {}, forwards: [], label: ours ? above : undefined };
      blocks.push(cur);
    } else if (key === "match") cur = null;
    else if (cur && key in SSH_FORWARDS) {
      const line = sshConfigForward(SSH_FORWARDS[key], value);
      if (line) cur.forwards.push(line);
    } else if (cur && SSH_CONFIG_KEYS.has(key) && !(key in cur.fields)) cur.fields[key] = value;
  }

  // Every name written literally on a Host line, once (ssh compares them
  // case-insensitively), in the order the file first names them.
  const names: string[] = [];
  const seen = new Set<string>();
  for (const b of blocks.slice(1))
    for (const p of b.patterns)
      if (!/[*?]/.test(p) && !p.startsWith("!") && !seen.has(p.toLowerCase())) {
        seen.add(p.toLowerCase());
        names.push(p);
      }

  // The block that names each one, for its exported label.
  const labelOf = new Map<string, string>();
  for (const b of blocks.slice(1)) if (b.label && b.patterns.length === 1 && !labelOf.has(b.patterns[0].toLowerCase())) labelOf.set(b.patterns[0].toLowerCase(), b.label);

  for (const name of names) {
    const f: Record<string, string> = {};
    const forwards: string[] = [];
    for (const b of blocks)
      if (sshHostMatches(name, b.patterns)) {
        for (const [k, v] of Object.entries(b.fields)) if (!(k in f)) f[k] = v;
        for (const line of b.forwards) if (!forwards.includes(line)) forwards.push(line);
      }
    // HostName takes "%h" (the name given) and "%%".
    const host = f.hostname ? f.hostname.replace(/%([h%])/g, (_m, c: string) => (c === "h" ? name : "%")) : name;
    const proxy = f.proxyjump && !/^none$/i.test(f.proxyjump) ? normalizeJumpHost(f.proxyjump) : "";
    // IdentityFile "none" disables key auth; "~" is expanded on import (importExport).
    const keyFile = f.identityfile && !/^none$/i.test(f.identityfile) ? f.identityfile : "";
    const own = exportedLabel(labelOf.get(name.toLowerCase()), name, host);
    add(out, "OpenSSH", {
      protocol: "ssh",
      name: own?.name ?? name,
      host,
      port: f.port,
      username: f.user,
      folder: own ? own.folder : "OpenSSH",
      options: { ...(proxy ? { jumpHost: proxy } : {}), ...sshConfigOptions(f, forwards) },
      keyPath: keyFile || undefined,
    });
  }
  return out;
}

const CSV_PROTOCOLS: Record<string, Protocol> = {
  ssh: "ssh", ssh2: "ssh", ssh1: "ssh", telnet: "telnet", rdp: "rdp", vnc: "vnc", sftp: "sftp", ftp: "ftp", ftps: "ftps", serial: "serial",
  // exportCsv writes every protocol, TFTP too: its own export must come back.
  tftp: "tftp",
};

/** CSV with a header row; columns are found by name (mRemoteNG's CSV export works too). */
export function parseCsv(text: string): ParsedImport {
  const out = empty();
  const body = text.replace(/^\uFEFF/, "");
  const head = body.split(/\r?\n/).find((l) => l.trim());
  if (!head) return out;
  const sep = [";", "\t", ","].map((s) => [s, head.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const records = csvRecords(body, sep);
  const cols = records[0].map((c) => c.toLowerCase().replace(/[\s_-]/g, ""));
  const col = (...names: string[]) => cols.findIndex((c) => names.includes(c));
  const at = { name: col("name", "이름", "sessionname"), host: col("host", "hostname", "address", "ip", "호스트"), port: col("port", "포트"), user: col("username", "user", "사용자"), proto: col("protocol", "type", "프로토콜"), folder: col("folder", "group", "path", "panel", "폴더"), domain: col("domain", "도메인") };
  if (at.host < 0) throw new Error("CSV 첫 줄에 호스트 열(Host, Hostname, Address 중 하나)이 있어야 합니다");
  for (const c of records.slice(1)) {
    // "'=x": the formula guard exportCsv (and other tools) put in front.
    const get = (i: number) => (i >= 0 ? c[i] ?? "" : "").replace(/^'(?='*[=+\-@\t\r])/, "");
    const proto = get(at.proto).toLowerCase() || "ssh";
    const protocol = CSV_PROTOCOLS[proto] ?? null;
    add(
      out,
      "CSV",
      { protocol, name: get(at.name), host: get(at.host), port: get(at.port), username: get(at.user), folder: joinFolder("CSV", get(at.folder)), options: protocol === "rdp" && get(at.domain) ? { domain: get(at.domain) } : {} },
      proto,
    );
  }
  return out;
}
