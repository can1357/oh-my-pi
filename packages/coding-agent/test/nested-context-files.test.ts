import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AuthStorage, type Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

type ToolCall = { name: string; arguments: Record<string, unknown> };

function text(context: Context): string {
	return context.messages
		.flatMap(message =>
			typeof message.content === "string"
				? [message.content]
				: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])),
		)
		.join("\n");
}

function read(file: string): ToolCall {
	return { name: "read", arguments: { path: file } };
}

describe("Nested context files", () => {
	let temp: TempDir;
	let root: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		temp = TempDir.createSync("@nested-context-files-");
		root = path.join(temp.path(), "repo");
		const files: Record<string, string> = {
			"AGENTS.md": "ROOT-RULES",
			"pkg/AGENTS.md": "PKG-RULES\n\n",
			"pkg/src/CLAUDE.md": "SRC-RULES",
			"pkg/src/a.ts": "export const a = 1;\n",
			"pkg/node_modules/dep/AGENTS.md": "DEP-RULES",
			"pkg/node_modules/dep/index.js": "module.exports = 1;\n",
			"cased/AGENTS.md": "CASED-RULES",
			"cased/Node_Modules/dep/AGENTS.md": "CASED-DEP-RULES",
			"cased/Node_Modules/dep/index.js": "module.exports = 1;\n",
			".hidden/AGENTS.md": "HIDDEN-RULES",
			".hidden/notes.txt": "hidden\n",
			"imports/AGENTS.md": "IMPORTS-RULES\n@notes.md\n",
			"imports/notes.md": "IMPORTED-NOTES\n",
			"imports/x.txt": "x\n",
			"written/AGENTS.md": "WRITE-RULES",
			"edited/AGENTS.md": "EDIT-RULES",
			"edited/x.txt": "before\n",
			"rewritten/AGENTS.md": "AST-RULES",
			"rewritten/x.ts": "foo();\n",
			"moved/AGENTS.md": "MOVE-RULES",
			"moved/x.txt": "x\n",
			"fenced/AGENTS.md": "FENCE-RULES\n\n```sh\nmake",
			"fenced/x.txt": "x\n",
			"configured/.omp/AGENTS.md": "CONFIG-RULES",
			"configured/x.txt": "x\n",
		};
		for (const [file, content] of Object.entries(files)) await Bun.write(path.join(root, file), content);
		authStorage = await AuthStorage.create(path.join(temp.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(async () => {
		for (const session of sessions) await session.dispose();
		authStorage.close();
		temp.removeSync();
	});

	async function open(
		options: { nested?: boolean; noContextFiles?: boolean; excludeAgentsMd?: boolean; editMode?: string } = {},
		sessionManager = SessionManager.inMemory(root),
	) {
		const { session } = await createAgentSession({
			cwd: root,
			agentDir: temp.path(),
			modelRegistry,
			sessionManager,
			toolNames: ["read", "write", "edit", "ast_edit"],
			settings: Settings.isolated({
				"contextFiles.nested": options.nested ?? true,
				"edit.mode": options.editMode ?? "replace",
				"edit.enforceSeenLines": false,
				"archive.enabled": false,
				"async.enabled": false,
				"compaction.enabled": false,
				"todo.enabled": false,
			}),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			noContextFiles: options.noContextFiles,
			excludeAgentsMd: options.excludeAgentsMd,
		});
		sessions.push(session);
		return session;
	}

	/** Runs one prompt whose model makes each batch of tool calls in turn; returns the context of every model call. */
	async function drive(session: AgentSession, batches: ToolCall[][]): Promise<string[]> {
		const mock = createMockModel({
			responses: [
				...batches.map(batch => ({ content: batch.map(call => ({ type: "toolCall" as const, ...call })) })),
				{ content: ["done"] },
			],
			handler: { content: ["done"] },
		});
		session.agent.streamFn = mock.stream;
		await session.prompt("go");
		return mock.calls.map(call => text(call.context));
	}

	function delivered(session: AgentSession) {
		return session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "nested-context",
		);
	}

	it("loads each directory's files shallowest first before the next model call, and only once", async () => {
		const session = await open();
		const contexts = await drive(session, [[read("pkg/src/a.ts")], [read("pkg/src/a.ts")]]);
		expect(contexts[0]).not.toContain("PKG-RULES");
		const pkg = contexts[1]!.indexOf("PKG-RULES");
		expect(pkg).toBeGreaterThan(-1);
		expect(contexts[1]!.indexOf("SRC-RULES")).toBeGreaterThan(pkg);
		expect(contexts[2]!.split("SRC-RULES")).toHaveLength(2);
		expect(contexts.join("\n")).not.toContain("ROOT-RULES");
		expect(delivered(session)).toEqual([
			expect.objectContaining({
				display: false,
				details: { paths: [path.join(root, "pkg/AGENTS.md"), path.join(root, "pkg/src/CLAUDE.md")] },
			}),
		]);
	});

	it("closes a code fence a file leaves open, and still sends the file once", async () => {
		const session = await open();
		const contexts = await drive(session, [[read("fenced/x.txt")], [read("fenced/x.txt")]]);
		expect(contexts[1]).toContain("make\n```\n</file>");
		expect(delivered(session)).toHaveLength(1);
	});

	it("names the directory a config-directory file governs", async () => {
		const session = await open();
		const contexts = await drive(session, [[read("configured/x.txt")]]);
		const file = path.join(root, "configured/.omp/AGENTS.md");
		expect(contexts[1]).toContain(`<file path="${file}" scope="${path.join(root, "configured")}">`);
	});

	it("delivers one message for a batch of parallel calls", async () => {
		const session = await open();
		const contexts = await drive(session, [[read("pkg/src/a.ts"), read("imports/x.txt")]]);
		expect(contexts[1]).toContain("SRC-RULES");
		expect(contexts[1]).toContain("IMPORTS-RULES");
		expect(delivered(session)).toHaveLength(1);
	});

	it.each([
		["write", { name: "write", arguments: { path: "written/new.txt", content: "new\n" } }, "WRITE-RULES"],
		[
			"edit",
			{ name: "edit", arguments: { path: "edited/x.txt", old_string: "before", new_string: "after" } },
			"EDIT-RULES",
		],
		[
			"ast_edit",
			{ name: "ast_edit", arguments: { ops: [{ pat: "foo()", out: "bar()" }], paths: ["rewritten/x.ts"] } },
			"AST-RULES",
		],
	] as const)("loads the files of a directory %s touches", async (_tool, call, marker) => {
		const session = await open();
		const contexts = await drive(session, [[call]]);
		expect(contexts[1]).toContain(marker);
	});

	it("loads the files of the directory a move leaves", async () => {
		const session = await open({ editMode: "apply_patch" });
		const patch = "*** Begin Patch\n*** Update File: moved/x.txt\n*** Move to: x.txt\n*** End Patch";
		const contexts = await drive(session, [[{ name: "apply_patch", arguments: { input: patch } }]]);
		expect(await Bun.file(path.join(root, "x.txt")).text()).toBe("x\n");
		expect(contexts[1]).toContain("MOVE-RULES");
	});

	it("expands @ imports in a nested file and sends it once", async () => {
		const session = await open();
		const contexts = await drive(session, [[read("imports/x.txt")], [read("imports/x.txt")]]);
		expect(contexts[1]).toContain("IMPORTED-NOTES");
		expect(delivered(session)).toHaveLength(1);
	});

	it("skips dependency and hidden directories but not their parents", async () => {
		const session = await open();
		const contexts = await drive(session, [
			[read("pkg/node_modules/dep/index.js"), read("cased/Node_Modules/dep/index.js"), read(".hidden/notes.txt")],
		]);
		expect(contexts[1]).toContain("PKG-RULES");
		expect(contexts[1]).toContain("CASED-RULES");
		expect(contexts[1]).not.toContain("DEP-RULES");
		expect(contexts[1]).not.toContain("HIDDEN-RULES");
	});

	it("loads nothing for a failed call", async () => {
		const session = await open();
		await drive(session, [[read("pkg/missing.ts")]]);
		expect(delivered(session)).toHaveLength(0);
	});

	it("loads a replayed read's files before the continuation /retry resumes", async () => {
		const session = await open();
		const interrupted = {
			type: "toolCall" as const,
			id: "call_1",
			name: "read",
			arguments: { path: "pkg/src/a.ts" },
		};
		session.agent.replaceMessages([
			{ role: "user", content: "go", timestamp: Date.now() },
			{ ...createAssistantMessage(""), content: [interrupted], stopReason: "toolUse" },
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "Execution interrupted" }],
				isError: true,
				timestamp: Date.now(),
			},
			{ ...createAssistantMessage(""), stopReason: "aborted", errorMessage: "Interrupted by user" },
		]);
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		session.agent.streamFn = mock.stream;
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(text(mock.calls[0]!.context)).toContain("PKG-RULES");
		expect(delivered(session)).toHaveLength(1);
	});

	it.each([
		["the setting is off", { nested: false }],
		["context files are disabled", { noContextFiles: true }],
	])("loads nothing when %s", async (_case, options) => {
		const session = await open(options);
		await drive(session, [[read("pkg/src/a.ts")]]);
		expect(delivered(session)).toHaveLength(0);
	});

	it("drops AGENTS.md but keeps CLAUDE.md when AGENTS.md is excluded", async () => {
		const session = await open({ excludeAgentsMd: true });
		const contexts = await drive(session, [[read("pkg/src/a.ts")]]);
		expect(contexts[1]).toContain("SRC-RULES");
		expect(contexts[1]).not.toContain("PKG-RULES");
	});

	it("loads a file again at the next touch once shake shortens its message", async () => {
		const session = await open();
		await drive(session, [[read("pkg/src/a.ts")]]);
		await session.shake("elide", {
			config: { protectTokens: 0, minSavings: 0, fenceMinTokens: 1, protectedTools: [] },
		});
		const shaken = delivered(session);
		expect(shaken).toHaveLength(1);
		expect(JSON.stringify(shaken[0])).not.toContain("SRC-RULES");
		const contexts = await drive(session, [[read("pkg/src/a.ts")]]);
		expect(contexts[1]).toContain("SRC-RULES");
	});

	it("does not repeat files a resumed conversation still holds", async () => {
		const sessionDir = path.join(temp.path(), "sessions");
		const first = await open({}, SessionManager.create(root, sessionDir));
		await drive(first, [[read("pkg/src/a.ts")]]);
		const file = first.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persistent session");
		await first.dispose();
		sessions.splice(sessions.indexOf(first), 1);
		const resumed = await open({}, await SessionManager.open(file, sessionDir));
		const contexts = await drive(resumed, [[read("pkg/src/a.ts")]]);
		expect(contexts[1]!.split("SRC-RULES")).toHaveLength(2);
		expect(delivered(resumed)).toHaveLength(1);
	});
});
