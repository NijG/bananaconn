// Built-in VNC viewer: noVNC rendering into the tab, connected through the
// backend's loopback WebSocket relay.

import RFB from "@novnc/novnc";
import { api } from "../api";
import { readClipboard, writeClipboard } from "../clipboard";
import { icon } from "../icons";
import { endpoint, endpointParts, PROTOCOLS, type Session } from "../model";
import { contextMenu, errorText, esc, h, promptDialog, toast, setPressed, viewEndpointHtml } from "../ui";
import { notesButton } from "../sessionNotes";
import { FULLSCREEN_BUTTON, toggleFullscreen } from "../fullscreen";
import { checkConnectionButton, editSessionButton } from "./editAfterFail";
import { patchSession, state, takeSavedSession } from "../store";

type Quality = "fast" | "balanced" | "sharp";
/** [JPEG quality, zlib compression] asked of the server. */
/** Speed first by default: blocky JPEG and strong compression send far less. */
const QUALITY: Record<Quality, [number, number]> = { fast: [2, 6], balanced: [6, 2], sharp: [8, 1] };
const ENCODING_NAMES: Record<number, string> = {
  0: "Raw (무압축)", 1: "CopyRect", 2: "RRE", 5: "Hextile", 6: "Zlib", 7: "Tight", 16: "ZRLE", 21: "JPEG", 50: "H.264", [-260]: "TightPNG",
};
import { GatewayLink } from "../tunnels";
import { desktopHost, ViewAi } from "../ai/viewAi";
import { detectFileProtocol, fileSessionFor, fileTransferBlockedReason } from "../transfer";
import { tr, userText } from "../i18n";
import { STATE_TEXT, type StatusInfo, type View, type ViewState, type Workspace } from "../workspace";

export class VncView implements View {
  /** The session's notes button in the bar. */
  private notes: ReturnType<typeof notesButton>;
  el: HTMLElement;
  state: ViewState = "connecting";
  private rfb: RFB | null = null;
  /** Connections that have already ended: noVNC logs an error when one is told
   * to disconnect again. */
  private ended = new WeakSet<RFB>();
  private proxyId = crypto.randomUUID();
  private screen: HTMLElement;
  private overlay: HTMLElement;
  private desktopName = "";
  private scale: boolean;
  private viewOnly: boolean;
  private disposed = false;
  private ai: ViewAi;
  /** The last attempt failed authentication. */
  private authFailed = false;
  /** The user gave this attempt up (cancelled its user name or password
   * question, or the gateway's login): not a failure in its history. */
  private gaveUp = false;
  /** A refusal the server explained (not a wrong password). */
  private securityReason = "";
  /** What the server said when it refused the password ("Authentication failed"). */
  private authReason = "";
  /** Prompt for the password even if a credential is stored. */
  private askPassword = false;

  /** Tunnel through the session's SSH gateway, if it has one. */
  private gateway: GatewayLink;

  constructor(
    private session: Session,
    private ws: Workspace,
    private openSession: (s: Session) => void,
    private openFiles: (s: Session, beside?: View) => void,
  ) {
    this.gateway = new GatewayLink(session, 5900);
    const p = PROTOCOLS.vnc;
    this.scale = session.options.scale !== false;
    this.viewOnly = !!session.options.viewOnly;
    this.el = h(
      "div",
      { class: "view vnc-view" },
      `<div class="view-bar">
         <span class="proto-chip" style="--proto:${p.color}">${icon(p.icon, 14)}${p.label}</span>
         ${viewEndpointHtml(endpointParts(session))}
         <span class="view-state" data-state></span>
         <div class="view-actions">
           <button class="tool" data-act="scale">${icon("Maximize2", 15)}<span>맞춤</span></button>
           <button class="tool" data-act="viewonly">${icon("Eye", 15)}<span>보기 전용</span></button>
           ${FULLSCREEN_BUTTON()}
           <span class="tool-sep"></span>
           <button class="tool" data-act="paste" data-live title="내 클립보드 내용을 원격으로 보내기">${icon("Copy", 15)}<span>클립보드 보내기</span></button>
           <button class="tool" data-act="cad" data-live title="Ctrl+Alt+Del 보내기">${icon("Keyboard", 15)}<span>Ctrl+Alt+Del</span></button>
           <button class="tool" data-act="quality" title="화질과 속도 (JPEG 화질·압축)">${icon("Gauge", 15)}<span data-quality-label></span></button>
           <button class="tool" data-act="stats" title="전송 상태: 서버가 쓰는 인코딩, 초당 갱신, 받는 양">${icon("Activity", 15)}<span>상태</span></button>
           <button class="tool" data-act="files" title="이 PC와 파일 주고받기 (원격 PC의 SSH는 SFTP, 아니면 FTP로 자동 연결)">${icon("FolderLock", 15)}<span>파일 전송</span></button>
           <button class="tool" data-act="ai" title="AI: 화면 설명·캡처·대화">${icon("Sparkles", 15)}<span>AI</span></button>
           <button class="tool" data-act="reconnect" title="다시 연결">${icon("RotateCw", 15)}<span class="minor">다시 연결</span></button>
         </div>
       </div>
       <div class="vnc-screen"></div>
       <div class="view-overlay" hidden></div>`,
    );
    this.screen = this.el.querySelector(".vnc-screen")!;
    this.ai = new ViewAi(
      this.el,
      desktopHost({
        key: `vnc:${endpoint(session)}`,
        system: "a computer seen through VNC; the engineer can attach screenshots of its screen",
        names: () => [session.host, session.name, session.username, this.desktopName],
        // Only while connected: after a drop the canvas still holds the last
        // frame, which a copy or the AI would take for the screen now.
        canvas: () => (this.state === "connected" ? this.screen.querySelector("canvas") : null),
        focus: () => this.rfb?.focus(),
      }),
      () => {},
      () => [{ label: "AI가 명령을 실행하도록 SSH 연결…", icon: "SquareTerminal", action: () => void import("../ai/sshSetup").then((m) => m.openSshSetup(this.session, this.openSession)) }],
    );
    this.overlay = this.el.querySelector(".view-overlay")!;
    // The saved session's notes, while it has any (sessionNotes.ts).
    this.notes = notesButton(session.id, (s) => this.ws.editHandler?.(s));
    this.el.querySelector(".view-actions")!.prepend(this.notes.el);
    this.el.querySelector(".view-actions")!.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (act === "scale") this.setScale(!this.scale);
      if (act === "viewonly") this.setViewOnly(!this.viewOnly);
      if (act === "ai") return this.ai.menu(this.el.querySelector<HTMLElement>('[data-act="ai"]')!);
      if (act === "files") return void this.transferFiles();
      if (act === "cad") this.rfb?.sendCtrlAltDel();
      if (act === "paste") this.pasteClipboard();
      if (act === "reconnect") this.reconnect();
      if (act === "quality") this.qualityMenu();
      if (act === "stats") this.toggleStats();
      if (act === "fullscreen") toggleFullscreen();
    });
    this.syncToggles();
    this.applyQuality();
    this.connect();
  }

  title() {
    return this.session.name || this.desktopName || endpoint(this.session);
  }

  // ---- quality ------------------------------------------------------------------------

  private get quality(): Quality {
    const q = this.session.options.vncQuality;
    return q === "balanced" || q === "sharp" ? q : "fast";
  }

  /** JPEG quality (0-9) and zlib compression (0-9) the server is asked for:
   * lower quality and more compression for slow links, the reverse on a LAN
   * (less work for both ends). Applies at once to a running connection. */
  private applyQuality(rfb: RFB | null = this.rfb) {
    const [quality, compression] = QUALITY[this.quality];
    if (rfb) {
      rfb.qualityLevel = quality;
      rfb.compressionLevel = compression;
    }
    const label = this.el.querySelector<HTMLElement>("[data-quality-label]");
    if (label) label.textContent = { fast: "화질: 빠르게", balanced: "화질: 보통", sharp: "화질: 선명" }[this.quality];
  }

  private qualityMenu() {
    const r = this.el.querySelector<HTMLElement>('[data-act="quality"]')!.getBoundingClientRect();
    const item = (q: Quality, label: string) => ({
      label,
      checked: this.quality === q,
      action: () => {
        this.session.options.vncQuality = q;
        if (!this.session.id.startsWith("quick-")) patchSession(this.session.id, {}, { vncQuality: q }).catch(() => {});
        this.applyQuality();
      },
    });
    contextMenu(r.left, r.bottom + 4, [
      item("fast", "빠르게 (기본): 색·화질을 낮추고 최대한 압축"),
      item("balanced", "보통"),
      item("sharp", "선명하게: 압축을 줄여 사내망에서 빠르게"),
    ]);
  }

  // ---- status view --------------------------------------------------------------------

  /** Rectangles drawn per encoding (noVNC's decoders, counted as they finish). */
  private rects = new Map<number, number>();

  private countRects(rfb: RFB) {
    const decoders = (rfb as unknown as { _decoders?: Record<string, { decodeRect: (...a: unknown[]) => boolean }> })._decoders;
    if (!decoders) return;
    for (const [enc, decoder] of Object.entries(decoders)) {
      const decode = decoder.decodeRect.bind(decoder);
      decoder.decodeRect = (...args: unknown[]) => {
        const done = decode(...args);
        if (done) this.rects.set(Number(enc), (this.rects.get(Number(enc)) ?? 0) + 1);
        return done;
      };
    }
  }

  private statsBox: HTMLElement | null = null;
  private statsTimer = 0;

  private toggleStats() {
    if (this.statsBox) {
      clearInterval(this.statsTimer);
      this.statsBox.remove();
      this.statsBox = null;
    } else {
      this.statsBox = h("div", { class: "rdp-keylog" }, "<b>전송 상태</b>: 측정 중…");
      this.screen.appendChild(this.statsBox);
      let lastBytes = -1;
      let lastRects = new Map(this.rects);
      const tick = async () => {
        const bytes = await api.vncProxyStats(this.proxyId).catch(() => 0);
        const box = this.statsBox;
        if (!box) return;
        const rate = lastBytes < 0 ? 0 : (bytes - lastBytes) / 1024;
        lastBytes = bytes;
        const parts = [...this.rects].map(([enc, n]) => {
          const per = n - (lastRects.get(enc) ?? 0);
          return `${ENCODING_NAMES[enc] ?? enc} ${per}/초 (누적 ${n})`;
        });
        lastRects = new Map(this.rects);
        box.innerHTML = `<b>전송 상태</b><div>받는 양: ${rate >= 1024 ? (rate / 1024).toFixed(1) + " MB" : rate.toFixed(0) + " KB"}/초 · 화질 ${QUALITY[this.quality].join("/")}</div><div>인코딩별 갱신: ${esc(parts.join(" · ") || "아직 없음")}</div>`;
      };
      tick();
      this.statsTimer = window.setInterval(tick, 1000);
    }
    setPressed(this.el.querySelector('[data-act="stats"]'), !!this.statsBox);
  }

  status(): StatusInfo {
    return { protocol: "vnc", endpoint: endpoint(this.session), state: this.state, detail: this.desktopName && userText(this.desktopName) };
  }

  focus() {
    this.rfb?.focus();
  }

  private setState(s: ViewState) {
    this.state = s;
    const el = this.el.querySelector<HTMLElement>("[data-state]")!;
    // The same word as the status bar's (it said "끊김" here, "종료됨" there).
    el.textContent = STATE_TEXT[s];
    el.dataset.state = s;
    this.syncLive();
    this.ws.changed();
  }

  private async connect() {
    this.setState("connecting");
    this.authFailed = false;
    this.gaveUp = false;
    this.securityReason = "";
    this.authReason = "";
    this.overlay.hidden = false;
    this.overlay.innerHTML = `<div class="overlay-card"><div class="spinner"></div><h3 data-i18n-skip>${esc(endpoint(this.session))}</h3><p>VNC 서버에 연결하는 중...</p></div>`;
    const proxyId = this.proxyId;
    try {
      const tunnelPort = await this.gateway.port();
      if (this.disposed || proxyId !== this.proxyId) return;
      if (tunnelPort === null) {
        this.gaveUp = true;
        this.setState("closed");
        return this.showClosed("SSH 게이트웨이 연결을 취소했습니다.");
      }
      const { url } = tunnelPort
        ? await api.vncProxyStart(proxyId, "127.0.0.1", tunnelPort)
        : await api.vncProxyStart(proxyId, this.session.host, this.session.port ?? 5900);
      // Closed or reconnected while the relay was starting.
      if (this.disposed || proxyId !== this.proxyId) {
        api.vncProxyStop(proxyId).catch(() => {});
        return;
      }
      const rfb = new RFB(this.screen, url, { wsProtocols: ["binary"], shared: true });
      // Events from a replaced connection must not touch the current one.
      const live = () => this.rfb === rfb;
      rfb.scaleViewport = this.scale;
      rfb.clipViewport = !this.scale;
      rfb.viewOnly = this.viewOnly;
      rfb.focusOnClick = true;
      rfb.background = "#0d1017";
      this.applyQuality(rfb);
      this.countRects(rfb);
      // noVNC lets go of held keys only when the whole window loses focus;
      // clicking another tab or a toolbar button left Ctrl or Shift down on
      // the remote PC. Released as the screen loses focus too (as RDP does).
      const keyboard = (rfb as unknown as { _keyboard?: { _target?: EventTarget; _allKeysUp?: () => void } })._keyboard;
      keyboard?._target?.addEventListener("blur", () => live() && keyboard._allKeysUp?.());
      // The browser may hand the screen canvas back blank after a GPU reset
      // (display change, driver update, long sleep); noVNC draws only what
      // changes, so the rest stayed blank. Drawn again whole (redrawAll).
      (keyboard?._target as HTMLCanvasElement | undefined)?.addEventListener("contextrestored", () => live() && this.redrawAll(rfb));
      rfb.addEventListener("connect", () => {
        if (!live()) return;
        this.overlay.hidden = true;
        this.setState("connected");
      });
      rfb.addEventListener("disconnect", (e: Event) => {
        this.ended.add(rfb);
        if (!live()) return;
        const clean = (e as CustomEvent<{ clean: boolean }>).detail?.clean;
        // The user cancelled the sign-in: not a failure to reach the server.
        if (this.state === "connecting" && this.gaveUp) {
          this.setState("closed");
          this.showClosed("로그인 정보 입력을 취소했습니다.");
        } else if (this.state === "connecting" && this.authFailed)
          this.fail("VNC 비밀번호가 올바르지 않습니다. 다시 시도하면 비밀번호를 새로 묻습니다.", this.authReason);
        else if (this.state === "connecting") {
          // The relay knows why the server could not be reached (refused,
          // no answer, unknown host); noVNC only sees the socket close.
          const id = this.proxyId;
          void api
            .vncProxyError(id)
            .catch(() => null)
            .then((why) => {
              if (!live() || id !== this.proxyId) return;
              const detail = this.securityReason ? `VNC 서버가 연결을 거부했습니다: ${this.securityReason}` : why;
              this.fail(detail || "VNC 서버에 연결하지 못했습니다. 호스트와 포트를 확인하세요.");
              // Not reached at its port: VNC's display numbering is the usual slip.
              if (!this.securityReason)
                this.overlay.querySelector(".overlay-card h3")?.insertAdjacentHTML(
                  "afterend",
                  `<p class="muted small">VNC 디스플레이 번호를 쓰는 서버는 포트가 5900 + 번호입니다 (:1이면 5901). 세션 편집기나 빠른 연결에 주소:1처럼 적으면 포트로 바꿔 넣습니다.</p>`,
                );
            });
        }
        else {
          this.setState("closed");
          this.showClosed(clean ? "연결이 종료되었습니다" : "연결이 예기치 않게 끊어졌습니다");
        }
      });
      rfb.addEventListener("credentialsrequired", (e: Event) => live() && void this.provideCredentials(rfb, e as CustomEvent<{ types: string[] }>));
      rfb.addEventListener("securityfailure", (e: Event) => {
        if (!live()) return;
        const reason = (e as CustomEvent<{ reason?: string }>).detail?.reason;
        // A refusal for another reason ("Too many security failures", an
        // unsupported security type) is not a wrong password: say what the
        // server said and keep the stored password.
        if (reason && /too many|unsupported|not supported|no matching|blacklist/i.test(reason)) {
          this.securityReason = reason;
          return;
        }
        // The stored password is wrong: ask on the next attempt instead of
        // reusing it forever.
        // Said on the card the disconnect brings (with the server's words), not in a toast beside it.
        this.authFailed = true;
        this.askPassword = true;
        this.authReason = reason ?? "";
      });
      rfb.addEventListener("desktopname", (e: Event) => {
        if (!live()) return;
        this.desktopName = (e as CustomEvent<{ name: string }>).detail.name;
        this.ws.changed();
      });
      rfb.addEventListener("clipboard", (e: Event) => live() && void writeClipboard((e as CustomEvent<{ text: string }>).detail.text));
      this.rfb = rfb;
    } catch (err) {
      if (this.disposed || proxyId !== this.proxyId) return;
      this.fail(errorText(err));
    }
  }

  /** The whole remote screen drawn again: from noVNC's own copy of it (its
   * display's back buffer, all marked changed and flipped onto the canvas),
   * and asked of the server whole as well (a non-incremental
   * FramebufferUpdateRequest, RFC 6143 §7.5.3), in case that copy was lost
   * with the canvas. noVNC 1.7 internals, each checked before use. */
  private redrawAll(rfb: RFB) {
    const r = rfb as unknown as {
      _display?: { width: number; height: number; _damage?: (x: number, y: number, w: number, h: number) => void; flip?: () => void };
      _sock?: unknown;
      _fbWidth?: number;
      _fbHeight?: number;
      _rfbConnectionState?: string;
    };
    try {
      const d = r._display;
      if (d?._damage && d.flip) {
        d._damage(0, 0, d.width, d.height);
        d.flip();
      }
      const request = (RFB as unknown as { messages?: { fbUpdateRequest?: (sock: unknown, incremental: boolean, x: number, y: number, w: number, h: number) => void } }).messages?.fbUpdateRequest;
      if (request && r._sock && r._rfbConnectionState === "connected" && r._fbWidth && r._fbHeight) request(r._sock, false, 0, 0, r._fbWidth, r._fbHeight);
    } catch {
      // A noVNC without these: the screen fills in as it changes.
    }
  }

  // `rfb` is the connection that asked for credentials. The dialogs below await,
  // and a reconnect/teardown can replace this.rfb meanwhile, so act only on the
  // requesting connection and bail if it is no longer the current one — otherwise
  // a cancel would disconnect the new connection, or old credentials would be
  // sent to a fresh one.
  private async provideCredentials(rfb: RFB, e: CustomEvent<{ types: string[] }>) {
    const types = e.detail?.types ?? ["password"];
    // macOS Screen Sharing, VeNCrypt Plain and UltraVNC MS-Logon also want a
    // user name: the session's, else the stored credential's, else ask.
    let username = "";
    if (types.includes("username")) {
      username = this.session.username || state.credentials.find((c) => c.id === this.session.credentialId)?.username || "";
      if (!username) {
        const res = await promptDialog({ title: "VNC 사용자 이름", label: `${userText(this.session.host)} 의 사용자 이름`, icon: "User", confirm: "다음" });
        if (rfb !== this.rfb) return;
        if (!res) {
          this.gaveUp = true;
          this.end(rfb);
          return;
        }
        username = res.value.trim();
      }
    }
    let password: string | null = null;
    if (this.session.credentialId && !this.askPassword) {
      try {
        password = await api.vaultReveal(this.session.credentialId);
      } catch {
        password = null;
      }
    }
    if (password === null) {
      const res = await promptDialog({
        title: "VNC 비밀번호",
        label: `${userText(this.session.host)} 의 VNC 비밀번호`,
        type: "password",
        icon: "KeyRound",
        confirm: "연결",
      });
      if (rfb !== this.rfb) return;
      if (!res) {
        this.gaveUp = true;
        this.end(rfb);
        return;
      }
      password = res.value;
    }
    if (rfb !== this.rfb) return;
    const creds: { username?: string; password: string; target?: string } = { password };
    if (types.includes("username")) creds.username = username;
    if (types.includes("target")) creds.target = "";
    rfb.sendCredentials(creds);
  }

  /** `refused`: what the server said when it turned the login down. */
  private fail(msg: string, refused?: string) {
    this.setState("error");
    this.showClosed(msg, refused);
  }

  historyEnd(): "closed" | null {
    return this.gaveUp ? "closed" : null;
  }

  private showClosed(msg: string, refused?: string) {
    this.overlay.hidden = false;
    this.overlay.innerHTML = `<div class="overlay-card">${icon("WifiOff", 26)}<h3>${esc(msg)}</h3>
      ${refused ? `<p class="key-issue refused">${icon("TriangleAlert", 12)}<span>서버가 로그인을 거부한 이유:</span> <span data-i18n-skip>${esc(refused)}</span></p>` : ""}
      <div class="row"><button class="btn btn-primary" data-o="re">${icon("RotateCw", 15)}다시 연결</button></div></div>`;
    this.overlay.querySelector('[data-o="re"]')!.addEventListener("click", () => this.reconnect());
    // A failure (not a closed session): its address, port or password is fixed in the editor.
    const edit = this.state === "error" && editSessionButton(this.session.id, () => this.el.isConnected && this.reconnect());
    if (edit) this.overlay.querySelector(".overlay-card .row")!.append(edit);
    if (this.state === "error" && !refused) this.overlay.querySelector(".overlay-card .row")!.append(checkConnectionButton(this.session));
  }

  private setScale(on: boolean) {
    this.scale = on;
    if (this.rfb) {
      this.rfb.scaleViewport = on;
      this.rfb.clipViewport = !on;
    }
    this.syncToggles();
  }

  private setViewOnly(on: boolean) {
    this.viewOnly = on;
    if (this.rfb) this.rfb.viewOnly = on;
    this.syncToggles();
  }

  private syncToggles() {
    const scale = this.el.querySelector<HTMLElement>('[data-act="scale"]');
    setPressed(scale, this.scale);
    if (scale) scale.title = this.scale ? "지금 창에 맞춰 보는 중 · 누르면 실제 크기(1:1)로 봅니다" : "지금 실제 크기(1:1)로 보는 중 · 누르면 창에 맞춥니다";
    const viewOnly = this.el.querySelector<HTMLElement>('[data-act="viewonly"]');
    setPressed(viewOnly, this.viewOnly);
    if (viewOnly) viewOnly.title = this.viewOnly ? "보기 전용: 입력을 보내지 않는 중 · 누르면 다시 조작합니다" : "보기 전용으로 바꾸기 (마우스·키보드 입력을 원격에 보내지 않음)";
    this.syncLive();
  }

  /** Keys and text for the remote screen: only while there is one and it
   * takes input (view-only drops them: they did nothing, and the paste said
   * "보냈습니다"). */
  private syncLive() {
    this.el.querySelectorAll<HTMLButtonElement>("[data-live]").forEach((b) => (b.disabled = this.state !== "connected" || this.viewOnly));
  }

  /** RFB itself has no file transfer (TightVNC and UltraVNC each add their own).
   * Files go to the same PC over SFTP when it runs SSH, or FTP when it runs an
   * FTP server, reusing this session's account — no separate entry. The browser
   * opens in a pane beside this one. A PC with neither is not covered. */
  private async transferFiles() {
    const blocked = fileTransferBlockedReason(this.session);
    if (blocked) return toast(blocked, "error", 7000);
    const host = this.session.host.trim();
    toast(tr("파일 전송 서버를 찾는 중…"), "info", 1500);
    const proto = await detectFileProtocol(host);
    if (this.disposed) return;
    if (!proto) {
      return toast(tr("파일을 주고받을 방법을 찾지 못했습니다. 원격 PC에 SSH(22) 또는 FTP(21) 서버가 필요합니다."), "error", 7000);
    }
    this.openFiles(fileSessionFor(this.session, proto), this);
  }

  private async pasteClipboard() {
    const text = await readClipboard();
    if (!text) return toast("클립보드가 비어 있습니다", "warn");
    this.rfb?.clipboardPasteFrom(text);
    toast("클립보드 내용을 원격 컴퓨터로 보냈습니다. 원격에서 붙여넣기 하세요.", "success");
  }

  reconnect() {
    this.teardown();
    this.proxyId = crypto.randomUUID();
    const credential = this.session.credentialId;
    if (takeSavedSession(this.session)) this.ws.changed();
    // A different saved login was chosen after a wrong one: use it, not the prompt.
    if (this.session.credentialId !== credential) this.askPassword = false;
    this.connect();
  }

  /** Closes `rfb` unless it has already ended. */
  private end(rfb: RFB | null) {
    try {
      if (rfb && !this.ended.has(rfb)) rfb.disconnect();
    } catch {
      /* already closed */
    }
  }

  private teardown() {
    this.end(this.rfb);
    this.rfb = null;
    // Clearing the screen detaches the stats box; stop its 1 Hz poll too, or it
    // would keep calling the backend forever against a dead proxy after reconnect.
    if (this.statsBox) {
      clearInterval(this.statsTimer);
      this.statsBox = null;
      setPressed(this.el.querySelector('[data-act="stats"]'), false);
    }
    // A new connection's counts start from nothing.
    this.rects.clear();
    this.screen.innerHTML = "";
    api.vncProxyStop(this.proxyId).catch(() => {});
  }

  dispose() {
    this.notes.dispose();
    this.ai.dispose();
    this.disposed = true;
    clearInterval(this.statsTimer);
    this.state = "closed";
    this.teardown();
    this.gateway.close();
  }
}
