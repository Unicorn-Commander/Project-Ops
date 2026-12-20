// Runtime stub for @/components/workspace-provider (test kit, see
// register.mjs). useWorkspace reads a settable active workspace so a test
// can place the caller in any workspace (role + isOperator) before render.
export interface TestWorkspace {
  id: string;
  name: string;
  role: string;
  isOperator?: boolean;
}

let active: TestWorkspace | null = null;

export function setTestWorkspace(workspace: TestWorkspace | null) {
  active = workspace;
}

export function useWorkspace() {
  return {
    workspaces: active ? [active] : [],
    activeWorkspaceId: active ? active.id : null,
    activeWorkspace: active,
    isLoading: false,
    workspaceLock: null,
    switchWorkspace: (_workspaceId: string) => {},
    refreshWorkspaces: async () => (active ? [active] : []),
  };
}
