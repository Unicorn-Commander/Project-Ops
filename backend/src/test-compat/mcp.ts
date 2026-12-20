type ToolHandler = (args: any) => Promise<any> | any;
type Registration = (name: string, schema: unknown, handler: ToolHandler) => void;

let registration: Registration | undefined;
let lastConstruction: { serverInfo: unknown; options: unknown } | undefined;

export function setMcpToolRegistration(next: Registration): void {
  registration = next;
}

/** The (serverInfo, options) of the most recently constructed McpServer. */
export function getLastMcpServerConstruction() {
  return lastConstruction;
}

export class McpServer {
  constructor(serverInfo: unknown, options: unknown) {
    lastConstruction = { serverInfo, options };
  }

  registerTool(name: string, schema: unknown, handler: ToolHandler): void {
    registration?.(name, schema, handler);
  }
}
