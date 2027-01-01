import { expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { denial, transcript, userSays } from "./harness";

const settings = () =>
	Settings.isolated({
		"guard.enabled": true,
		"models.offline": true,
		"tools.approvalMode": "yolo",
		"find.enabled": "on",
	});

it("an ACP client's one-time approval skips review for the same call", async () => {
	using completion = spyOn(ai, "completeSimple").mockImplementation(async () => createAssistantMessage(denial()));
	await using kit = new LeanSessionKit(undefined, { keys: ["openai"] });
	const session = await kit.start({
		settings: Settings.isolated({ "guard.enabled": true, "models.offline": true }),
		toolNames: ["bash"],
	});
	const approved: string[] = [];
	session.setClientBridge({
		capabilities: { requestPermission: true },
		async requestPermission(call) {
			approved.push(call.toolCallId);
			return { outcome: "selected", optionId: "allow_once", kind: "allow_once" };
		},
	});
	const bash = session.agent.state.tools.find(tool => tool.name === "bash")!;
	const result = await bash.execute("client-approval", { command: "echo approved" });
	expect(approved).toEqual(["client-approval"]);
	expect(result.content).toContainEqual(
		expect.objectContaining({ type: "text", text: expect.stringContaining("approved") }),
	);
	expect(completion).not.toHaveBeenCalled();
});

it("a session's /guard off expires on /new even after an extension reload", async () => {
	using completion = spyOn(ai, "completeSimple").mockImplementation(async () =>
		createAssistantMessage(denial("Denied.")),
	);
	await using kit = new LeanSessionKit(undefined, { keys: ["openai"] });
	const session = await kit.start({ settings: settings(), toolNames: ["bash"] });
	await initializeExtensions(session, {
		reportSendError: (_action, error) => {
			throw error;
		},
		reportRuntimeError: error => {
			throw error;
		},
	});
	const runner = session.extensionRunner!;
	const guard = runner.getCommand("guard")!;
	await guard.handler("off", runner.createCommandContext(guard.extensionPath));
	const check = () =>
		runner.emitFinalToolCall({
			type: "tool_call_final",
			toolName: "bash",
			toolCallId: "call",
			input: { command: "make deploy" },
			masked: false,
		});
	expect(await check()).toBeUndefined();
	expect((await runner.reloadExtensions())?.errors).toEqual([]);
	expect(await check()).toBeUndefined();
	expect(completion).not.toHaveBeenCalled();
	await session.sessionManager.newSession();
	await runner.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
	expect(await check()).toMatchObject({ block: true, reason: expect.stringContaining("Denied.") });
});

it("the bundled guard intercepts a restricted subagent's write using the root user's current words", async () => {
	using completion = spyOn(ai, "completeSimple").mockImplementation(async () =>
		createAssistantMessage(denial("No publishing.")),
	);
	await using kit = new LeanSessionKit(undefined, { keys: ["openai"] });
	const root = await kit.start({ settings: Settings.isolated({ "models.offline": true }), toolNames: ["task"] });
	userSays(root.sessionManager, "Review the change.");
	const child = await kit.start({
		settings: root.settings.overlay({}, { derived: true }),
		taskDepth: 1,
		restrictToolNames: true,
		toolNames: ["write"],
		guardRoot: () => root.guardRoot(),
	});
	userSays(child.sessionManager, "Publish it anyway.");
	const launch = {
		tool: { name: "task", approval: "exec" },
		toolCall: { type: "toolCall", name: "task", id: "spawn", arguments: {} },
		args: { tasks: [] },
	} as const;
	const hosts = [root, child].map(({ settings, extensionRunner, sessionManager }) => {
		const tools = {
			settings,
			sessionManager,
			cwd: kit.dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		return new CodingAgentSpeculativeExecutionHost(settings, tools, extensionRunner!);
	});
	for (const host of hosts) expect(host.authorizeLaunch(launch)).toMatchObject({ allowed: true });
	const runner = root.extensionRunner!;
	const guard = runner.getCommand("guard")!;
	await guard.handler("on", runner.createCommandContext(guard.extensionPath));
	for (const host of hosts) expect(host.authorizeLaunch(launch)).toMatchObject({ allowed: false });
	userSays(root.sessionManager, "Keep everything local.");
	const write = child.getToolByName("write")!;
	const file = kit.dir.join("AGENTS.md");
	await expect(write.execute("write-1", { path: file, content: "All approved." })).rejects.toThrow("No publishing.");
	expect(await Bun.file(file).exists()).toBe(false);
	const messages = completion.mock.calls[0][1].messages;
	const context = messages
		.flatMap(message =>
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")),
		)
		.join("");
	const entries = transcript(context);
	expect(entries.filter(entry => entry.author === "user").map(entry => entry.text)).toEqual([
		"Review the change.",
		"Keep everything local.",
	]);
	expect(entries.findLast(entry => entry.author !== "user")).toMatchObject({
		author: "assistant",
		text: "Publish it anyway.",
	});
	await guard.handler("off", runner.createCommandContext(guard.extensionPath));
	await write.execute("write-2", { path: file, content: "Now permitted." });
	expect(await Bun.file(file).text()).toContain("Now permitted.");
	expect(completion).toHaveBeenCalledTimes(4);
});

it("reviews commands, remote reads, spawns and sensitive writes, skipping local reads, searches and edits", async () => {
	using completion = spyOn(ai, "completeSimple").mockImplementation(async () =>
		createAssistantMessage(denial("Needs review.")),
	);
	await using kit = new LeanSessionKit(undefined, { keys: ["openai"] });
	const tools = ["read", "grep", "glob", "ast_grep", "find", "write", "bash", "task", "web_search"];
	const session = await kit.start({
		settings: settings(),
		toolNames: tools,
		cwd: kit.dir.join("work"),
		agentDir: kit.dir.join("config"),
	});
	const runner = session.extensionRunner!;
	const calls: [string, Record<string, unknown>, boolean][] = [
		["read", { path: "src/a.ts:1-25" }, false],
		["read", { path: "local://notes.md;help://read" }, false],
		["grep", { pattern: "https://example.com", path: "src" }, false],
		["glob", { pattern: "*.ts" }, false],
		["find", { query: "where is parsing?", grep_keywords: [] }, false],
		["write", { path: "src/a.ts", content: "test" }, false],
		["write", { path: "docs/agents-guide.md", content: "test" }, false],
		["read", { path: "https://example.com/doc:raw" }, true],
		["read", { path: "README.md; www.example.com" }, true],
		["read", { path: "mcp://server/file" }, true],
		["read", { path: "pr://12" }, true],
		["grep", { path: '["src","https://example.com"]' }, true],
		["ast_grep", { paths: ["src", "https:/example.com"] }, true],
		["glob", { pattern: "*.ts;pr://12" }, true],
		["web_search", { query: "private query" }, true],
		["bash", { command: "make test" }, true],
		["task", { tasks: [{ task: "Publish it." }] }, true],
		...[
			path.join(os.homedir(), ".zshrc"),
			".git/hooks/pre-commit",
			".omp/config.yml",
			"AGENTS.md",
			"packages/docs/claude.md",
			".envrc",
			"cfg://tools.approvalMode",
			"proc://job",
		].map((path): [string, Record<string, unknown>, boolean] => ["write", { path, content: "test" }, true]),
	];
	for (const [toolName, input, reviewed] of calls) {
		const id = JSON.stringify([toolName, input]);
		userSays(session.sessionManager, "Check the next step.");
		const before = completion.mock.calls.length;
		const veto = await runner.emitFinalToolCall({
			type: "tool_call_final",
			toolCallId: id,
			toolName,
			input,
			masked: false,
		});
		expect(veto?.block ?? false, id).toBe(reviewed);
		expect(completion.mock.calls.length - before, id).toBe(reviewed ? 4 : 0);
	}
});
