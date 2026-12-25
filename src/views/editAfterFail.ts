// "세션 편집" and "연결 확인" on a failed connection's card (terminal, RDP, VNC).

import { icon } from "../icons";
import type { Session } from "../model";
import { state } from "../store";
import { h } from "../ui";

/** A button that opens the saved session's editor, where the address or login
 * the card points at is fixed; "저장 후 연결" there retries this tab with it
 * (`retry`), not another tab. null for a quick connection: nothing saved. */
export function editSessionButton(sessionId: string, retry: () => void): HTMLButtonElement | null {
  if (!state.sessions.some((s) => s.id === sessionId)) return null;
  const btn = h("button", { class: "btn", type: "button" });
  btn.innerHTML = `${icon("Pencil", 15)}세션 편집`;
  btn.addEventListener("click", async () => {
    const saved = state.sessions.find((s) => s.id === sessionId);
    if (!saved) return;
    const res = await (await import("../sessionEditor")).editSession(saved);
    if (res?.connect) retry();
  });
  return btn;
}

/** "연결 확인" on a card of a connection that never got through: whether this
 * PC reaches the host's port at all (nothing listening, no answer), said on the
 * card above its buttons, the session as it is saved now. The same check as
 * the session editor's (nettools.ts checkReachable, which also says when a
 * proxy, jump host or gateway leaves nothing to check directly). */
export function checkConnectionButton(session: Session): HTMLButtonElement {
  const btn = h("button", { class: "btn", type: "button", title: "이 PC에서 호스트의 포트에 바로 접속해 봅니다" });
  btn.innerHTML = `${icon("Activity", 15)}연결 확인`;
  btn.addEventListener("click", async () => {
    const card = btn.closest(".overlay-card");
    if (!card) return;
    let out = card.querySelector<HTMLElement>("[data-check-result]");
    if (!out) {
      out = h("p", { class: "check-result", role: "status", "aria-live": "polite", "data-check-result": "" });
      card.querySelector(".row")?.before(out);
    }
    const line = out;
    btn.disabled = true;
    try {
      const { checkReachable } = await import("../nettools");
      await checkReachable(state.sessions.find((s) => s.id === session.id) ?? session, (kind, text) => {
        line.dataset.kind = kind;
        line.textContent = text;
      });
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}
