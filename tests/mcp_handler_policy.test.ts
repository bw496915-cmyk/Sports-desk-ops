import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatStandaloneMcpHelp } from "../cli/sportsdesk_mcp_cli.ts";
import { McpToolHandler } from "../lib/mcp_tool_handler.ts";
import {
  SPORTSDESK_MCP_TOOL_NAMES,
  createSportsdeskMcpServer,
  runDecodeNshFrameTool,
  runGetChannelProvenanceTool,
} from "../lib/sportsdesk_mcp_server.ts";
import { MCP_TOOL_NAMES as BUN_DOCS_MCP_TOOL_NAMES } from "../scripts/bun_docs_mcp.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

async function listServerTools(server: McpServer): Promise<ListedTool[]> {
  const client = new Client({
    name: "mcp-handler-policy-test",
    version: "1.0.0",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
  }
}

function findUntypedSchemaProperties(
  schema: Record<string, unknown>,
  path: string,
  offenders: string[],
): void {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object") return;
  for (const [key, rawChild] of Object.entries(
    properties as Record<string, unknown>,
  )) {
    const childPath = `${path}.${key}`;
    if (!rawChild || typeof rawChild !== "object") {
      offenders.push(`${childPath}: missing schema object`);
      continue;
    }
    const child = rawChild as Record<string, unknown>;
    const hasConstraint =
      typeof child.type === "string" ||
      Array.isArray(child.type) ||
      Array.isArray(child.enum) ||
      Array.isArray(child.anyOf) ||
      Array.isArray(child.oneOf) ||
      Array.isArray(child.allOf) ||
      child.const !== undefined;
    if (!hasConstraint) {
      offenders.push(`${childPath}: untyped property schema {}`);
      continue;
    }
    if (child.type === "object") {
      if (
        !child.properties ||
        typeof child.properties !== "object" ||
        Object.keys(child.properties as Record<string, unknown>).length === 0
      ) {
        if (child.additionalProperties === undefined) {
          offenders.push(`${childPath}: object schema has no properties`);
        }
      } else {
        findUntypedSchemaProperties(child, childPath, offenders);
      }
    }
  }
}

function assertToolContracts(
  serverLabel: string,
  tools: ListedTool[],
  expectedNames: readonly string[],
): void {
  const actualNames = tools.map((tool) => tool.name).sort();
  expect(actualNames).toEqual([...expectedNames].sort());

  const untypedOffenders: string[] = [];
  for (const tool of tools) {
    expect(
      typeof tool.description === "string" &&
        tool.description.trim().length > 0,
    ).toBe(true);
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.annotations?.destructiveHint).toBe(false);
    findUntypedSchemaProperties(
      tool.inputSchema as Record<string, unknown>,
      `${serverLabel}.${tool.name}`,
      untypedOffenders,
    );
  }
  expect(untypedOffenders).toEqual([]);
}

describe("MCP handler policy", () => {
  test("sportsdesk-ops MCP server exposes typed read-only schemas, annotations, and matches its SSOT tool tuple", async () => {
    const opsTools = await listServerTools(createSportsdeskMcpServer());

    assertToolContracts("sportsdesk-ops", opsTools, SPORTSDESK_MCP_TOOL_NAMES);

    const helpText = formatStandaloneMcpHelp();
    for (const tool of opsTools) {
      expect(helpText).toContain(tool.name);
    }
  });

  test("every registered MCP tool is documented in its owning reference doc", () => {
    const standardsDoc = readFileSync(
      resolve(REPO_ROOT, "docs/engineering-standards.md"),
      "utf8",
    );
    const bunMcpDoc = readFileSync(
      resolve(REPO_ROOT, "docs/bun-mcp.md"),
      "utf8",
    );

    const missingOpsDocs = SPORTSDESK_MCP_TOOL_NAMES.filter(
      (name) => !standardsDoc.includes(`\`${name}\``),
    );
    expect(missingOpsDocs).toEqual([]);

    const missingBunDocs = BUN_DOCS_MCP_TOOL_NAMES.filter(
      (name) => !bunMcpDoc.includes(name),
    );
    expect(missingBunDocs).toEqual([]);
  });

  test("every registered local MCP tool is exercised in its server test suite", () => {
    const opsTests = [
      readFileSync(
        resolve(REPO_ROOT, "tests/sportsdesk_mcp_server.test.ts"),
        "utf8",
      ),
      readFileSync(
        resolve(REPO_ROOT, "tests/sportsdesk_mcp_core_helper_tools.test.ts"),
        "utf8",
      ),
    ].join("\n");

    const untestedOpsTools = SPORTSDESK_MCP_TOOL_NAMES.filter(
      (name) => !opsTests.includes(`"${name}"`),
    );
    expect(untestedOpsTools).toEqual([]);
  });

  test("McpToolHandler.errorResult redacts sensitive credential and path patterns", () => {
    const res = McpToolHandler.errorResult(
      new Error(
        "upstream rejected Bearer secret-live-token-xyz from /Users/operator/.env",
      ),
      "ERR_MCP_TEST",
    );
    expect(res.isError).toBe(true);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("secret-live-token-xyz");
    expect(serialized).not.toContain("/Users/operator/.env");
    expect(serialized).toContain("Bearer [REDACTED]");
    expect(serialized).toContain("[REDACTED_PATH]");
  });

  test("MCP tool error paths redact secrets/paths and enforce output byte caps", async () => {
    // 1. sportsdesk-ops tool error paths must redact secrets and placeholder home paths.
    const badColor = runGetChannelProvenanceTool({
      color: "Bearer secret-live-token-9999 /Users/operator/.env",
    });
    expect(badColor.isError).toBe(true);
    const badColorText = JSON.stringify(badColor);
    expect(badColorText).not.toContain("secret-live-token-9999");
    expect(badColorText).not.toContain("/Users/operator/.env");
    expect(badColorText).toContain("Bearer [REDACTED]");
    expect(badColorText).toContain("[REDACTED_PATH]");

    const badFrame = runDecodeNshFrameTool({
      payload: "Bearer secret-frame-token-7777 /home/ci/key.txt",
      encoding: "hex",
    });
    expect(badFrame.isError).toBe(true);
    const badFrameText = JSON.stringify(badFrame);
    expect(badFrameText).not.toContain("secret-frame-token-7777");
    expect(badFrameText).not.toContain("/home/ci/key.txt");

    // 2. McpToolHandler.execute enforces fail-closed output size cap.
    const oversized = await McpToolHandler.execute(
      {
        toolName: "bounded_probe",
        inputSchema: {},
        fallbackErrorCode: "ERR_MCP_TEST",
        maxOutputBytes: 256,
        handler: () => ({ blob: "x".repeat(2048) }),
      },
      {},
    );
    expect(oversized.isError).toBe(true);
    expect(JSON.stringify(oversized)).toContain("ERR_MCP_OUTPUT_TOO_LARGE");

    // 3. Static guard: MCP server entrypoint must redact startup/shutdown errors
    // and sportsdesk_mcp_server.ts must not emit raw unredacted isError blocks.
    const cliSource = readFileSync(
      resolve(REPO_ROOT, "cli/sportsdesk_mcp_cli.ts"),
      "utf8",
    );
    const mainIdx = cliSource.indexOf("if (import.meta.main)");
    expect(
      mainIdx,
      "cli/sportsdesk_mcp_cli.ts missing import.meta.main",
    ).toBeGreaterThan(-1);
    expect(cliSource.slice(mainIdx)).toContain(
      "McpToolHandler.redactErrorText",
    );

    const opsServerSource = readFileSync(
      resolve(REPO_ROOT, "lib/sportsdesk_mcp_server.ts"),
      "utf8",
    );
    const rawIsErrorMatches = [
      ...opsServerSource.matchAll(/isError:\s*true/gu),
    ];
    for (const match of rawIsErrorMatches) {
      const snippet = opsServerSource.slice(match.index, match.index + 450);
      expect(snippet).toContain("McpToolHandler.redactErrorText");
    }
  });
});
