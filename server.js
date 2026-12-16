#!/usr/bin/env node
// Z1N MCP — stdio transport, local.
// Reads, transaction builders, and the mint helpers. The unsigned
// mint transaction is built on the machine that signs.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerReadTools, registerBuilderTools, registerMintTools } from "./tools.js";

const server = new McpServer({ name: "z1n", version: "0.3.0" });

registerReadTools(server);
registerBuilderTools(server);
registerMintTools(server);

await server.connect(new StdioServerTransport());
