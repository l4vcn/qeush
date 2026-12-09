import type { TmuxSession } from "../types";

export function tmuxSessionLabel(session: TmuxSession): string {
  return session.name.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 120) || session.id;
}

export function tmuxFailure(message: string): "unavailable" | "attachFailed" | undefined {
  if (message.startsWith("TMUX_UNAVAILABLE")) return "unavailable";
  if (message.startsWith("TMUX_ATTACH_FAILED")) return "attachFailed";
  return undefined;
}
