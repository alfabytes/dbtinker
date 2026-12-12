import { create } from 'zustand';
import {
  ipc, type ActiveConnection, type ConnectionProfile, type HostKeyPolicy, type ResolvedSecrets, type SavedQuery, type SchemaTree,
} from '../lib/ipc';

interface ConnectionsState {
  profiles: ConnectionProfile[];
  savedQueries: SavedQuery[];
  openConnections: Record<string, ActiveConnection>;
  schemaCache: Record<string, SchemaTree>;
  databasesCache: Record<string, string[]>;
  activeConnectionId: string | null;
  keychainAvailable: boolean | null;
  loadProfiles: () => Promise<ConnectionProfile[]>;
  loadSavedQueries: () => Promise<SavedQuery[]>;
  upsertSavedQuery: (query: SavedQuery) => void;
  checkKeychain: () => Promise<boolean>;
  saveProfile: (profile: ConnectionProfile, secrets?: ResolvedSecrets) => Promise<ConnectionProfile>;
  deleteProfile: (profileId: string) => Promise<void>;
  connect: (
    profileId: string, runtimeSecrets?: ResolvedSecrets, trustPolicy?: HostKeyPolicy, expectedFingerprint?: string,
  ) => Promise<ActiveConnection>;
  disconnect: (connectionId: string) => Promise<void>;
  refreshSchema: (connectionId: string) => Promise<SchemaTree>;
  refreshDatabases: (connectionId: string) => Promise<string[]>;
  switchDatabase: (connectionId: string, database: string) => Promise<ActiveConnection>;
  setActiveConnection: (connectionId: string | null) => void;
}

export const useConnectionsStore = create<ConnectionsState>()((set, get) => {
  const connecting = new Map<string, Promise<ActiveConnection>>();
  const schemaRequests = new Map<string, object>();
  const databaseRequests = new Map<string, object>();
  return {
    profiles: [],
    savedQueries: [],
    openConnections: {},
    schemaCache: {},
    databasesCache: {},
    activeConnectionId: null,
    keychainAvailable: null,
    loadProfiles: async () => {
      const profiles = await ipc.listProfiles();
      set({ profiles });
      return profiles;
    },
    loadSavedQueries: async () => {
      const savedQueries = await ipc.listSavedQueries();
      set({ savedQueries });
      return savedQueries;
    },
    upsertSavedQuery: (query) => {
      set(({ savedQueries }) => {
        const index = savedQueries.findIndex(({ id }) => id === query.id);
        return {
          savedQueries:
            index < 0
              ? [...savedQueries, query]
              : savedQueries.map((entry, idx) => (idx === index ? query : entry)),
        };
      });
    },
    checkKeychain: async () => {
      const { available } = await ipc.keychainStatus();
      set({ keychainAvailable: available });
      return available;
    },
    saveProfile: async (profile, secrets) => {
      const saved = await ipc.saveProfile(profile, secrets);
      set(({ profiles }) => {
        const index = profiles.findIndex(({ id }) => id === saved.id);
        return { profiles: index < 0 ? [...profiles, saved] : profiles.map((entry, idx) => idx === index ? saved : entry) };
      });
      return saved;
    },
    deleteProfile: async (profileId) => {
      await ipc.deleteProfile(profileId);
      set(({ profiles }) => ({ profiles: profiles.filter(({ id }) => id !== profileId) }));
    },
    connect: async (profileId, runtimeSecrets, trustPolicy, expectedFingerprint) => {
      const existing = Object.values(get().openConnections).find((connection) => connection.profileId === profileId);
      if (existing) {
        set({ activeConnectionId: existing.connectionId });
        return existing;
      }
      const inflight = connecting.get(profileId);
      if (inflight) return inflight;
      const connect = ipc.connectProfile(profileId, runtimeSecrets, trustPolicy, expectedFingerprint).then((connection) => {
        const connectedAt = Math.floor(Date.now() / 1000);
        set(({ openConnections, profiles }) => ({
          openConnections: { ...openConnections, [connection.connectionId]: connection },
          activeConnectionId: connection.connectionId,
          profiles: profiles.map((entry) =>
            entry.id === profileId ? { ...entry, lastConnectedAt: connectedAt } : entry,
          ),
        }));
        return connection;
      }).finally(() => {
        connecting.delete(profileId);
      });
      connecting.set(profileId, connect);
      return connect;
    },
    disconnect: async (connectionId) => {
      try {
        await ipc.disconnectProfile(connectionId);
      } finally {
        schemaRequests.delete(connectionId);
        databaseRequests.delete(connectionId);
        set(({ openConnections, schemaCache, databasesCache, activeConnectionId }) => {
          const remainingConnections = { ...openConnections };
          const remainingSchemas = { ...schemaCache };
          const remainingDatabases = { ...databasesCache };
          delete remainingConnections[connectionId];
          delete remainingSchemas[connectionId];
          delete remainingDatabases[connectionId];
          return {
            openConnections: remainingConnections,
            schemaCache: remainingSchemas,
            databasesCache: remainingDatabases,
            activeConnectionId: activeConnectionId === connectionId
              ? Object.keys(remainingConnections)[0] ?? null
              : activeConnectionId,
          };
        });
      }
    },
    refreshSchema: async (connectionId) => {
      const request = {};
      schemaRequests.set(connectionId, request);
      try {
        const schema = await ipc.introspectSchema(connectionId);
        if (schemaRequests.get(connectionId) === request && Object.hasOwn(get().openConnections, connectionId)) {
          set(({ schemaCache }) => ({ schemaCache: { ...schemaCache, [connectionId]: schema } }));
        }
        return schema;
      } finally {
        if (schemaRequests.get(connectionId) === request) schemaRequests.delete(connectionId);
      }
    },
    refreshDatabases: async (connectionId) => {
      const request = {};
      databaseRequests.set(connectionId, request);
      try {
        const databases = await ipc.listDatabases(connectionId);
        if (databaseRequests.get(connectionId) === request && Object.hasOwn(get().openConnections, connectionId)) {
          set(({ databasesCache }) => ({ databasesCache: { ...databasesCache, [connectionId]: databases } }));
        }
        return databases;
      } finally {
        if (databaseRequests.get(connectionId) === request) databaseRequests.delete(connectionId);
      }
    },
    switchDatabase: async (connectionId, database) => {
      const updated = await ipc.switchDatabase(connectionId, database);
      schemaRequests.delete(connectionId);
      if (Object.hasOwn(get().openConnections, connectionId)) {
        set(({ openConnections, schemaCache }) => {
          const nextSchemas = { ...schemaCache };
          delete nextSchemas[connectionId];
          return {
            openConnections: { ...openConnections, [connectionId]: updated },
            schemaCache: nextSchemas,
          };
        });
      }
      return updated;
    },
    setActiveConnection: (connectionId) => {
      if (connectionId === null || Object.hasOwn(get().openConnections, connectionId)) {
        set({ activeConnectionId: connectionId });
      }
    },
  };
});
