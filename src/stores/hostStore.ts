import { create } from "zustand";
import { api } from "../lib/ipc";
import type { FolderEntry, HostEntry, SaveHostPayload } from "../types";

interface HostState {
  hosts: HostEntry[];
  folders: FolderEntry[];
  loading: boolean;
  searchQuery: string;
  selectedProtocolFilter: "all" | "ssh" | "ftp";
  setSearchQuery: (q: string) => void;
  setProtocolFilter: (f: "all" | "ssh" | "ftp") => void;
  fetchHosts: () => Promise<void>;
  saveHost: (payload: SaveHostPayload) => Promise<HostEntry>;
  deleteHost: (id: string) => Promise<void>;
  duplicateHost: (id: string) => Promise<HostEntry>;
  importSshConfig: () => Promise<HostEntry[]>;
  createFolder: (name: string, parentId?: string | null) => Promise<FolderEntry>;
  renameFolder: (id: string, name: string) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  moveHostToFolder: (hostId: string, folderId?: string | null) => Promise<void>;
}

export const useHostStore = create<HostState>((set, get) => ({
  hosts: [],
  folders: [],
  loading: false,
  searchQuery: "",
  selectedProtocolFilter: "all",

  setSearchQuery: (q) => set({ searchQuery: q }),
  setProtocolFilter: (f) => set({ selectedProtocolFilter: f }),

  fetchHosts: async () => {
    set({ loading: true });
    try {
      const [hosts, folders] = await Promise.all([
        api.listHosts(),
        api.listFolders(),
      ]);
      set({ hosts, folders });
    } finally {
      set({ loading: false });
    }
  },

  saveHost: async (payload) => {
    const saved = await api.saveHost(payload);
    const current = get().hosts;
    const exists = current.some((h) => h.id === saved.id);
    const updated = exists
      ? current.map((h) => (h.id === saved.id ? saved : h))
      : [...current, saved];
    set({ hosts: updated });
    return saved;
  },

  deleteHost: async (id) => {
    await api.deleteHost(id);
    set({ hosts: get().hosts.filter((h) => h.id !== id) });
  },

  duplicateHost: async (id) => {
    const cloned = await api.duplicateHost(id);
    set({ hosts: [...get().hosts, cloned] });
    return cloned;
  },

  importSshConfig: async () => {
    const imported = await api.importSshConfig();
    if (imported.length > 0) {
      await get().fetchHosts();
    }
    return imported;
  },

  createFolder: async (name, parentId) => {
    const created = await api.createFolder(name, parentId);
    set({ folders: [...get().folders, created] });
    return created;
  },

  renameFolder: async (id, name) => {
    await api.renameFolder(id, name);
    await get().fetchHosts();
  },

  deleteFolder: async (id) => {
    await api.deleteFolder(id);
    await get().fetchHosts();
  },

  moveHostToFolder: async (hostId, folderId) => {
    await api.moveHostToFolder(hostId, folderId);
    await get().fetchHosts();
  },
}));
