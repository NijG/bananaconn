// The settings window's pages, in its menu's order: the settings draw the menu
// from them, and the help links "설정 → 터미널" to the page by its label.

import type { Settings } from "./store";

export const SETTINGS_PAGES = [
  { id: "general", label: "일반", icon: "Globe" },
  { id: "terminal", label: "터미널", icon: "SquareTerminal" },
  { id: "shortcuts", label: "단축키", icon: "Keyboard" },
  { id: "security", label: "보안", icon: "LockKeyhole" },
  { id: "session", label: "세션", icon: "Server" },
  { id: "risk", label: "위험 명령", icon: "ShieldAlert" },
  { id: "trigger", label: "트리거", icon: "Bell" },
  { id: "ai", label: "AI", icon: "Sparkles" },
  { id: "log", label: "로그", icon: "ScrollText" },
  { id: "update", label: "업데이트", icon: "RefreshCw" },
] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number]["id"];

/** A toast's way back to a setting that "다시 묻지 않기" just turned off: the
 * settings opened on it (its page shown, it flashed and focused). */
export const settingLink = (field: keyof Settings) => ({
  label: "설정 열기",
  run: () => void import("./settings").then((m) => m.openSettings(undefined, undefined, field)),
});
