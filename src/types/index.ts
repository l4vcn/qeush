export type HostProtocol = "ssh" | "ftp" | "ftps";
export type AuthType = "password" | "key" | "agent" | "interactive";

export interface FolderEntry {
  id: string;
  name: string;
  parentId?: string | null;
}

export interface HostEntry {
  id: string;
  label: string;
  group: string;
  folderId?: string | null;
  protocol: HostProtocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  hasPassword: boolean;
  privateKeyPath?: string;
  hasPassphrase: boolean;
  ftpsImplicit?: boolean;
  proxyJump?: string | null;
  defaultRemoteDir?: string;
  colorTag: string;
  lastConnectedAt?: string;
}

export interface SaveHostPayload {
  id?: string;
  label: string;
  group: string;
  folderId?: string | null;
  protocol: HostProtocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  clearPassword?: boolean;
  privateKeyPath?: string;
  passphrase?: string;
  clearPassphrase?: boolean;
  ftpsImplicit?: boolean;
  proxyJump?: string;
  defaultRemoteDir?: string;
  colorTag: string;
}

export interface QuickConnectConfig {
  protocol: HostProtocol;
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  ftpsImplicit?: boolean;
}

export interface HostKeyChallenge {
  status: "unknown" | "mismatch";
  hostPort: string;
  algorithm: string;
  fingerprint: string;
  expectedFingerprint?: string | null;
  hop?: number;
  total?: number;
}

export type SshRouteStage = "dns" | "tcp" | "tunnel" | "handshake" | "hostKey" | "authentication" | "authenticated" | "terminal";
export interface SshRouteEvent {
  type: "sshRoute";
  stage: SshRouteStage;
  host: string;
  port: number;
  hop: number;
  total: number;
}

export type SessionEvent =
  | { type: "data"; bytes: number[] }
  | { type: "status"; state: "connecting" | "connected" | "closed" | "error"; message?: string; retryable?: boolean }
  | SshRouteEvent
  | { type: "zmodemOffer"; kind: "rz" | "sz" }
  | {
      type: "zmodemProgress";
      kind: "rz" | "sz";
      fileName: string;
      bytesTransferred: number;
      totalBytes: number;
      speedBytesPerSec: number;
    }
  | {
      type: "zmodemDone";
      kind: "rz" | "sz";
      status: "completed" | "failed" | "cancelled";
      message: string;
      fileCount: number;
    };

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified?: string;
  permissions?: string;
}

export type TransferDirection = "upload" | "download";
export type TransferStatus = "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";

export interface TransferTask {
  id: string;
  connId: string;
  tabId: string;
  fileName: string;
  direction: TransferDirection;
  localPath: string;
  remotePath: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
  status: TransferStatus;
  error?: string;
  createdAt: number;
}

export type TransferProgressEvent = {
  taskId: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBytesPerSec: number;
  status: TransferStatus;
  error?: string;
};

export interface TmuxSession {
  id: string;
  name: string;
}

export type PaneSplitNode =
  | {
      kind: "leaf";
      paneId: string;
      sessionId: string | null;
      title: string;
      subtitle?: string;
      protocol: "local" | "ssh";
      hostId?: string;
      quickConfig?: QuickConnectConfig;
      tmuxAttachment?: { sourceSessionId: string; tmuxId: string };
    }
  | {
      kind: "split";
      splitId: string;
      direction: "horizontal" | "vertical";
      ratio: number;
      first: PaneSplitNode;
      second: PaneSplitNode;
    };

export type BroadcastScope = "all-tabs" | "current-tab" | "custom";

export type WorkspaceViewMode = "terminal" | "split" | "files";

export interface WorkspaceTab {
  id: string;
  projectWorkspaceId?: string;
  terminalOpened?: boolean;
  title: string;
  kind: "local" | "ssh" | "ftp";
  hostId?: string;
  quickConfig?: QuickConnectConfig;
  colorTag?: string;
  viewMode: WorkspaceViewMode;
  splitTree?: PaneSplitNode;
  activePaneId?: string;
  selectedFileTabId?: string;
  fileSshPaneId?: string;
  fileConnId?: string;
  fileConnAttemptId?: string;
  fileConnStatus?: "idle" | "connecting" | "connected" | "error";
  fileConnError?: string;
  initialRemoteDir?: string;
  currentRemoteDir?: string;
}

export type AppThemePreference = "dark" | "light" | "system";
export type ResolvedAppTheme = "dark" | "light";

export type TerminalThemeId =
  | "termius-dark"
  | "termius-light"
  | "tokyo-night"
  | "kanagawa-wave"
  | "kanagawa-dragon"
  | "kanagawa-lotus"
  | "everforest-dark"
  | "everforest-light"
  | "night-owl"
  | "light-owl"
  | "aura"
  | "rose-pine"
  | "rose-pine-moon"
  | "rose-pine-dawn"
  | "cobalt2"
  | "octocat-dark"
  | "github-light"
  | "ayu-dark"
  | "ayu-light"
  | "cyberpunk"
  | "cyberpunk-scarlet"
  | "catppuccin"
  | "dracula"
  | "one-dark"
  | "nord-dark"
  | "nord-light"
  | "monokai"
  | "solarized-dark"
  | "solarized-light"
  | "material-dark"
  | "material-light"
  | "homebrew"
  | "hacker-blue";
