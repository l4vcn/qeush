import { QUICK_COMMAND_LENGTH_LIMIT, validQuickCommand } from "./quickCommands";

interface CommandParameter {
  name: string;
  label: string;
  defaultValue?: string;
}

export interface PackedCommand {
  name: string;
  description: string;
  command: string;
  args: string[];
  parameters: CommandParameter[];
}

export interface CommandPack {
  version: 1;
  name: string;
  commands: PackedCommand[];
}

const STORAGE_KEY = "hopslate_command_packs_v1";
const INVALID_CHARACTERS = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;
const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const PARAMETER_ARGUMENT = /^\{\{([A-Za-z_][A-Za-z0-9_]{0,31})\}\}$/;
const EXECUTABLE = /^(?:[./]*[A-Za-z0-9_])[A-Za-z0-9_.+/-]*$/;
export const COMMAND_PACK_BYTES = 64 * 1024;
export const COMMAND_PACK_LIMIT = 12;
export const COMMAND_PARAMETER_LIMIT = 256;

export class CommandPackError extends Error {
  constructor(readonly reason: "format" | "command", readonly index?: number) {
    super(reason);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max: number, allowEmpty = false): value is string {
  return typeof value === "string" && value.length <= max && (allowEmpty || value.trim().length > 0) && !INVALID_CHARACTERS.test(value);
}

function decodeCommand(value: unknown): PackedCommand | undefined {
  const item = record(value);
  if (!item) return undefined;
  const { name, description, command, args = [], parameters = [] } = item;
  if (!text(name, 40) || !text(description, 200) || !text(command, 160) || !EXECUTABLE.test(command)
    || !Array.isArray(args) || args.length > 40 || !args.every((arg) => text(arg, 512, true))
    || !Array.isArray(parameters) || parameters.length > 8
    || command.length + args.join(" ").length > QUICK_COMMAND_LENGTH_LIMIT) return undefined;

  const used = new Set<string>();
  for (const arg of args) {
    const variable = PARAMETER_ARGUMENT.exec(arg)?.[1];
    if (variable) used.add(variable);
    else if (arg.includes("{{") || arg.includes("}}")) return undefined;
  }
  const fields: CommandParameter[] = [];
  for (const parameter of parameters) {
    const field = record(parameter);
    if (!field) return undefined;
    const { name, label, defaultValue } = field;
    if (typeof name !== "string" || !PARAMETER_NAME.test(name) || !used.delete(name) || !text(label, 50)
      || (defaultValue !== undefined && !text(defaultValue, COMMAND_PARAMETER_LIMIT))) return undefined;
    fields.push({ name, label: label.trim(), defaultValue });
  }
  if (used.size) return undefined;
  return { name: name.trim(), description: description.trim(), command, args, parameters: fields };
}

function decodePack(value: unknown): CommandPack {
  const pack = record(value);
  if (!pack || pack.version !== 1 || !text(pack.name, 60) || !Array.isArray(pack.commands)
    || pack.commands.length < 1 || pack.commands.length > 30) throw new CommandPackError("format");

  const names = new Set<string>();
  const commands = pack.commands.map((item, index) => {
    const command = decodeCommand(item);
    if (!command || names.has(command.name.toLowerCase())) throw new CommandPackError("command", index + 1);
    names.add(command.name.toLowerCase());
    return command;
  });
  return { version: 1, name: pack.name.trim(), commands };
}

export function parseCommandPack(raw: string): CommandPack {
  if (new TextEncoder().encode(raw).length > COMMAND_PACK_BYTES) throw new CommandPackError("format");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CommandPackError("format");
  }
  return decodePack(data);
}

export function commandPackKey(pack: CommandPack) {
  return pack.name.toLowerCase();
}

export function loadCommandPacks(): CommandPack[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw || raw.length > COMMAND_PACK_BYTES * COMMAND_PACK_LIMIT) return [];
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return [];
    const packs = new Map<string, CommandPack>();
    for (const entry of entries.slice(0, COMMAND_PACK_LIMIT)) {
      try {
        const pack = decodePack(entry);
        packs.set(commandPackKey(pack), pack);
      } catch {
        // Keep other valid packs if an entry was damaged.
      }
    }
    return [...packs.values()];
  } catch {
    return [];
  }
}

export function saveCommandPacks(packs: CommandPack[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(packs));
}

function shellArgument(value: string) {
  return /^[A-Za-z0-9_.,/:@%+=-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export function commandTemplate(command: PackedCommand) {
  return [command.command, ...command.args.map((arg) => PARAMETER_ARGUMENT.test(arg) ? arg : shellArgument(arg))].join(" ");
}

export function renderPackedCommand(command: PackedCommand, values: Record<string, string>): string | undefined {
  const resolved = new Map<string, string>();
  for (const { name } of command.parameters) {
    const value = Object.prototype.hasOwnProperty.call(values, name) ? values[name] : undefined;
    if (!text(value, COMMAND_PARAMETER_LIMIT)) return undefined;
    resolved.set(name, value);
  }
  const args = command.args.map((arg) => {
    const variable = PARAMETER_ARGUMENT.exec(arg)?.[1];
    return shellArgument(variable ? (resolved.get(variable) ?? "") : arg);
  });
  const rendered = [command.command, ...args].join(" ");
  return validQuickCommand(command.name, rendered) ? rendered : undefined;
}
