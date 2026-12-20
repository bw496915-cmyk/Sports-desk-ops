#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for `dsh-plugin-sportsdesk-gslive-player-report`.
 *
 * Exposes the exact four read-only tools from `./index.js` (`createToolDefinitions`)
 * over newline-delimited JSON-RPC 2.0 stdio transport (MCP 2024-11-05 / 2025-03-26).
 *
 * Runs directly under either Bun or plain Node >= 20 with no `node_modules` required:
 *   bun  dsh-plugin-gslive-player-report/mcp.mjs
 *   node dsh-plugin-gslive-player-report/mcp.mjs
 *
 * Stdout carries MCP JSON-RPC frames only; diagnostics go to stderr.
 *
 * @module dsh-plugin-sportsdesk-gslive-player-report/mcp
 */

import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createToolDefinitions } from "./index.js";

export const MCP_SERVER_NAME = "gslive-player-report";
export const MCP_SERVER_VERSION = "0.2.1";
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

/**
 * Create a tool registry map keyed by tool name.
 *
 * @param {unknown} [rawConfig]
 */
export function createMcpToolRegistry(rawConfig) {
  const definitions = createToolDefinitions(rawConfig);
  return {
    list: definitions.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        title: tool.name,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    })),
    byName: new Map(definitions.map((tool) => [tool.name, tool])),
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Process one parsed JSON-RPC 2.0 MCP message.
 * Returns `null` for notifications that expect no response.
 *
 * @param {unknown} message
 * @param {ReturnType<typeof createMcpToolRegistry>} registry
 */
export async function handleJsonRpcMessage(message, registry) {
  if (
    typeof message !== "object" ||
    message === null ||
    Array.isArray(message)
  ) {
    return jsonRpcError(null, -32600, "Invalid Request: expected JSON object");
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = hasId ? message.id : null;
  const method = message.method;

  if (message.jsonrpc !== "2.0" || typeof method !== "string") {
    return hasId
      ? jsonRpcError(
          id,
          -32600,
          "Invalid Request: missing jsonrpc 2.0 or method",
        )
      : null;
  }

  // Notifications carry no `id` and expect no reply.
  if (!hasId) {
    return null;
  }

  if (method === "initialize") {
    const requested =
      typeof message.params?.protocolVersion === "string" &&
      message.params.protocolVersion.trim() !== ""
        ? message.params.protocolVersion.trim()
        : DEFAULT_PROTOCOL_VERSION;
    return jsonRpcResult(id, {
      protocolVersion: requested,
      capabilities: {
        tools: {
          listChanged: false,
        },
      },
      serverInfo: {
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
      },
    });
  }

  if (method === "ping") {
    return jsonRpcResult(id, {});
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, { tools: registry.list });
  }

  if (method === "tools/call") {
    const toolName = message.params?.name;
    const rawArgs = message.params?.arguments ?? {};
    if (typeof toolName !== "string" || toolName.trim() === "") {
      return jsonRpcError(
        id,
        -32602,
        "Invalid params: tools/call requires name",
      );
    }
    const tool = registry.byName.get(toolName);
    if (tool === undefined) {
      return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
    }
    if (
      typeof rawArgs !== "object" ||
      rawArgs === null ||
      Array.isArray(rawArgs)
    ) {
      return jsonRpcError(
        id,
        -32602,
        "Invalid params: arguments must be a JSON object",
      );
    }
    try {
      const result = await tool.execute(rawArgs);
      return jsonRpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: result?.ok === false,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return jsonRpcError(id, -32603, msg);
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function startStdioMcpServer(rawConfig) {
  const registry = createMcpToolRegistry(rawConfig);
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify(jsonRpcError(null, -32700, "Parse error: invalid JSON"))}\n`,
      );
      return;
    }
    void handleJsonRpcMessage(parsed, registry).then((response) => {
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    });
  });

  return rl;
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isEntrypoint) {
  startStdioMcpServer();
}
