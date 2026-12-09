import type { HostEntry, PaneSplitNode, WorkspaceTab, WorkspaceViewMode } from "../types";

export const MAX_WORKSPACE_PANES = 12;
const LIBRARY_KEY = "hopslate_workspace_library_v1";
const MAX_SSH_JUMPS = 8;
const MAX_WORKSPACE_JUMP_PROFILES = (MAX_WORKSPACE_PANES + 1) * MAX_SSH_JUMPS;

export interface WorkspaceHostRef {
  label: string;
  host: string;
  port: number;
  username: string;
  proxyJump?: string;
}

type WorkspaceLayout =
  | { kind: "host"; profile: WorkspaceHostRef }
  | { kind: "split"; direction: "horizontal" | "vertical"; ratio: number; first: WorkspaceLayout; second: WorkspaceLayout };

export interface ProjectWorkspace {
  format: "hopslate.workspace";
  version: 1;
  name: string;
  viewMode: WorkspaceViewMode;
  fileHost: WorkspaceHostRef;
  jumpProfiles?: WorkspaceHostRef[];
  remoteDir?: string;
  activePane: number;
  layout: WorkspaceLayout;
}

export interface SavedWorkspace {
  id: string;
  workspace: ProjectWorkspace;
}

interface WorkspaceBinding {
  profile: WorkspaceHostRef;
  host?: HostEntry;
  jumpAlias?: true;
  aliasConflict?: "ambiguous" | "different" | "unexpected";
  conflictingHost?: HostEntry;
  alias?: string;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace object");
  return value as Record<string, unknown>;
}

function textField(value: unknown, max: number, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid workspace field: ${field}`);
  }
  return value;
}

function hostRef(value: unknown): WorkspaceHostRef {
  const item = record(value);
  const port = item.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid workspace port");
  }
  const proxyJump = item.proxyJump == null || item.proxyJump === "" ? undefined : textField(item.proxyJump, 2048, "proxyJump");
  jumpTargets(proxyJump);
  return {
    label: textField(item.label, 160, "label"),
    host: textField(item.host, 255, "host"),
    port,
    username: textField(item.username, 128, "username"),
    proxyJump,
  };
}

function readWorkspace(value: unknown): ProjectWorkspace {
  const item = record(value);
  if (item.format !== "hopslate.workspace" || item.version !== 1) {
    throw new Error("Unsupported HopSlate workspace format or version");
  }
  const viewMode = item.viewMode;
  if (viewMode !== "terminal" && viewMode !== "split" && viewMode !== "files") {
    throw new Error("Invalid workspace view mode");
  }

  let leaves = 0;
  const readLayout = (value: unknown, depth: number): WorkspaceLayout => {
    if (depth >= MAX_WORKSPACE_PANES) throw new Error("Workspace layout is too deeply nested");
    const node = record(value);
    if (node.kind === "host") {
      if (++leaves > MAX_WORKSPACE_PANES) throw new Error("Too many workspace panes");
      return { kind: "host", profile: hostRef(node.profile) };
    }
    const { direction, ratio } = node;
    if (node.kind !== "split" || (direction !== "horizontal" && direction !== "vertical") ||
      typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
      throw new Error("Invalid workspace split");
    }
    return {
      kind: "split", direction, ratio,
      first: readLayout(node.first, depth + 1),
      second: readLayout(node.second, depth + 1),
    };
  };

  const layout = readLayout(item.layout, 0);
  const activePane = item.activePane;
  if (typeof activePane !== "number" || !Number.isInteger(activePane) || activePane < 0 || activePane >= leaves) {
    throw new Error("Invalid active workspace pane");
  }
  const workspace: ProjectWorkspace = {
    format: "hopslate.workspace", version: 1,
    name: textField(item.name, 80, "name").trim(),
    viewMode,
    fileHost: hostRef(item.fileHost),
    remoteDir: item.remoteDir ? textField(item.remoteDir, 4096, "remoteDir") : undefined,
    activePane,
    layout,
  };
  const rawProfiles = item.jumpProfiles === undefined ? [] : item.jumpProfiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length > MAX_WORKSPACE_JUMP_PROFILES) {
    throw new Error("Invalid workspace jump profiles");
  }
  const profiles = new Map<string, WorkspaceHostRef>();
  for (const rawProfile of rawProfiles) {
    const profile = hostRef(rawProfile);
    const key = asciiLower(profile.label);
    if (profiles.has(key)) throw new Error(`Duplicate workspace jump alias: ${profile.label}`);
    profiles.set(key, profile);
  }
  const referenced = new Set<string>();
  for (const root of workspaceRootProfiles(workspace)) {
    walkJumpRoute(root, (alias) => {
      const key = asciiLower(alias);
      const profile = profiles.get(key);
      if (profile) referenced.add(key);
      return profile;
    });
  }
  if (referenced.size !== profiles.size) throw new Error("Workspace includes an unused jump profile");
  workspace.jumpProfiles = [...profiles.values()];
  return workspace;
}

export function parseProjectWorkspace(json: string): ProjectWorkspace {
  if (json.length > 128 * 1024) throw new Error("Workspace file is too large");
  return readWorkspace(JSON.parse(json));
}

export function loadWorkspaceLibrary(): SavedWorkspace[] {
  const stored = localStorage.getItem(LIBRARY_KEY);
  if (stored === null) return [];
  const entries: unknown = JSON.parse(stored);
  if (!Array.isArray(entries)) throw new Error("Invalid workspace library");
  const ids = new Set<string>();
  return entries.map((value) => {
    const item = record(value);
    const id = textField(item.id, 64, "id");
    if (ids.has(id)) throw new Error("Duplicate workspace ID");
    ids.add(id);
    return { id, workspace: readWorkspace(item.workspace) };
  });
}

export function saveWorkspaceLibrary(entries: SavedWorkspace[]) {
  localStorage.setItem(LIBRARY_KEY, JSON.stringify(entries));
}

function portableProfile(host: HostEntry): WorkspaceHostRef {
  return hostRef(host);
}

// SQLite NOCASE and the backend's repeated-endpoint comparison fold ASCII letters only.
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function isIpv6(value: string): boolean {
  const [address, zone, extra] = value.split("%");
  if (!address.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(address) || extra !== undefined ||
    (zone !== undefined && !/^[A-Za-z0-9._-]+$/.test(zone))) return false;
  try {
    return new URL(`http://[${address}]/`).hostname.startsWith("[");
  } catch {
    return false;
  }
}

interface JumpTarget {
  host: string;
  port?: number;
  username?: string;
}

function jumpTargets(value?: string | null): JumpTarget[] {
  const route = value?.trim();
  if (!route || asciiLower(route) === "none") return [];
  const parts = route.split(",");
  if (parts.length > MAX_SSH_JUMPS) throw new Error(`SSH route exceeds ${MAX_SSH_JUMPS} jump hosts`);
  return parts.map((part) => {
    const raw = part.trim();
    const invalid = () => { throw new Error(`Invalid ProxyJump endpoint: ${raw}`); };
    const uri = raw.startsWith("ssh://") ? raw.slice(6) : raw;
    const at = uri.indexOf("@");
    const username = at < 0 ? undefined : uri.slice(0, at);
    const address = uri.slice(at + 1);
    const name = /^[\p{Alphabetic}\p{Number}._-]+$/u;
    if (asciiLower(raw) === "none" || (username !== undefined && !name.test(username))) invalid();

    let host = address;
    let portText: string | undefined;
    if (address.startsWith("[")) {
      const closing = address.indexOf("]");
      if (closing < 0) invalid();
      host = address.slice(1, closing);
      const suffix = address.slice(closing + 1);
      if (!isIpv6(host) || (suffix && !suffix.startsWith(":"))) invalid();
      if (suffix) portText = suffix.slice(1);
    } else if (!isIpv6(address) && address.includes(":")) {
      const separator = address.indexOf(":");
      host = address.slice(0, separator);
      portText = address.slice(separator + 1);
    }
    if (!name.test(host) && !isIpv6(host)) invalid();
    let port: number | undefined;
    if (portText !== undefined) {
      port = Number(portText);
      if (!/^\+?[0-9]+$/.test(portText) || port < 1 || port > 65535) invalid();
    }
    return { host, port, username };
  });
}

function walkJumpRoute(root: WorkspaceHostRef, resolve: (alias: string) => WorkspaceHostRef | undefined) {
  const endpointKey = (host: string, port: number) => JSON.stringify([asciiLower(host), port]);
  const visited = new Set([endpointKey(root.host, root.port)]);
  let completed = 0;
  function visit(route?: string) {
    for (const target of jumpTargets(route)) {
      const profile = resolve(target.host);
      if (visited.size > MAX_SSH_JUMPS) throw new Error(`SSH route exceeds ${MAX_SSH_JUMPS} jump hosts`);
      const key = endpointKey(profile?.host ?? target.host, target.port ?? profile?.port ?? 22);
      if (visited.has(key)) throw new Error(`Repeated SSH endpoint in jump route: ${target.host}`);
      visited.add(key);
      // Once a preceding hop exists, OpenSSH reaches subsequent aliases through it.
      if (completed === 0 && profile?.proxyJump) visit(profile.proxyJump);
      completed++;
    }
  }
  visit(root.proxyJump);
}

function aliasesByName(hosts: HostEntry[]): Map<string, HostEntry[]> {
  const aliases = new Map<string, HostEntry[]>();
  for (const host of hosts) {
    if (host.protocol !== "ssh") continue;
    const key = asciiLower(host.label);
    const group = aliases.get(key);
    if (group) group.push(host);
    else aliases.set(key, [host]);
  }
  return aliases;
}

function portableJumpProfiles(workspace: ProjectWorkspace, hosts: HostEntry[]): WorkspaceHostRef[] {
  const aliases = aliasesByName(hosts);
  const jumps = new Map<string, WorkspaceHostRef>();
  for (const root of workspaceRootProfiles(workspace)) {
    walkJumpRoute(root, (alias) => {
      const key = asciiLower(alias);
      const matches = aliases.get(key);
      if (!matches?.length) return;
      if (matches.length > 1) throw new Error(`Ambiguous local SSH jump alias: ${alias}`);
      const profile = portableProfile(matches[0]);
      jumps.set(key, profile);
      return profile;
    });
  }
  return [...jumps.values()];
}

function routeKey(proxyJump?: string | null): string {
  return JSON.stringify(jumpTargets(proxyJump).map(({ host, port, username }) => [asciiLower(host), port, username]));
}

export const describeWorkspaceHost = (host: WorkspaceHostRef) =>
  `${host.username}@${host.host.includes(":") && !host.host.startsWith("[") ? `[${host.host}]` : host.host}:${host.port}`;

function profileKey(profile: WorkspaceHostRef): string {
  return JSON.stringify([profile.label, asciiLower(profile.host), profile.port, profile.username, routeKey(profile.proxyJump)]);
}

function matchesProfile(profile: WorkspaceHostRef, host: HostEntry): boolean {
  return host.protocol === "ssh" && asciiLower(host.host) === asciiLower(profile.host) && host.port === profile.port &&
    host.username === profile.username && routeKey(host.proxyJump) === routeKey(profile.proxyJump);
}

function findProfile(profile: WorkspaceHostRef, hosts: HostEntry[]): HostEntry | undefined {
  const matches = hosts.filter((host) => matchesProfile(profile, host));
  const labeled = matches.filter((host) => host.label === profile.label);
  if (labeled.length === 1) return labeled[0];
  if (matches.length === 1) return matches[0];
  return undefined;
}

function workspaceRootProfiles(workspace: ProjectWorkspace): WorkspaceHostRef[] {
  const profiles = new Map<string, WorkspaceHostRef>();
  function add(profile: WorkspaceHostRef) {
    profiles.set(profileKey(profile), profile);
  }
  function visit(layout: WorkspaceLayout) {
    if (layout.kind === "host") add(layout.profile);
    else {
      visit(layout.first);
      visit(layout.second);
    }
  }
  visit(workspace.layout);
  add(workspace.fileHost);
  return [...profiles.values()];
}

export function workspaceProfiles(workspace: ProjectWorkspace): WorkspaceHostRef[] {
  const profiles = [...workspaceRootProfiles(workspace), ...(workspace.jumpProfiles ?? [])];
  return [...new Map(profiles.map((profile) => [profileKey(profile), profile])).values()];
}

export function workspaceBindings(workspace: ProjectWorkspace, hosts: HostEntry[]): WorkspaceBinding[] {
  const local = aliasesByName(hosts);
  const expected = new Map(workspace.jumpProfiles?.map((profile) => [asciiLower(profile.label), profile]));
  const unexpected = new Map<string, Pick<WorkspaceBinding, "aliasConflict" | "alias" | "conflictingHost">>();
  for (const root of workspaceRootProfiles(workspace)) {
    walkJumpRoute(root, (alias) => {
      const key = asciiLower(alias);
      const profile = expected.get(key);
      const matches = local.get(key);
      if (!profile && matches?.length && !unexpected.has(profileKey(root))) {
        unexpected.set(profileKey(root), { aliasConflict: "unexpected", alias, conflictingHost: matches.length === 1 ? matches[0] : undefined });
      }
      return profile;
    });
  }

  return workspaceProfiles(workspace).map((profile) => {
    const unexpectedAlias = unexpected.get(profileKey(profile));
    if (unexpectedAlias) return { profile, ...unexpectedAlias };
    const key = asciiLower(profile.label);
    const jump = expected.get(key);
    if (jump && profileKey(jump) === profileKey(profile)) {
      const matches = local.get(key);
      if (!matches?.length) return { profile, jumpAlias: true };
      if (matches.length > 1) return { profile, jumpAlias: true, aliasConflict: "ambiguous", alias: profile.label };
      const host = matches[0];
      if (!matchesProfile(profile, host)) {
        return { profile, jumpAlias: true, aliasConflict: "different", alias: profile.label, conflictingHost: host };
      }
      return { profile, jumpAlias: true, host };
    }
    return { profile, host: findProfile(profile, hosts) };
  });
}

export function createWorkspace(name: string, hosts: HostEntry[], remoteDir?: string, availableHosts = hosts): ProjectWorkspace {
  if (!hosts.length || hosts.length > MAX_WORKSPACE_PANES || hosts.some((host) => host.protocol !== "ssh")) {
    throw new Error(`Select 1 to ${MAX_WORKSPACE_PANES} saved SSH hosts`);
  }
  function layoutForHosts(profiles: HostEntry[], depth: number): WorkspaceLayout {
    if (profiles.length === 1) return { kind: "host", profile: portableProfile(profiles[0]) };
    const mid = Math.ceil(profiles.length / 2);
    return {
      kind: "split",
      direction: depth % 2 === 0 ? "horizontal" : "vertical",
      ratio: mid / profiles.length,
      first: layoutForHosts(profiles.slice(0, mid), depth + 1),
      second: layoutForHosts(profiles.slice(mid), depth + 1),
    };
  }
  const workspace: ProjectWorkspace = {
    format: "hopslate.workspace", version: 1, name, viewMode: "split",
    fileHost: portableProfile(hosts[0]), remoteDir: remoteDir || hosts[0].defaultRemoteDir,
    activePane: 0, layout: layoutForHosts(hosts, 0),
  };
  return readWorkspace({ ...workspace, jumpProfiles: portableJumpProfiles(workspace, availableHosts) });
}

export function captureWorkspace(name: string, tab: WorkspaceTab, hosts: HostEntry[], fileTab = tab): ProjectWorkspace {
  if (tab.kind !== "ssh" || !fileTab.hostId || !tab.splitTree) throw new Error("Open a saved SSH host first");
  const byId = new Map(hosts.filter((host) => host.protocol === "ssh").map((host) => [host.id, host]));
  const fileHost = byId.get(fileTab.hostId);
  if (!fileHost) throw new Error("The file pane needs a saved SSH host");

  let paneCount = 0;
  let activePane = 0;
  function capture(node: PaneSplitNode): WorkspaceLayout {
    if (node.kind === "split") {
      return { kind: "split", direction: node.direction, ratio: node.ratio, first: capture(node.first), second: capture(node.second) };
    }
    const host = node.hostId ? byId.get(node.hostId) : undefined;
    if (!host) throw new Error("Save all SSH hosts in this tab before saving its layout");
    if (node.paneId === tab.activePaneId) activePane = paneCount;
    paneCount++;
    return { kind: "host", profile: portableProfile(host) };
  }
  const layout = capture(tab.splitTree);
  const workspace: ProjectWorkspace = {
    format: "hopslate.workspace", version: 1, name, viewMode: tab.viewMode,
    fileHost: portableProfile(fileHost), remoteDir: fileTab.currentRemoteDir ?? fileTab.initialRemoteDir,
    activePane, layout,
  };
  return readWorkspace({ ...workspace, jumpProfiles: portableJumpProfiles(workspace, hosts) });
}

export function instantiateWorkspace(entry: SavedWorkspace, hosts: HostEntry[]): WorkspaceTab {
  const { workspace } = entry;
  const bindings = workspaceBindings(workspace, hosts);
  const missing = bindings.find((binding) => !binding.host);
  if (missing?.aliasConflict) throw new Error(`Resolve the local SSH jump alias conflict: ${missing.alias}`);
  if (missing) throw new Error(`Missing local SSH profile: ${missing.profile.label}`);
  const byProfile = new Map(bindings.map(({ profile, host }) => [profileKey(profile), host]));
  const paneIds: string[] = [];
  function instantiate(layout: WorkspaceLayout): PaneSplitNode {
    if (layout.kind === "split") {
      return {
        kind: "split", splitId: crypto.randomUUID(), direction: layout.direction, ratio: layout.ratio,
        first: instantiate(layout.first), second: instantiate(layout.second),
      };
    }
    const host = byProfile.get(profileKey(layout.profile));
    if (!host) throw new Error(`Missing local SSH profile: ${layout.profile.label}`);
    const paneId = crypto.randomUUID();
    paneIds.push(paneId);
    return {
      kind: "leaf", paneId, sessionId: null, protocol: "ssh", hostId: host.id,
      title: host.label, subtitle: describeWorkspaceHost(layout.profile),
    };
  }

  const splitTree = instantiate(workspace.layout);
  const fileHost = byProfile.get(profileKey(workspace.fileHost));
  if (!fileHost) throw new Error(`Missing local file profile: ${workspace.fileHost.label}`);
  return {
    id: crypto.randomUUID(), projectWorkspaceId: entry.id, title: workspace.name, kind: "ssh",
    hostId: fileHost.id, colorTag: fileHost.colorTag, viewMode: workspace.viewMode, splitTree,
    activePaneId: paneIds[workspace.activePane], fileConnStatus: "idle", initialRemoteDir: workspace.remoteDir,
  };
}
