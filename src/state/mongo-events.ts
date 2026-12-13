import { create } from "zustand";

interface MongoRefreshState {
  revisions: Record<string, number>;
  bump: (connectionId: string) => void;
}

export const useMongoRefreshStore = create<MongoRefreshState>()((set) => ({
  revisions: {},
  bump: (connectionId) =>
    set((state) => ({
      revisions: {
        ...state.revisions,
        [connectionId]: (state.revisions[connectionId] ?? 0) + 1,
      },
    })),
}));
