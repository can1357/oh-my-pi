import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseArgs } from "../src/cli/args";
import { scanPrepaintArgv } from "../src/cli/prepaint";
import { CliUsageError } from "../src/cli/usage-error";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { buildSessionOptions } from "../src/main";
import { SessionManager } from "../src/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("--no-mcp flag", () => {
	it("parses as a boolean flag without consuming positional arguments", () => {
		const parsed = parseArgs(["--no-mcp", "hello"]);
		expect(parsed).toMatchObject({ noMcp: true, messages: ["hello"], unrecognizedFlags: [] });
	});

	it("rejects combining --no-mcp with --only-mcp", () => {
		expect(() => parseArgs(["--no-mcp", "--only-mcp", "github"])).toThrow(CliUsageError);
	});

	it("keeps speculative prepaint safe", () => {
		expect(scanPrepaintArgv(["--no-mcp"])).toMatchObject({ mode: "on", safe: true });
	});

	it("disables MCP in buildSessionOptions", async () => {
		using tempDir = TempDir.createSync("cli-no-mcp-flag-");
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		try {
			const settings = Settings.isolated({ "compaction.enabled": false });
			const withFlag = await buildSessionOptions(
				parseArgs(["--no-mcp"]),
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(withFlag.enableMCP).toBe(false);

			const withoutFlag = await buildSessionOptions(
				parseArgs([]),
				[],
				SessionManager.inMemory(),
				modelRegistry,
				settings,
			);
			expect(withoutFlag.enableMCP).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});
});
