import { Channel, invoke } from "@tauri-apps/api/core";
import { IS_WINDOWS } from "./platform";
import type {
  FileEntry,
  FolderEntry,
  HostEntry,
  HostKeyChallenge,
  HostProtocol,
  QuickConnectConfig,
  SaveHostPayload,
  SessionEvent,
  TmuxSession,
  TransferDirection,
  TransferProgressEvent,
} from "../types";

export const api = {
  listFolders: () => invoke<FolderEntry[]>("list_folders"),
  createFolder: (name: string, parentId?: string | null) =>
    invoke<FolderEntry>("create_folder", { name, parentId: parentId ?? null }),
  renameFolder: (id: string, name: string) =>
    invoke<void>("rename_folder", { id, name }),
  deleteFolder: (id: string) => invoke<void>("delete_folder", { id }),
  moveHostToFolder: (hostId: string, folderId?: string | null) =>
    invoke<void>("move_host_to_folder", { hostId, folderId: folderId ?? null }),

  listHosts: () => invoke<HostEntry[]>("list_hosts"),
  saveHost: (payload: SaveHostPayload) => invoke<HostEntry>("save_host", { payload }),
  deleteHost: (id: string) => invoke<void>("delete_host", { id }),
  duplicateHost: (id: string) => invoke<HostEntry>("duplicate_host", { id }),
  trustHostKey: (hostPort: string, algorithm: string, fingerprint: string) =>
    invoke<void>("trust_host_key", { hostPort, algorithm, fingerprint }),
  removeTrustedHostKey: (hostPort: string) =>
    invoke<void>("remove_trusted_host_key", { hostPort }),
  importSshConfig: () => invoke<HostEntry[]>("import_ssh_config"),
  pickWorkspaceFile: () => invoke<string | null>("pick_workspace_file"),
  saveWorkspaceFile: (name: string, document: string) =>
    invoke<boolean>("save_workspace_file", { name, document }),

  connectLocalShell: (cols: number, rows: number, onEvent: Channel<SessionEvent>, cwd?: string) =>
    invoke<string>("connect_local_shell", { cols, rows, cwd: cwd ?? null, onEvent }),

  connectSsh: (
    params: { hostId?: string; quickConfig?: QuickConnectConfig; authAttemptId?: string },
    cols: number,
    rows: number,
    onEvent: Channel<SessionEvent>
  ) =>
    invoke<string>("connect_ssh", {
      hostId: params.hostId ?? null,
      quickConfig: params.quickConfig ?? null,
      authAttemptId: params.authAttemptId ?? null,
      cols,
      rows,
      onEvent,
    }),

  cancelSshAttempt: (id: string) => invoke<void>("cancel_ssh_attempt", { id }),

  listTmuxSessions: (sessionId: string) => invoke<TmuxSession[]>("list_tmux_sessions", { sessionId }),

  attachTmuxSession: (sourceSessionId: string, tmuxId: string, cols: number, rows: number, onEvent: Channel<SessionEvent>) =>
    invoke<string>("attach_tmux_session", { sourceSessionId, tmuxId, cols, rows, onEvent }),

  writeSession: (sessionId: string, data: Uint8Array) =>
    invoke<void>("write_session", { sessionId, data: Array.from(data) }),

  broadcastWriteSessions: (sessionIds: string[], data: Uint8Array) =>
    invoke<number>("broadcast_write_sessions", {
      sessionIds,
      data: Array.from(data),
    }),

  resizeSession: (sessionId: string, cols: number, rows: number) =>
    invoke<void>("resize_session", { sessionId, cols, rows }),

  zmodemSendFiles: (sessionId: string, paths: string[]) =>
    invoke<void>("zmodem_send_files", { sessionId, paths }),

  zmodemReceiveDir: (sessionId: string, saveDir: string) =>
    invoke<void>("zmodem_receive_dir", { sessionId, saveDir }),

  zmodemCancel: (sessionId: string) =>
    invoke<void>("zmodem_cancel", { sessionId }),

  closeSession: (sessionId: string) => invoke<void>("close_session", { sessionId }),

  connectRemoteFiles: (params: {
    hostId?: string;
    quickConfig?: QuickConnectConfig;
    sshSessionId?: string;
    authAttemptId?: string;
  }) =>
    invoke<{ connId: string; initialDir: string }>("connect_remote_files", {
      hostId: params.hostId ?? null,
      quickConfig: params.quickConfig ?? null,
      sshSessionId: params.sshSessionId ?? null,
      authAttemptId: params.authAttemptId ?? null,
    }),

  disconnectRemoteFiles: (connId: string) =>
    invoke<void>("disconnect_remote_files", { connId }),

  listRemoteDir: (connId: string, path: string) =>
    invoke<FileEntry[]>("list_remote_dir", { connId, path }),

  remoteMkdir: (connId: string, path: string) =>
    invoke<void>("remote_mkdir", { connId, path }),

  remoteRename: (connId: string, oldPath: string, newPath: string) =>
    invoke<void>("remote_rename", { connId, oldPath, newPath }),

  remoteDelete: (connId: string, path: string, isDir: boolean) =>
    invoke<void>("remote_delete", { connId, path, isDir }),

  remoteChmod: (connId: string, path: string, mode: number) =>
    invoke<void>("remote_chmod", { connId, path, mode }),

  startTransfer: (
    params: {
      connId: string;
      taskId: string;
      direction: TransferDirection;
      localPath: string;
      remotePath: string;
    },
    onProgress: Channel<TransferProgressEvent>
  ) => invoke<void>("start_transfer", { ...params, onProgress }),

  cancelTransfer: (taskId: string) => invoke<void>("cancel_transfer", { taskId }),

  getLocalHomeDir: () => invoke<string>("get_local_home_dir"),
  isLocalDir: (path: string) => invoke<boolean>("is_local_dir", { path }),
  listLocalDrives: () => invoke<string[]>("list_local_drives"),
  listLocalDir: (path: string) => invoke<FileEntry[]>("list_local_dir", { path }),
  localMkdir: (path: string) => invoke<void>("local_mkdir", { path }),
  localRename: (oldPath: string, newPath: string) =>
    invoke<void>("local_rename", { oldPath, newPath }),
  localDelete: (path: string, isDir: boolean) =>
    invoke<void>("local_delete", { path, isDir }),
};

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function joinPosix(dir: string, name: string): string {
  if (dir === "/") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

export function parentPosix(path: string): string {
  const cleaned = path.replace(/\/+$/, "");
  if (!cleaned || cleaned === "/") return "/";
  const idx = cleaned.lastIndexOf("/");
  return idx <= 0 ? "/" : cleaned.slice(0, idx);
}

export function joinLocalPath(dir: string, name: string): string {
  if (!IS_WINDOWS) return joinPosix(dir, name);
  return `${dir.replace(/[/\\]+$/, "")}\\${name}`;
}

export function parentLocalPath(path: string): string {
  if (!IS_WINDOWS) return parentPosix(path);
  const cleaned = path.replace(/\//g, "\\").replace(/\\+$/, "");
  if (!cleaned) return "\\";
  if (/^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)$/.test(cleaned)) return `${cleaned}\\`;
  const idx = cleaned.lastIndexOf("\\");
  if (idx < 0) return cleaned;
  if (idx === 0) return "\\";
  const parent = cleaned.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}

export function localFileName(path: string): string {
  const lastSeparator = IS_WINDOWS ? /[/\\]/ : "/";
  return path.split(lastSeparator).pop() ?? "";
}

export function parseHostKeyChallenge(err: unknown): HostKeyChallenge | null {
  const msg = String(err);
  const prefix = "HOST_KEY_CHALLENGE:";
  if (!msg.startsWith(prefix)) return null;
  try {
    const challenge = JSON.parse(msg.slice(prefix.length)) as Partial<HostKeyChallenge> | null;
    if (
      challenge &&
      (challenge.status === "unknown" || challenge.status === "mismatch") &&
      typeof challenge.hostPort === "string" &&
      typeof challenge.algorithm === "string" &&
      typeof challenge.fingerprint === "string"
    ) {
      return challenge as HostKeyChallenge;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseQuickConnectTarget(raw: string, fallbackProtocol: HostProtocol) {
  let text = raw.trim();
  let protocol = fallbackProtocol;
  if (text.startsWith("ssh://")) {
    protocol = "ssh";
    text = text.slice(6);
  } else if (text.startsWith("ftps://")) {
    protocol = "ftps";
    text = text.slice(7);
  } else if (text.startsWith("ftp://")) {
    protocol = "ftp";
    text = text.slice(6);
  }

  let username = "root";
  let hostPart = text;
  const atIdx = text.lastIndexOf("@");
  if (atIdx > 0) {
    username = text.slice(0, atIdx).trim() || "root";
    hostPart = text.slice(atIdx + 1).trim();
  }

  let host = hostPart;
  let port = protocol === "ssh" ? 22 : 21;

  if (hostPart.startsWith("[")) {
    // Bracketed IPv6 e.g. [2001:db8::7]:2222 or [2001:db8::7]
    const closeIdx = hostPart.indexOf("]");
    if (closeIdx > 1) {
      host = hostPart.slice(1, closeIdx);
      const rest = hostPart.slice(closeIdx + 1);
      if (rest.startsWith(":")) {
        const p = Number(rest.slice(1));
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          port = p;
        }
      }
    }
  } else {
    // Only split :port if there is a single colon (IPv4 or hostname), preserving bare IPv6 like 2001:db8::7
    const firstColon = hostPart.indexOf(":");
    const lastColon = hostPart.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      const p = Number(hostPart.slice(lastColon + 1));
      if (Number.isInteger(p) && p >= 1 && p <= 65535) {
        port = p;
        host = hostPart.slice(0, lastColon);
      }
    }
  }

  return { protocol, username, host, port };
}
