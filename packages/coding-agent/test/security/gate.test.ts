import { describe, expect, test } from "bun:test";
import { Settings } from "../../src/config/settings";
import { LspTool } from "../../src/lsp";
import { buildSystemPrompt } from "../../src/system-prompt";
import { createTools, type ToolSession } from "../../src/tools";

function toolSession(settings: Settings): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		skipPythonPreflight: true,
		restrictToolNames: true,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};
}

async function promptWithSecurity(securityEnabled: boolean): Promise<string> {
	const { systemPrompt } = await buildSystemPrompt({
		cwd: process.cwd(),
		contextFiles: [],
		skills: [],
		toolNames: ["read"],
		workspaceTree: {
			rootPath: process.cwd(),
			rendered: "",
			truncated: false,
			totalLines: 0,
			agentsMdFiles: [],
		},
		activeRepoContext: null,
		securityEnabled,
		includeModelInPrompt: false,
	});
	return systemPrompt.join("\n");
}

describe("security feature gate", () => {
	test.each([false, true])("advertises the security tool and URL only when enabled (%s)", async enabled => {
		const settings = Settings.isolated({ "security.enabled": enabled });
		try {
			const tools = await createTools(toolSession(settings), ["security_scan"]);
			expect(tools.map(tool => tool.name)).toEqual(enabled ? ["security_scan"] : []);
			expect((await promptWithSecurity(enabled)).includes("security://")).toBe(enabled);
		} finally {
			settings.cancelPendingSaves();
		}
	});

	test("restricted security sessions retain read-only LSP access", async () => {
		const restricted = Settings.isolated();
		const session = {
			...toolSession(restricted),
			enableLsp: true,
			lspReadOnly: true,
			restrictToolNames: true,
		};
		try {
			expect((await createTools(session, ["lsp"])).map(tool => tool.name)).toEqual(["lsp"]);
			const lsp = new LspTool(session);
			await expect(
				lsp.execute("rename", {
					action: "rename",
					file: "src/example.ts",
					line: 1,
					symbol: "example",
					new_name: "renamed",
				}),
			).rejects.toThrow("disabled in this read-only session");
		} finally {
			restricted.cancelPendingSaves();
		}
	});
});
