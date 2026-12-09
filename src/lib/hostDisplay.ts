import type { FolderEntry, HostEntry } from "../types";

export function hostEndpoint(host: HostEntry) {
  const hostname = host.host.includes(":") && !host.host.startsWith("[") ? `[${host.host}]` : host.host;
  const defaultPort = host.protocol === "ssh" ? 22 : host.ftpsImplicit ? 990 : 21;
  return `${host.username ? `${host.username}@` : ""}${hostname}${host.port !== defaultPort ? `:${host.port}` : ""}`;
}

export function jumpRoute(host: HostEntry) {
  const route = host.proxyJump?.trim();
  return host.protocol === "ssh" && route && route.toLowerCase() !== "none" ? route : undefined;
}

export function hostFolderPaths(folders: FolderEntry[]): Map<string, string> {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  return new Map(folders.map((folder) => {
    const names: string[] = [];
    const visited = new Set<string>();
    for (let current: FolderEntry | undefined = folder; current && !visited.has(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined) {
      visited.add(current.id);
      names.push(current.name);
    }
    return [folder.id, names.reverse().join(" / ")];
  }));
}

export function hostSearchTerms(query: string) {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesHostSearch(host: HostEntry, folderPath: string | undefined, terms: string[]) {
  if (!terms.length) return true;
  const searchable = `${host.label} ${host.host} ${hostEndpoint(host)} ${host.protocol} ${host.group} ${folderPath ?? ""} ${jumpRoute(host) ?? ""}`.toLowerCase();
  return terms.every((term) => searchable.includes(term));
}
