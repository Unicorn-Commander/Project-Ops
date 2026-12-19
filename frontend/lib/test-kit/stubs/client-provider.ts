// Runtime stub for @/components/client-provider (test kit, see
// register.mjs): no client filter is active unless a test opts in.
let activeClientId: string | null = null;

export function setTestActiveClient(id: string | null) {
  activeClientId = id;
}

export function useClient() {
  return {
    clients: [],
    activeClientId,
    isLoading: false,
    setClient: (_id: string | null) => {
      activeClientId = _id;
    },
    refreshClients: async () => [],
  };
}
