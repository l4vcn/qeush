export interface QuickCommand {
  id: string;
  name: string;
  command: string;
}

export interface QuickCommandTarget {
  paneId: string;
  sessionId: string;
  title: string;
  subtitle?: string;
}

type SendCommand = (sessionId: string, command: string, run: boolean, pauseBroadcast: boolean) => Promise<boolean>;

const KEY = "hopslate_quick_commands_v1";
export const QUICK_COMMAND_NAME_LIMIT = 40;
export const QUICK_COMMAND_LENGTH_LIMIT = 2048;
export const QUICK_COMMANDS_LIMIT = 60;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;
const senders = new Map<string, SendCommand>();
const contextReaders = new Map<string, () => string>();

export function validQuickCommand(name: string, command: string): boolean {
  return name.trim().length > 0 && name.length <= QUICK_COMMAND_NAME_LIMIT &&
    command.trim().length > 0 && command.length <= QUICK_COMMAND_LENGTH_LIMIT &&
    !CONTROL_CHARACTERS.test(name) && !CONTROL_CHARACTERS.test(command);
}

export function mentionsRemoveCommand(command: string): boolean {
  return /(?:^|[\s;&|("'`])(?:[^\s;&|("'`]+\/)?(?:rm|mkfs(?:\.[a-z0-9]+)?|dd|shutdown|reboot|poweroff|halt)(?=$|[\s;&|)"'`])|kill\s+-9\b|chmod\s+-R\s+777\b|:\(\)\s*\{/.test(
    command
  );
}

export function loadQuickCommands(): QuickCommand[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    const entries: QuickCommand[] = [];
    const ids = new Set<string>();
    for (const item of data) {
      if (!item || typeof item.id !== "string" || !item.id || ids.has(item.id) ||
        typeof item.name !== "string" || typeof item.command !== "string" ||
        !validQuickCommand(item.name, item.command)) continue;
      entries.push({ id: item.id, name: item.name, command: item.command });
      ids.add(item.id);
      if (entries.length === QUICK_COMMANDS_LIMIT) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export function saveQuickCommands(commands: QuickCommand[]) {
  localStorage.setItem(KEY, JSON.stringify(commands));
}

export function registerQuickCommandSender(paneId: string, send: SendCommand) {
  senders.set(paneId, send);
  return () => {
    if (senders.get(paneId) === send) senders.delete(paneId);
  };
}

export function registerTerminalContextReader(paneId: string, read: () => string) {
  contextReaders.set(paneId, read);
  return () => {
    if (contextReaders.get(paneId) === read) contextReaders.delete(paneId);
  };
}

export function readTerminalContext(paneId?: string): string {
  if (!paneId) return "";
  return contextReaders.get(paneId)?.() ?? "";
}

export async function sendQuickCommand(target: QuickCommandTarget, item: QuickCommand, run: boolean, pauseBroadcast: boolean) {
  if (!validQuickCommand(item.name, item.command)) return false;
  return await senders.get(target.paneId)?.(target.sessionId, item.command, run, pauseBroadcast) ?? false;
}

export async function sendAiCommand(paneId: string, sessionId: string, command: string, run: boolean) {
  const cleaned = command.replace(/\r/g, "").trim();
  if (!cleaned) return false;
  return await senders.get(paneId)?.(sessionId, cleaned, run, false) ?? false;
}
