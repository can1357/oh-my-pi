/**
 * `bun run gen:mcp-schema`: regenerates `src/config/mcp-schema.json` from
 * `src/mcp/config-schema.ts`. `test/mcp/config-schema.test.ts` fails when it is stale.
 */
import * as path from "node:path";
import { buildMcpConfigJsonSchema } from "../src/mcp/config-schema";

export const MCP_SCHEMA_PATH = path.resolve(import.meta.dir, "../src/config/mcp-schema.json");

export function generateMcpSchema(): string {
	return `${JSON.stringify(buildMcpConfigJsonSchema(), null, 2)}\n`;
}

if (import.meta.main) {
	await Bun.write(MCP_SCHEMA_PATH, generateMcpSchema());
	console.log(`wrote ${path.relative(process.cwd(), MCP_SCHEMA_PATH)}`);
}
