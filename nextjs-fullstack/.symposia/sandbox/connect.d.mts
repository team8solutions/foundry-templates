// Types for #sandbox/connect.

/** The call did not succeed. The message is safe to show to a visitor. */
export declare class ConnectError extends Error {
  /** The HTTP status of the failed request, when there was one. */
  status?: number;
}
export interface CallToolOptions {
  /** For a tool that changes something: pass the same key on a retry and it runs once. */
  idempotencyKey?: string;
}
/** Run one tool of a connected app (for example `callTool("gmail", "GMAIL_FETCH_EMAILS", { max_results: 5 })`) and return its result. Server code only. */
export declare function callTool(integration: string, tool: string, input?: Record<string, unknown>, options?: CallToolOptions): Promise<unknown>;
export interface AvailableTool {
  integration: string;
  name: string;
  read: string[];
  write: string[];
}
/** The tools this app may use right now. */
export declare function availableTools(): Promise<AvailableTool[]>;
