// "세션 편집" on a failed connection's card (terminal, RDP, VNC).

import { icon } from "../icons";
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
