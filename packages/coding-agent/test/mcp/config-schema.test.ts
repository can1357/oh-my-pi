import { expect, test } from "bun:test";
import { generateMcpSchema, MCP_SCHEMA_PATH } from "../../scripts/gen-mcp-schema";

test("committed mcp-schema.json matches a fresh `bun run gen:mcp-schema`", async () => {
	expect(await Bun.file(MCP_SCHEMA_PATH).text()).toBe(generateMcpSchema());
});
