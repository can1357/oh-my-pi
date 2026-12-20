import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
	};
}

describe("AgentSession.getAllToolInfos", () => {
	it("reports built-in, extension and MCP provenance for downstream extension consumers", async () => {
		using tempDir = TempDir.createSync("getalltools-toolinfo-");
		const authStorage = createInMemoryAuthStorage();
		const sourcePath = tempDir.join("tools", "git.ts");
		const read = createTool("read");
		let descriptionReads = 0;
		const custom = Object.defineProperty(createTool("custom"), "description", {
			get() {
				descriptionReads++;
				return "rendered on read";
			},
		});
		const mcp = (name: string, mcpReadOnlyHint?: boolean) =>
			Object.assign(createTool(`mcp__mail_${name}`), {
				mcpServerName: "mail",
				mcpToolName: name,
				mcpReadOnlyHint,
			});
		const tools = [read, custom, createTool("git"), mcp("search", true), mcp("send", false), mcp("archive")];
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: getBundledModel("openai", "gpt-4o-mini"), systemPrompt: ["test"], tools: [read] },
				streamFn: createMockModel().stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" }),
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: [read.name],
			extensionRunner: {
				getRegisteredTool: (name: string) =>
					name === "git"
						? {
								extensionPath: "./extension.ts",
								definition: { sourcePath: "./tools/git.ts" },
								sourceInfo: { path: sourcePath, source: "extension", scope: "temporary", origin: "top-level" },
							}
						: undefined,
			} as never,
		});
		try {
			descriptionReads = 0;
			const byName = new Map(session.getAllToolInfos().map(tool => [tool.name, tool]));
			// Listing must not render descriptions (eval re-renders its doc on every read).
			expect(descriptionReads).toBe(0);
			const customInfo = byName.get("custom")!;
			expect(customInfo.description).toBe("rendered on read");
			customInfo.description = "rewritten by an extension";
			expect(customInfo.description).toBe("rewritten by an extension");
			expect(byName.get("read")?.sourceInfo.source).toBe("builtin");
			expect(byName.get("read")).not.toHaveProperty("mcpServerName");
			expect(byName.get("read")).not.toHaveProperty("mcpReadOnlyHint");
			expect(byName.get("custom")?.sourceInfo).toMatchObject({ source: "extension", path: "<extension:custom>" });
			expect(byName.get("git")?.sourceInfo).toMatchObject({ source: "extension", path: sourcePath });
			expect(byName.get("mcp__mail_search")).toMatchObject({
				mcpServerName: "mail",
				mcpToolName: "search",
				mcpReadOnlyHint: true,
			});
			expect(byName.get("mcp__mail_send")?.mcpReadOnlyHint).toBe(false);
			expect(byName.get("mcp__mail_archive")?.mcpToolName).toBe("archive");
			expect(byName.get("mcp__mail_archive")).not.toHaveProperty("mcpReadOnlyHint");
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	// Special tools register after the factory built-ins; with tool commands on,
	// the session's built-in set came from createTools and used to omit them.
	for (const commands of [true, false]) {
		it(`reports host special tools as builtin with tools.commands=${commands}`, async () => {
			using tempDir = TempDir.createSync("getalltools-special-");
			const authStorage = createInMemoryAuthStorage();
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" }),
				settings: Settings.isolated({ "tools.commands": commands }),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
			});
			try {
				const byName = new Map(session.getAllToolInfos().map(t => [t.name, t.sourceInfo]));
				for (const name of ["propose", "resolve", "reject"]) {
					expect(byName.get(name)).toMatchObject({ source: "builtin", path: `<builtin:${name}>` });
				}
			} finally {
				await session.dispose();
				authStorage.close();
			}
		}, 60_000);
	}
});
