import { expect, test } from "bun:test";
import { AuthStorage, Effort } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseAgyModelList } from "../src/antigravity/catalog";
import { clearTodoMirror, mapNativeCall, readSubagentTranscript, translateTodoSteps } from "../src/antigravity/stream";
import { parseUsageGroups, usageCandidate, usageReport } from "../src/antigravity/usage";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { loadCliExtensionProviders } from "../src/sdk";

test("the bundled Antigravity extension registers its native provider for CLI resolution", async () => {
	await using tmp = await TempDir.create("antigravity-provider-");
	const authStorage = await AuthStorage.create(":memory:");
	const settings = await Settings.init({
		inMemory: true,
		cwd: tmp.path(),
		overrides: { extensions: [], disabledExtensions: [] },
	});
	const modelRegistry = new ModelRegistry(authStorage);
	try {
		await loadCliExtensionProviders(modelRegistry, settings, tmp.path(), {
			disableExtensionDiscovery: true,
			discoverModels: false,
		});
		const models = modelRegistry.getAll("all").filter(model => model.provider === "antigravity");
		expect(models.some(model => model.id === "gemini-nano-banana-3")).toBe(true);
		expect(modelRegistry.getDiscoveryProviderId("antigravity")).toBe("antigravity");
	} finally {
		authStorage.close();
		resetSettingsForTest();
	}
});

test("parses the live agy roster into effort-capable model families and drops images", () => {
	const roster = [
		"gemini-4-neon-high  Gemini Neon (high)",
		"gemini-4-neon-medium\tGemini Neon (medium)",
		"gemini-4-carbon\tGemini Carbon",
		"gemini-nano-banana-3\tNano Banana 3",
		"",
	].join("\n");
	const models = parseAgyModelList(roster);
	expect(models.map(model => model.id)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
	const neon = models[0];
	expect(neon?.name).toBe("Gemini Neon");
	expect(neon?.reasoning).toBe(true);
	expect(neon?.thinking?.defaultLevel).toBe(Effort.High);
	expect(neon?.thinking?.efforts).toEqual([Effort.Medium, Effort.High]);
	expect(models[1]?.thinking).toBeUndefined();
	expect(() => parseAgyModelList("no parseable rows")).toThrow(/parse the agy model list/);
});

test("normalizes agy usage groups into account-scoped limits and ranks by usable reset", () => {
	const payload = {
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini models",
						buckets: [
							{ id: "gemini-5h", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-20T12:00:00Z" },
							{ id: "gemini-week", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-25T00:00:00Z" },
						],
					},
					{
						name: "Claude and GPT models",
						buckets: [
							{ id: "third-party-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-20T11:30:00Z" },
						],
					},
				],
			},
		},
	};
	const text = JSON.stringify(payload);
	const groups = parseUsageGroups(text);
	expect(groups).not.toBeNull();
	const report = usageReport(text, "pilot@example.com", "account-1");
	expect(report?.metadata).toEqual({ email: "pilot@example.com", accountId: "account-1" });
	expect(report?.limits.map(limit => [limit.label, limit.window?.id, limit.status])).toEqual([
		["Gemini", "5h", "ok"],
		["Gemini", "7d", "ok"],
		["Claude/GPT", "5h", "exhausted"],
	]);
	expect(report?.limits[1]?.window?.durationMs).toBe(7 * 86_400_000);
	expect(report?.limits[0]?.scope).toMatchObject({ provider: "antigravity", accountId: "account-1", tier: "Gemini" });

	const gemini = usageCandidate(groups!, "gemini-4-carbon");
	expect(gemini.available).toBe(true);
	expect(gemini.expiresAt).toBe(Date.parse("2026-12-20T12:00:00Z"));
	const claude = usageCandidate(groups!, "claude-opus-5-5");
	expect(claude.available).toBe(false);
	expect(claude.expiresAt).toBe(Date.parse("2026-12-20T11:30:00Z"));
	expect(parseUsageGroups(JSON.stringify({ ...payload, status: "ERROR" }))).toBeNull();
});

test("reads a live subagent transcript until the child reaches its terminal response", async () => {
	await using tmp = await TempDir.create("antigravity-transcript-");
	const file = tmp.join("transcript.jsonl");
	const system = { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "ignore me" };
	const sent = {
		step_index: 1,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		model: "gemini-4-carbon-medium",
		input_tokens: 100,
		output_tokens: 20,
		content: "",
		tool_calls: [{ name: "send_message", args: { Message: '"SENT_RESULT"', Recipient: '"parent"' } }],
	};
	const confirmation = {
		step_index: 2,
		source: "MODEL",
		type: "GENERIC",
		status: "DONE",
		content: 'Created At: now\nMessage sent to "parent".',
	};
	const final = {
		step_index: 3,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		model: "gemini-4-carbon-medium",
		input_tokens: 30,
		output_tokens: 5,
		content: "FINAL_CHILD",
		tool_calls: null,
	};
	await Bun.write(file, `${[system, sent, confirmation].map(row => JSON.stringify(row)).join("\n")}\n`);
	const live = readSubagentTranscript([file], "fallback");
	expect(live.terminal).toBe(false);
	expect(live.sent).toBe(true);
	expect(live.activity).toBe("message sent");
	expect(live.response).toBe("SENT_RESULT");
	expect(live.messages.map(message => message.role)).toEqual(["assistant", "toolResult"]);
	expect(live.messages[0]?.content[0]).toMatchObject({ type: "toolCall", name: "send_message" });
	expect(live.messages[1]?.content[0]).toMatchObject({ type: "text", text: confirmation.content });
	expect([live.tokens, live.requests]).toEqual([120, 1]);

	await Bun.write(file, `${[system, sent, confirmation, final].map(row => JSON.stringify(row)).join("\n")}\n`);
	const done = readSubagentTranscript([file], "fallback");
	expect(done.terminal).toBe(true);
	expect(done.response).toBe("SENT_RESULT");
	expect(done.messages.map(message => message.role)).toEqual(["assistant", "toolResult", "assistant"]);
	expect(done.messages[2]?.content[0]).toMatchObject({ type: "text", text: "FINAL_CHILD" });
	expect([done.tokens, done.requests]).toEqual([155, 2]);
});

test("maps native agy tool calls and todo steps onto OMP cards", () => {
	expect(mapNativeCall("read_file", { Path: "src/app.ts", StartLine: 10, EndLine: 20 }, "/work")).toEqual({
		name: "read",
		arguments: { path: "src/app.ts", offset: 10, limit: 11 },
	});
	expect(mapNativeCall("write_file", { Path: "src/app.ts" }, "/work")).toEqual({
		name: "write",
		arguments: { path: "src/app.ts", content: "" },
		defer: true,
	});
	expect(
		mapNativeCall(
			"invoke_subagent",
			{ subagents: [{ type_name: "research", role: "Researcher", initial_prompt: "Check files" }] },
			"/work",
		),
	).toEqual({
		name: "task",
		arguments: {
			context: "Antigravity native subagent",
			tasks: [{ name: "Researcher", agent: "research", task: "Check files", solutionSpace: "Open-ended" }],
		},
	});
	const session = "antigravity-todo-test";
	try {
		const first = translateTodoSteps(session, {
			steps: [
				{ title: "Inspect", status: "pending" },
				{ title: "Edit", status: "in_progress" },
			],
		});
		expect(first[0]).toEqual({ op: "init", items: ["Inspect", "Edit"] });
		expect(first.some(op => op.op === "start" && op.task === "Edit")).toBe(true);
		const second = translateTodoSteps(session, {
			steps: [
				{ title: "Inspect", status: "completed" },
				{ title: "Edit", status: "in_progress" },
			],
		});
		expect(second).toEqual([{ op: "done", task: ["Inspect"] }]);
	} finally {
		clearTodoMirror(session);
	}
});
