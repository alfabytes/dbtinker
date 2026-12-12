import { create } from "zustand";

interface RedisRefreshState {
  revisions: Record<string, number>;
  bump: (connectionId: string) => void;
}

export const useRedisRefreshStore = create<RedisRefreshState>()((set) => ({
  revisions: {},
  bump: (connectionId) =>
    set((state) => ({
      revisions: {
        ...state.revisions,
        [connectionId]: (state.revisions[connectionId] ?? 0) + 1,
      },
    })),
}));
