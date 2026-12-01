import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// A single tool result larger than this floods the agent's context, so Markdown is cut with a hint on
// how to get the rest. 0 disables the cut.
export const DEFAULT_MAX_RESPONSE_CHARS = 60_000;

/** Per-server settings the tool layer needs, resolved once by the entry point instead of read from the environment. */
export type ServerLimits = {
  /** Maximum characters of Markdown per result; 0 means unlimited. */
  maxResponseChars: number;
  /** Extra directories downloads may be saved into, besides the download directory. */
  attachmentRoots: string[];
};

const limitsByServer = new WeakMap<McpServer, ServerLimits>();

/**
 * Remembers the limits of one server, so the tools registered on it can read them.
 *
 * @param server MCP server.
 * @param limits Settings of that server.
 */
export function setLimits(server: McpServer, limits: ServerLimits): void {
  limitsByServer.set(server, limits);
}

/**
 * Reads the limits of a server.
 *
 * @param server MCP server the tool is registered on.
 * @returns Its limits; the defaults when none were set.
 */
export function limitsOf(server: McpServer): ServerLimits {
  return limitsByServer.get(server) ?? { maxResponseChars: DEFAULT_MAX_RESPONSE_CHARS, attachmentRoots: [] };
}
