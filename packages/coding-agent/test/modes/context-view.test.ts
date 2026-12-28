import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { buildSessionContextView, computeSessionContextCategories } from "../../src/session/context-view";
import { buildSystemPrompt } from "../../src/system-prompt";
import {
	computeNonMessageBreakdown,
	invalidateToolSchemaMetadata,
	type SystemPromptSources,
} from "@oh-my-pi/pi-coding-agent/session/context-usage";
import type { Skill } from "../../src/extensibility/skills";
import type { ContextViewData } from "@oh-my-pi/pi-coding-agent/session/context-view-model";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const sessions: AgentSession[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
});

function tool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} description`,
		parameters: type({ value: "string" }),
		async execute() {
			return { content: [{ type: "text", text: "result" }] };
		},
	};
}

function sessionWith(
	options: {
		prompt?: string[];
		sources?: SystemPromptSources;
		skills?: Skill[];
		messages?: AgentMessage[];
		tools?: AgentTool[];
		settings?: Settings;
		model?: Model;
		dialectResolver?: (model: Model) => Dialect | undefined;
	} = {},
): AgentSession {
	const tools = options.tools ?? [];
	const session = new AgentSession({
		agent: new Agent({
			dialectResolver: options.dialectResolver,
			initialState: {
				model: options.model ?? model,
				systemPrompt: options.prompt ?? ["opaque system"],
				tools,
				messages: options.messages ?? [],
			},
		}),
		sessionManager: SessionManager.inMemory(),
		settings: options.settings ?? Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		modelRegistry: { getApiKey: async () => "test-key" } as never,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		builtInToolNames: ["read"],
		skills: options.skills,
		systemPromptSources: options.sources,
	});
	sessions.push(session);
	return session;
}

function category(data: ContextViewData, id: string) {
	return data.categories.find(category => category.id === id)!;
}

function totalTokens(data: ContextViewData): number {
	return data.categories.reduce((sum, category) => sum + category.tokens, 0);
}

const reply = (content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	content,
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 0,
		output: 24,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 24,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 10,
});

function payloadReply(reader: Model, explicitThinking = false): AssistantMessage {
	const reasoning = { type: "reasoning", id: "rs_private", summary: [], encrypted_content: "private-ciphertext" };
	const text = { type: "text", text: "visible answer" } as const;
	return {
		...reply(
			explicitThinking
				? [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoning) }, text]
				: [text],
		),
		api: reader.api,
		provider: reader.provider,
		model: reader.id,
		stopReason: "stop",
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: reader.provider,
			dt: true,
			items: [
				reasoning,
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: text.text }] },
			],
		},
		usage: { ...reply([]).usage, output: 6_000, totalTokens: 6_000, reasoningTokens: 1_000 },
	};
}

describe("context snapshot capacity and savings", () => {
	it("keeps provider-anchored capacity when raw prompt estimates exceed the window", () => {
		const message = reply([{ type: "text", text: "saved answer" }]);
		message.usage.input = 100;
		message.usage.totalTokens = 124;
		const session = sessionWith({
			prompt: ["large prompt ".repeat(120000)],
			messages: [message],
			settings: Settings.isolated({ "compaction.enabled": true, "todo.enabled": false }),
		});
		const data = buildSessionContextView(session);
		const { breakdown } = data;
		expect(totalTokens(data)).toBeGreaterThan(breakdown.contextWindow);
		expect(breakdown.usedTokens).toBe(100);
		expect(breakdown.autoCompactBufferTokens).toBeGreaterThan(0);
		expect(breakdown.freeTokens + breakdown.autoCompactBufferTokens).toBe(breakdown.contextWindow - 100);
	});
});

describe("context categories without entries", () => {
	const messages: AgentMessage[] = [
		{ role: "user", content: "hello", timestamp: 1 },
		{
			...reply([
				{ type: "text", text: "visible answer" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
			]),
			usage: { ...reply([]).usage, input: 50_000, totalTokens: 50_024 },
		},
	];

	it("scales the category estimates to the usage the provider reported", () => {
		const session = sessionWith({ messages });
		const result = computeSessionContextCategories(session)!;
		const tokens = (id: string) => result.categories.find(category => category.id === id)!.tokens;

		expect(result.usedTokens).toBeGreaterThanOrEqual(50_000);
		expect(result.usedTokens).toBe(session.getContextUsage()!.tokens);
		expect(result.categories.reduce((sum, category) => sum + category.tokens, 0)).toBe(result.usedTokens);
		expect(tokens("tool-calls")).toBeGreaterThan(0);
		expect(tokens("assistant-messages")).toBeGreaterThan(0);
		expect(tokens("tool-output")).toBe(0);
	});

	it("reports the compaction threshold only while omp compacts on its own", () => {
		const breakdownWith = (methodOrder: string[]) =>
			computeSessionContextCategories(
				sessionWith({
					messages,
					settings: Settings.isolated({
						"compaction.enabled": true,
						"compaction.thresholdTokens": 100_000,
						"compaction.methodOrder": methodOrder,
						"todo.enabled": false,
					}),
				}),
			)!;

		expect(breakdownWith(["soft"])).toMatchObject({ thresholdTokens: 100_000, autoCompactBufferTokens: 100_000 });
		const off = breakdownWith([]);
		expect(off.thresholdTokens).toBeUndefined();
		expect(off.autoCompactBufferTokens).toBe(0);
	});

	it("reports nothing when the context window is unknown", () => {
		expect(
			computeSessionContextCategories(sessionWith({ model: { ...model, contextWindow: null } })),
		).toBeUndefined();
	});
});

describe("context snapshot prompt sources", () => {
	const skills: Skill[] = [
		{
			name: "fixture",
			description: "Use <T> & {{literal}} without expansion",
			filePath: "/nonexistent/SKILL.md",
			baseDir: "/nonexistent",
			source: "user",
		},
	];
	const instructionPath = "/nonexistent/instructions.md";
	const buildFixturePrompt = (
		customPrompt?: string,
		contextFiles = [{ path: instructionPath, content: "Unique instruction body" }],
	) =>
		buildSystemPrompt({
			cwd: import.meta.dir,
			personality: "none",
			activeRepoContext: null,
			customPrompt,
			contextFiles,
			skills,
		});
	const entryTexts = (data: ContextViewData, id: string) => category(data, id).entries.map(entry => entry.text);
	const changedNotice = (left: string) =>
		`${left} in System Prompt: the system prompt changed after it was built (e.g. by an extension hook or SDK callback).`;

	it.each([
		{ name: "bundled prompt", customPrompt: undefined, skill: "- fixture: Use <T> & {{literal}} without expansion" },
		{
			name: "literal custom prompt",
			customPrompt: "Literal custom policy.",
			skill: '<skill name="fixture">\nUse <T> & {{literal}} without expansion\n</skill>',
		},
	])("moves instruction files and skills out of System Prompt with the $name", async ({ customPrompt, skill }) => {
		const built = await buildFixturePrompt(customPrompt);
		const prompt = [...built.systemPrompt, "Additional effective policy"];
		const session = sessionWith({ prompt, sources: built.sources, skills, tools: [tool("read")] });
		const file = vi.spyOn(Bun, "file");
		const data = buildSessionContextView(session);
		expect(file).not.toHaveBeenCalled();
		expect(data.notices).toEqual([]);
		expect(category(data, "skills").entries).toMatchObject([
			{ label: "fixture", path: "/nonexistent/SKILL.md", text: skill },
		]);
		const instruction = `<file path="${instructionPath}">\nUnique instruction body\n</file>`;
		expect(category(data, "instruction-files").entries).toMatchObject([
			{ label: instructionPath, path: undefined, text: instruction },
		]);

		// Each fragment becomes a marker at its original position; the remaining text carries the tokens.
		const markers: Record<string, string> = {
			skills: "[Shown in Skills: fixture]",
			"instruction-files": `[Shown in Instruction Files: ${instructionPath}]`,
		};
		const system = category(data, "system-prompt");
		expect(system.entries.map(entry => entry.text)).toEqual(
			prompt.map(block => block.replace(skill, markers.skills).replace(instruction, markers["instruction-files"])),
		);
		for (const entry of system.entries) {
			for (const marker of entry.sourceMarkers ?? [])
				expect(entry.text.slice(marker.start, marker.end)).toBe(markers[marker.category]);
			expect(entry.tokens).toBe(
				session.agent.tokenizer.countTokens(
					entry.text.replace(markers.skills, "").replace(markers["instruction-files"], ""),
				),
			);
		}
		expect(system.entries.flatMap(entry => entry.sourceMarkers ?? []).map(marker => marker.category)).toEqual([
			"skills",
			"instruction-files",
		]);

		// The status line counts the same sources, so its categories match the viewer's.
		const totals = (id: string) => category(data, id).entries.reduce((sum, entry) => sum + entry.tokens, 0);
		const status = computeNonMessageBreakdown(session, session.agent.tokenizer);
		expect([status.skillsTokens, status.instructionFilesTokens]).toEqual([
			totals("skills"),
			totals("instruction-files"),
		]);
		expect(status.systemPromptTokens + status.systemContextTokens).toBe(totals("system-prompt"));
	});

	it("keeps sources of changed or moved blocks in System Prompt with the changed-prompt notice", async () => {
		const built = await buildFixturePrompt();
		const [policy, project] = built.systemPrompt;
		const changed = buildSessionContextView(
			sessionWith({ prompt: [`${policy}\nhook addition`, project!], sources: built.sources, skills }),
		);
		expect(changed.notices).toEqual([changedNotice("1 skill stays")]);
		expect(entryTexts(changed, "skills")).toEqual([]);
		expect(entryTexts(changed, "instruction-files")).toHaveLength(1);
		expect(entryTexts(changed, "system-prompt")[0]).toContain("- fixture: Use <T>");

		const moved = buildSessionContextView(
			sessionWith({ prompt: [project!, policy!], sources: built.sources, skills }),
		);
		expect(moved.notices).toEqual([changedNotice("1 instruction file and 1 skill stay")]);
		expect(entryTexts(moved, "skills")).toEqual([]);
		expect(entryTexts(moved, "instruction-files")).toEqual([]);
		expect(entryTexts(moved, "system-prompt")).toEqual([project, policy]);

		const edited = buildSessionContextView(
			sessionWith({
				prompt: [policy!, project!.replace("Unique instruction body", "Edited instruction body")],
				sources: built.sources,
				skills,
			}),
		);
		expect(edited.notices).toEqual([changedNotice("1 instruction file stays")]);
		expect(entryTexts(edited, "instruction-files")).toEqual([]);
		expect(entryTexts(edited, "system-prompt")[1]).toContain("Edited instruction body");
	});

	it("keeps a replacement prompt and its empty blocks in System Prompt", async () => {
		const built = await buildFixturePrompt();
		const data = buildSessionContextView(
			sessionWith({ prompt: ["Replacement policy", ""], sources: built.sources, skills }),
		);
		expect(data.notices).toEqual([changedNotice("1 instruction file and 1 skill stay")]);
		expect(entryTexts(data, "instruction-files")).toEqual([]);
		expect(entryTexts(data, "system-prompt")).toEqual(["Replacement policy", ""]);
	});

	it.each<{ listing: string; attributed: string[] }>([
		{
			listing: "{% for skill in skills %}\n* {{ skill.name }} — {{ skill.description }}\n{% endfor %}",
			attributed: ["* fixture — Use <T> & {{literal}} without expansion"],
		},
		// Iterations that share a line cannot be isolated; the listing stays in System Prompt.
		{ listing: "Skills: {% for skill in skills %}{{ skill.name }} {% endfor %}", attributed: [] },
	])("attributes skills a custom template lists on their own lines: $listing", async ({ listing, attributed }) => {
		const built = await buildSystemPrompt({
			cwd: import.meta.dir,
			personality: "none",
			activeRepoContext: null,
			contextFiles: [{ path: instructionPath, content: "Unique instruction body" }],
			skills,
			systemPromptTemplate: `Custom policy\n${listing}`,
		});
		const data = buildSessionContextView(sessionWith({ prompt: built.systemPrompt, sources: built.sources, skills }));
		expect(data.notices).toEqual([]);
		expect(entryTexts(data, "skills")).toEqual(attributed);
		expect(category(data, "instruction-files").entries.map(entry => entry.label)).toEqual([instructionPath]);
	});

	it("attributes every instruction file when an earlier one leaves a code fence open", async () => {
		const built = await buildFixturePrompt(undefined, [
			{ path: "/nonexistent/a.md", content: "```\nunclosed" },
			{ path: "/nonexistent/b.md", content: "| a   | b |" },
		]);
		// The open fence stays inside its own file: the next file is still formatted.
		expect(built.systemPrompt.join("\n")).not.toContain("| a   | b |");
		const data = buildSessionContextView(sessionWith({ prompt: built.systemPrompt, sources: built.sources, skills }));
		expect(data.notices).toEqual([]);
		expect(category(data, "instruction-files").entries.map(entry => entry.label)).toEqual([
			"/nonexistent/a.md",
			"/nonexistent/b.md",
		]);
	});
});

describe("context snapshot tool schemas", () => {
	it("shows and charges the committed definitions until the model or tool head changes", () => {
		const search = tool("search");
		search.examples = [{ call: { value: "example query" } }];
		const session = sessionWith({
			tools: [search],
			dialectResolver: model => (model.id === "in-band" ? "glm" : undefined),
		});
		const { agent } = session;
		agent.intentTracing = true;
		agent.commitWireTools();
		search.description = "new description ".repeat(20);
		const check = (spec = agent.normalizedTools()[0]!) => {
			const tokens = agent.tokenizer.countTokens(
				[spec.name, spec.description, JSON.stringify(spec.parameters)].filter(Boolean),
			);
			const data = buildSessionContextView(session);
			const entry = category(data, "custom-tools").entries[0]!;
			expect(entry.text).toContain(JSON.stringify(spec.parameters, null, 2));
			if (spec.description) expect(entry.text).toContain(spec.description);
			expect(entry.text.match(/example query/g) ?? []).toHaveLength(spec.description ? 1 : 0);
			expect(entry.tokens).toBe(tokens);
			expect(data.breakdown.categories.find(item => item.id === "systemTools")!.tokens).toBe(tokens);
			expect(session.getContextUsage()?.tokens).toBe(tokens + agent.tokenizer.countTokens(session.systemPrompt));
		};
		check();
		agent.setModel({ ...model, id: "other-reader" });
		// An unavailable standby definition must not hide the active tool's injected intent field.
		agent.setStandbyTools([
			{
				...tool("offline"),
				get description(): string {
					throw new Error("Standby description unavailable");
				},
			},
		]);
		check();
		agent.setStandbyTools([]);
		agent.intentTracing = false;
		check();
		search.description = "updated live";
		invalidateToolSchemaMetadata(agent.state.tools);
		check();
		agent.setModel(model);
		check();
		agent.commitWireTools();
		check();

		agent.intentTracing = true;
		agent.pruneToolDescriptions = true;
		agent.commitWireTools();
		check();
		// The dialect keeps descriptions in its prompt even though normalizedTools() is empty.
		agent.setModel({ ...model, id: "in-band" });
		check(agent.commitWireTools()!.tools[0]!);
	});

	it("keeps a tool inspectable when its schema is cyclic", () => {
		const broken = tool("cyclic");
		const schema: Record<string, unknown> = {};
		schema.self = schema;
		broken.parameters = schema as never;
		const session = sessionWith({ tools: [broken] });
		const data = buildSessionContextView(session);
		expect(category(data, "custom-tools").entries[0]?.text).toContain("Schema unavailable");
	});

	it("charges tool definitions what the usage breakdown charges the roster", () => {
		const session = sessionWith({ tools: [tool("first"), tool("second")] });
		const data = buildSessionContextView(session);
		const definitions = [...category(data, "built-in-tools").entries, ...category(data, "custom-tools").entries];
		const roster = data.breakdown.categories.find(item => item.id === "systemTools")!.tokens;
		expect(roster).toBeGreaterThan(0);
		expect(definitions.reduce((sum, entry) => sum + entry.tokens, 0)).toBe(roster);
	});
});

describe("context snapshot assistant reasoning", () => {
	it("separates assistant blocks without charging reasoning usage repeatedly and shows only signature sizes", () => {
		const message = reply([
			{ type: "text", text: "visible answer" },
			{ type: "thinking", thinking: "readable thought", thinkingSignature: "private-signature" },
			{ type: "thinking", thinking: "", thinkingSignature: "private-encoded-thinking" },
			{ type: "redactedThinking", data: "private-ciphertext" },
			{ type: "toolCall", name: "read", id: "duplicate", arguments: { path: "notes.txt" } },
		]);
		const session = sessionWith({ prompt: [], messages: [message] });
		const data = buildSessionContextView(session);
		expect(category(data, "assistant-messages").entries.map(entry => entry.text)).toEqual(["visible answer"]);
		const thinking = category(data, "assistant-thinking").entries;
		expect(thinking[0]?.text).toBe("readable thought");
		// Signature-only and redacted blocks still get readable placeholder text.
		for (const entry of thinking.slice(1)) expect(entry.text.trim()).not.toBe("");
		// Signature and ciphertext blocks show their size and nothing else.
		expect(thinking.map(entry => entry.info)).toEqual([
			expect.stringContaining("17"),
			expect.stringContaining("24"),
			expect.stringContaining("18"),
		]);
		expect(category(data, "tool-calls").entries[0]?.text).toContain('"path": "notes.txt"');
		expect(totalTokens(data)).toBe(session.agent.tokenizer.countMessages([message]));
		expect(JSON.stringify(data)).not.toMatch(/private-signature|private-encoded-thinking|private-ciphertext/);
	});

	it("prices the latest surviving signed turn until a newer assistant response survives replay", () => {
		const message: AssistantMessage = {
			...reply([
				{ type: "thinking", thinking: "retained excerpt", thinkingSignature: "private-signature" },
				{ type: "toolCall", id: "call", name: "read", arguments: { path: "notes.md" } },
			]),
			stopReason: "length",
			usage: { ...reply([]).usage, output: 1000 },
		};
		const session = sessionWith({ prompt: [], messages: [message] });
		const initial = buildSessionContextView(session);
		expect(totalTokens(initial)).toBe(1000);
		expect(category(initial, "assistant-thinking").tokens).toBe(1000 - category(initial, "tool-calls").tokens);

		session.agent.appendMessage({ ...reply([]), stopReason: "length" });
		expect(totalTokens(buildSessionContextView(session))).toBe(1000);

		const next = reply([{ type: "text", text: "new response" }]);
		session.agent.appendMessage(next);
		const updated = buildSessionContextView(session);
		expect(totalTokens(updated)).toBe(
			session.agent.tokenizer.countMessage(message) + session.agent.tokenizer.countMessage(next),
		);
		expect(category(updated, "assistant-thinking").tokens).toBe(
			session.agent.tokenizer.countTokens("retained excerpt"),
		);
		expect(totalTokens(initial)).toBe(1000);
		expect(JSON.stringify(updated)).not.toContain("private-signature");
	});

	it.each([
		{ name: "payload-only reasoning", explicitThinking: false },
		{ name: "payload with an explicit thinking block", explicitThinking: true },
	])("counts one reasoning budget without exposing its payload: $name", ({ explicitThinking }) => {
		const reader = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol")!;
		const message = payloadReply(reader, explicitThinking);
		const session = sessionWith({ model: reader, prompt: [], messages: [message] });
		const before = structuredClone(session.messages);
		const data = buildSessionContextView(session);
		const visibleTokens = session.agent.tokenizer.countTokens("visible answer");
		const thinking = category(data, "assistant-thinking");
		expect(thinking.entries).toEqual([expect.objectContaining({ tokens: 1_000, timestamp: message.timestamp })]);
		expect(thinking.tokens).toBe(1_000);
		expect(category(data, "assistant-messages").tokens).toBe(visibleTokens);
		expect(totalTokens(data)).toBe(visibleTokens + 1_000);
		expect(JSON.stringify(data)).not.toMatch(/private-ciphertext|rs_private|encrypted_content/);
		expect(session.messages).toEqual(before);
	});

	it("keeps the tokenizer's thinking budget at message scope without assigning it to individual blocks", () => {
		const reader = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol")!;
		const summary = "A visible summary of the second reasoning item.";
		const message: AssistantMessage = {
			...reply([
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: summary },
				{ type: "text", text: "Answer" },
			]),
			api: reader.api,
			provider: reader.provider,
			model: reader.id,
			stopReason: "stop",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: reader.provider,
				dt: true,
				items: [
					{ type: "reasoning", id: "rs_first", summary: [], encrypted_content: "private-first" },
					{
						type: "reasoning",
						id: "rs_second",
						summary: [{ type: "summary_text", text: summary }],
						encrypted_content: "private-second",
					},
					{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer" }] },
				],
			},
			usage: { ...reply([]).usage, output: 1033, reasoningTokens: 846 },
		};
		const session = sessionWith({ model: reader, prompt: [], messages: [message] });
		const data = buildSessionContextView(session);
		const thinking = category(data, "assistant-thinking");
		const messageTokens = session.agent.tokenizer.countMessage(message);
		const reasoningBudget = messageTokens - session.agent.tokenizer.countTokens("Answer");
		expect(thinking.tokens).toBe(reasoningBudget);
		expect(thinking.entries.map(entry => entry.thinkingGroup?.tokens)).toEqual([reasoningBudget, reasoningBudget]);
		expect(thinking.entries.map(entry => entry.tokens)).toEqual([0, 0]);
		expect(totalTokens(data)).toBe(messageTokens);
		expect(JSON.stringify(data)).not.toMatch(/private-first|private-second|rs_first|rs_second/);

		session.agent.setModel(getBundledModel("openai-codex", "gpt-6-sol")!);
		const demoted = buildSessionContextView(session);
		expect(category(demoted, "assistant-thinking").tokens).toBe(session.agent.tokenizer.countTokens(summary));
	});

	it.each([
		{ name: "unmeasured interruption", reasoningTokens: undefined, interrupted: true },
		{ name: "measured zero", reasoningTokens: 0, interrupted: false },
	])("distinguishes empty thinking with zero usage: $name", ({ reasoningTokens, interrupted }) => {
		const message: AssistantMessage = {
			...reply([{ type: "thinking", thinking: "" }]),
			stopReason: "aborted",
			usage: { ...reply([]).usage, output: 0, totalTokens: 0, reasoningTokens },
		};
		const data = buildSessionContextView(sessionWith({ prompt: [], messages: [message] }));
		const thinking = category(data, "assistant-thinking");
		expect(thinking.tokens).toBe(0);
		expect(thinking.entries[0]?.interrupted).toBe(interrupted);
	});
});

describe("context snapshot message projection and snapshots", () => {
	it("keeps a tool call without arguments inspectable and charges no phantom thinking", () => {
		const call = { type: "toolCall", name: "read", id: "call", arguments: undefined };
		const assistant = reply([call as unknown as AssistantMessage["content"][number]]);
		const data = buildSessionContextView(sessionWith({ messages: [assistant] }));
		expect(category(data, "tool-calls").entries[0]).toMatchObject({ label: "read", text: "null" });
		expect(category(data, "assistant-thinking").entries).toEqual([]);
	});

	it("keeps included bash execution output while excluding python executions", () => {
		const messages: AgentMessage[] = [
			{
				role: "bashExecution",
				command: "echo kept",
				output: "saved stdout",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 1,
			},
			{
				role: "pythonExecution",
				code: "print('excluded')",
				output: "hidden",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 2,
			},
		];
		const session = sessionWith({ messages });
		const data = buildSessionContextView(session);
		expect(category(data, "tool-output").children?.map(group => group.label)).toEqual(["bash"]);
		expect(category(data, "tool-output").entries[0]?.text).toContain("saved stdout");
		expect(JSON.stringify(data)).not.toContain("excluded");
	});

	it("counts original image content rather than its display summary without exposing binary data", () => {
		const message: AgentMessage = {
			role: "user",
			content: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
			timestamp: 5,
		};
		const session = sessionWith({ messages: [message] });
		const data = buildSessionContextView(session);
		const users = category(data, "user-messages").entries;
		expect(users).toEqual([
			expect.objectContaining({
				text: expect.stringContaining("image/png"),
				tokens: session.agent.tokenizer.countMessages([message]),
			}),
		]);
		expect(JSON.stringify(data)).not.toContain("aGVsbG8=");
	});
});

describe("context snapshot tool calls and output", () => {
	it("groups retained server-tool calls and results while replacing provider ciphertext with its size", () => {
		const message = reply([
			{
				type: "anthropicServerTool",
				block: { type: "server_tool_use", id: "search", name: "web_search", input: { query: "release notes" } },
			},
			{
				type: "anthropicServerTool",
				block: {
					type: "server_tool_use",
					id: "tools",
					name: "tool_search_tool_regex",
					input: { pattern: "read.*" },
				},
			},
			{
				type: "anthropicServerTool",
				block: {
					type: "tool_search_tool_result",
					tool_use_id: "tools",
					content: [{ type: "tool_reference", tool_name: "read_file" }],
				},
			},
			{
				type: "anthropicServerTool",
				block: {
					type: "web_search_tool_result",
					tool_use_id: "search",
					content: [
						{
							type: "web_search_result",
							title: "Release notes",
							url: "https://example.org/releases",
							encrypted_content: "private-ciphertext",
							signature: "private-signature",
						},
					],
				},
			},
		]);
		const session = sessionWith({ prompt: [], messages: [message] });
		const before = structuredClone(message);
		const data = buildSessionContextView(session);
		const calls = category(data, "tool-calls").entries;
		expect(calls.map(entry => [entry.label, entry.callId])).toEqual([
			["web_search", "search"],
			["tool_search_tool_regex", "tools"],
		]);
		expect(JSON.parse(calls[0]!.text).input).toEqual({ query: "release notes" });
		const results = category(data, "tool-output");
		expect(results.entries.map(entry => [entry.label, entry.callId, entry.timestamp])).toEqual([
			["tool_search_tool_regex", "tools", message.timestamp],
			["web_search", "search", message.timestamp],
		]);
		expect(JSON.parse(results.entries[0]!.text).content).toEqual([
			{ type: "tool_reference", tool_name: "read_file" },
		]);
		const [shown] = JSON.parse(results.entries[1]!.text).content;
		expect(shown).toMatchObject({
			type: "web_search_result",
			title: "Release notes",
			url: "https://example.org/releases",
		});
		// Ciphertext fields keep their size but never their bytes.
		expect(shown.encrypted_content).toContain("18");
		expect(shown.signature).toContain("17");
		expect(JSON.stringify(data)).not.toMatch(/private-ciphertext|private-signature/);
		expect(category(data, "assistant-messages").entries).toEqual([]);
		expect(totalTokens(data)).toBe(session.agent.tokenizer.countMessages([message]));
		expect(message).toEqual(before);
	});

	it("sorts tool groups by token totals and saved results by timestamp then conversation order", () => {
		const result = (name: string, text: string, timestamp: number): AgentMessage => ({
			role: "toolResult",
			toolName: name,
			toolCallId: "duplicate",
			content: [{ type: "text", text }],
			isError: false,
			timestamp,
		});
		const session = sessionWith({
			messages: [
				result("small", "b", 20),
				result("large", "large ".repeat(100), 30),
				result("small", "a", 10),
				result("small", "c", 20),
			],
		});
		const output = category(buildSessionContextView(session), "tool-output");
		expect(output.children?.map(group => group.label)).toEqual(["large", "small"]);
		expect(output.children?.[1]?.entries.map(entry => entry.text)).toEqual(["a", "b", "c"]);
		expect(output.entries.map(entry => entry.text)).toEqual(["a", "b", "c", "large ".repeat(100)]);
		expect(new Set(output.entries.map(entry => entry.id)).size).toBe(4);
		expect(output.tokens).toBe(output.children!.reduce((sum, group) => sum + group.tokens, 0));
	});
});
