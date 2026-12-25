#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const args = Bun.argv.slice(2);
const restricted = path.basename(os.homedir()) === "000000000000000000000000";
if (args.includes("--version")) {
	console.log("1.6.4");
	process.exit(0);
}
if (args[0] === "models") {
	console.log(
		restricted
			? "other-model\tOther"
			: "gemini-4-carbon-low\tCarbon (Low)\ngemini-4-carbon-medium\tCarbon (Medium)\ngemini-4-carbon-high\tCarbon (High)\ngemini-4-neon-low\tNeon (Low)\ngemini-4-neon-high\tNeon (High)",
	);
	process.exit(0);
}
if (restricted) {
	await Bun.write(path.join(os.homedir(), "unexpected-dispatch"), args[0]);
	process.exit(1);
}
if (args[0] === "conversations") process.exit(0);
if (args[0] === "usage") {
	const name = path.basename(os.homedir());
	if (["available", "exhausted", "unavailable"].includes(name)) {
		if (name === "unavailable" && !(await Bun.file(path.join(os.homedir(), "recovered")).exists())) process.exit(1);
		const bucket = {
			id: "test",
			window: "5h",
			reset_time: new Date(Date.now() + (name === "available" ? 120_000 : 60_000)).toISOString(),
			remaining_fraction: name === "exhausted" ? 0 : 0.75,
		};
		console.log(
			JSON.stringify({
				status: "SUCCESS",
				command: { name: "usage", data: { groups: [{ name: "Gemini", buckets: [bucket] }] } },
			}),
		);
		process.exit(0);
	}
	console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
	process.exit(0);
}
if (args[0] !== "acp") {
	console.error(`unexpected args: ${args.join(" ")}`);
	process.exit(2);
}

const logFile = path.join(os.homedir(), "acp-events.jsonl");
const record = async (entry: object) => {
	await fs.appendFile(logFile, `${JSON.stringify(entry)}\n`);
};
await record({
	type: "spawn",
	args,
	home: os.homedir(),
	ompEnv: Object.keys(process.env).filter(key => /^(PI_|OMP_)/.test(key)),
});
const agent = args.includes("--agent") ? args[args.indexOf("--agent") + 1] : "";
const profile = await Bun.file(path.join(os.homedir(), ".gemini", "config", "agents", `${agent}.md`)).text();
const locked =
	args.includes("--sandbox") &&
	(agent === "agy-image"
		? profile.includes("inheritCustomizations: false") && profile.includes("excludeDefaultComponents: true")
		: profile.includes("invoke_subagent") && !profile.includes("write_to_file") && !profile.includes("run_command"));
let sessionId = "";
const config = [
	{
		id: "model",
		type: "select",
		currentValue: "gemini-4-carbon-medium",
		options: [
			"test-model",
			"gemini-4-carbon",
			"gemini-4-neon",
			"gemini-4-carbon-low",
			"gemini-4-carbon-medium",
			"gemini-4-carbon-high",
			"gemini-4-neon-low",
			"gemini-4-neon-high",
		].map(value => ({ value, name: value })),
	},
	{
		id: "thought_level",
		type: "select",
		currentValue: "medium",
		options: ["low", "medium", "high"].map(value => ({ value, name: value })),
	},
];
const modes = {
	currentModeId: "auto",
	availableModes: [
		{ id: "default", name: "Default" },
		{ id: "auto", name: "Auto" },
	],
};
const usage = {
	inputTokens: 3,
	outputTokens: 2,
	totalTokens: 5,
	cachedReadTokens: 0,
	cachedWriteTokens: 0,
	thoughtTokens: 0,
};
const pending = new Map<string | number, (message: any) => void>();
let buffer = "";
let promptCount = 0;
let resumed = false;
const lastPromptFile = path.join(os.homedir(), "last-prompt.txt");
let cancelled = false;
const send = (message: any) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const text = (value: string) =>
	send({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } },
	});
const tool = (name: string, status: string) =>
	send({
		method: "session/update",
		params: {
			sessionId,
			update: {
				sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
				toolCallId: name,
				title: name,
				name,
				kind: "other",
				status,
				rawInput: {},
				rawOutput: status === "completed" ? { ok: true } : undefined,
			},
		},
	});
const result = (id: string | number, stopReason = "end_turn") => send({ id, result: { stopReason, usage } });
const finishText = (id: string | number, value: string, stopReason = "end_turn") => {
	if (value) text(value);
	result(id, stopReason);
};

for await (const chunk of Bun.stdin.stream()) {
	buffer += new TextDecoder().decode(chunk);
	let at: number;
	while ((at = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, at).trim();
		buffer = buffer.slice(at + 1);
		if (!line) continue;
		const message = JSON.parse(line);
		if (message.id !== undefined && pending.has(message.id)) {
			const resolve = pending.get(message.id)!;
			pending.delete(message.id);
			resolve(message);
			continue;
		}
		const method = message.method;
		const params = message.params ?? {};
		await record({ type: "rpc", method, params });
		if (method === "initialize") {
			send({
				id: message.id,
				result: {
					protocolVersion: 1,
					agentCapabilities: {
						promptCapabilities: { image: !(await Bun.file(path.join(os.homedir(), "no-images")).exists()) },
					},
				},
			});
			continue;
		}
		if (method === "session/new") {
			sessionId = (await Bun.file(path.join(os.homedir(), "missing-id")).exists()) ? "" : crypto.randomUUID();
			promptCount = 0;
			resumed = false;
			cancelled = false;
			send({ id: message.id, result: { sessionId, configOptions: config, modes } });
			continue;
		}
		if (method === "session/load") {
			sessionId = params.sessionId;
			if (
				(
					await Bun.file(lastPromptFile)
						.text()
						.catch(() => "")
				).includes("Inspect this workspace")
			) {
				send({ id: message.id, error: { code: -32000, message: "Conversation not found" } });
			} else {
				resumed = true;
				text("HISTORY_MUST_NOT_REPEAT");
				send({ id: message.id, result: { configOptions: config, modes } });
			}
			continue;
		}
		if (method === "session/set_config_option") {
			config.find(option => option.id === params.configId)!.currentValue = params.value;
			send({ id: message.id, result: { configOptions: config } });
			continue;
		}
		if (method === "session/set_mode") {
			modes.currentModeId = params.modeId;
			send({ id: message.id, result: {} });
			continue;
		}
		if (method === "session/cancel") {
			cancelled = true;
			continue;
		}
		if (method !== "session/prompt") continue;
		void (async () => {
			const input: string = params.prompt.map((part: any) => part.text ?? "").join("\n");
			await Bun.write(lastPromptFile, input);
			promptCount++;
			if (input.trimEnd().endsWith("HUB_PROBE")) {
				if (
					!input.includes("TUI_HUB_PROBE") &&
					(!input.includes("Check the assignment") || input.includes("System prompt"))
				) {
					result(message.id, "cancelled");
					return;
				}
				const conversation_id = crypto.randomUUID();
				const log = path.join(
					os.homedir(),
					".gemini",
					"antigravity-cli",
					"brain",
					conversation_id,
					".system_generated",
					"logs",
					"transcript.jsonl",
				);
				const args = { TypeName: "research", Role: "HubProbe", Prompt: "Report a finding" };
				const parentLog = log.replace(conversation_id, sessionId);
				await Bun.write(
					parentLog,
					[
						{ type: "USER_INPUT", step_index: 0 },
						{
							type: "PLANNER_RESPONSE",
							source: "MODEL",
							step_index: 1,
							tool_calls: [
								{
									name: "invoke_subagent",
									args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])),
								},
							],
						},
						{
							type: "GENERIC",
							source: "MODEL",
							step_index: 2,
							status: "DONE",
							content: `Created the following subagent:\n${JSON.stringify({ conversationId: conversation_id })}`,
						},
					]
						.map(r => JSON.stringify(r))
						.join("\n") + "\n",
				);
				tool("invoke_subagent", "pending");
				const update = {
					sessionUpdate: "tool_call_update",
					toolCallId: "invoke_subagent",
					status: "completed",
					rawInput: args,
				};
				send({ method: "session/update", params: { sessionId, update } });
				send({ method: "session/update", params: { sessionId, update } });
				await Bun.write(
					log,
					[
						{
							source: "SYSTEM",
							type: "SYSTEM_MESSAGE",
							content: `[Message] timestamp=now sender=${sessionId} priority=HIGH content=hidden`,
						},
						{
							type: "PLANNER_RESPONSE",
							status: "DONE",
							tool_calls: [{ name: "view_file", args: { Path: "readme" } }],
						},
						{ type: "GENERIC", status: "DONE", content: "body" },
						{
							type: "PLANNER_RESPONSE",
							status: "DONE",
							content: "HUB_CHILD_RESULT",
							input_tokens: 3,
							output_tokens: 2,
						},
					]
						.map(row => JSON.stringify(row))
						.join("\n") + "\n",
				);
				finishText(message.id, "HUB_PARENT_RESULT");
				return;
			}
			if (input === "echo after finish" || input === "new after finish") {
				text("yes");
				text("yes");
				tool("finish", "pending");
				tool("finish", "completed");
				finishText(message.id, input === "echo after finish" ? "\n\nyes" : "\n\nno");
				return;
			}
			if (input === "hold") {
				const until = Date.now() + 5000;
				while (!cancelled && Date.now() < until) await Bun.sleep(20);
				result(message.id, cancelled ? "cancelled" : "end_turn");
				return;
			}
			if (input.includes("quota") || input.includes("RESOURCE_EXHAUSTED")) {
				text("⚠ Individual quota reached. RESOURCE_EXHAUSTED (code 429)");
				result(message.id);
				return;
			}
			if (input.includes("EMPTY_RESPONSE")) {
				result(message.id);
				return;
			}
			if (input.includes("MAX_TOKENS")) {
				text("limited");
				result(message.id, "max_tokens");
				return;
			}
			if (input.includes("MANAGE_TASK") || input.includes("INVOKE_SUBAGENT")) {
				const name = input.includes("MANAGE_TASK") ? "manage_task" : "invoke_subagent";
				tool(name, "pending");
				const permissionId = `orchestration-${promptCount}`;
				const answer = new Promise<any>(resolve => pending.set(permissionId, resolve));
				send({
					id: permissionId,
					method: "session/request_permission",
					params: {
						sessionId,
						toolCall: { toolCallId: name, title: name, name, rawInput: {} },
						options: [
							{ optionId: "proceed_once", kind: "allow_once" },
							{ optionId: "cancel", kind: "reject_once" },
						],
					},
				});
				const permission = await answer;
				if (permission.result?.outcome?.optionId !== "proceed_once") {
					result(message.id, "cancelled");
					return;
				}
				tool(name, "completed");
				finishText(message.id, `${name.toUpperCase()}_OK`);
				return;
			}
			if (agent === "agy-image") {
				if (!locked || !profile.includes("tools: [generate_image]")) {
					tool("write_file", "pending");
					result(message.id, "cancelled");
					return;
				}
				tool("generate_image", "pending");
				const permissionId = `image-${promptCount}`;
				const answer = new Promise<any>(resolve => pending.set(permissionId, resolve));
				send({
					id: permissionId,
					method: "session/request_permission",
					params: {
						sessionId,
						toolCall: {
							toolCallId: "generate_image",
							title: "generate_image",
							name: "generate_image",
							rawInput: {},
						},
						options: [
							{ optionId: "proceed_once", kind: "allow_once" },
							{ optionId: "cancel", kind: "reject_once" },
						],
					},
				});
				const permission = await answer;
				if (permission.result?.outcome?.optionId !== "proceed_once") {
					result(message.id, "cancelled");
					return;
				}
				await Bun.write(
					path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", sessionId, "image.png"),
					Uint8Array.fromBase64(
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2hcAAAAASUVORK5CYII=",
					),
				);
				tool("generate_image", "completed");
				result(message.id);
				return;
			}
			if (input.includes("Unexpected native event")) {
				tool("mystery_tool", "pending");
				const permissionId = `unexpected-${promptCount}`;
				const answer = new Promise<any>(resolve => pending.set(permissionId, resolve));
				send({
					id: permissionId,
					method: "session/request_permission",
					params: {
						sessionId,
						toolCall: { toolCallId: "mystery_tool", title: "mystery_tool", name: "mystery_tool", rawInput: {} },
						options: [
							{ optionId: "proceed_once", kind: "allow_once" },
							{ optionId: "cancel", kind: "reject_once" },
						],
					},
				});
				await answer;
				result(message.id, "cancelled");
				return;
			}
			if (!locked) {
				tool("run_command", "pending");
				result(message.id, "cancelled");
				return;
			}
			if (input === "independent") {
				finishText(message.id, "Independent conversation completed");
				return;
			}
			if (input.includes("Recover the conversation")) {
				finishText(
					message.id,
					input.includes("Inspect this workspace") && input.includes("READ_ONLY") ? "RECOVERED" : "LOST_CONTEXT",
				);
				return;
			}
			if (input.includes("Inspect this workspace")) {
				finishText(
					message.id,
					input.includes('"name":"read"') && !input.includes('"name":"write"') ? "READ_ONLY" : "WRONG_TOOLS",
				);
				return;
			}
			if (input.includes("HOST_DENIED") || input.includes("HOST_WRITTEN")) {
				finishText(
					message.id,
					`${path.basename(process.cwd())}:${input.includes("HOST_DENIED") ? "denied" : "written"}:${resumed || promptCount > 1 ? "resumed" : "replayed"}`,
				);
				return;
			}
			if (input.includes("Quote a write") && input.includes('"name":"write"')) {
				finishText(message.id, "UNEXPECTED_TOOL_PROMPT");
				return;
			}
			if (
				input.includes("Quote a write") ||
				(input.includes("Request a write") && input.includes('"name":"write"'))
			) {
				finishText(message.id, '```tool_code\ndefault_api.write(path="written.txt", content="HOST_WRITE")\n```');
				return;
			}
			const sawSystem = input.includes("System prompt");
			const response = input.includes("session_owner")
				? `${path.basename(process.cwd())}${input.includes(":replaced") ? ":replaced" : ""}`
				: `CLI_OK:${sawSystem}`;
			finishText(message.id, response);
		})().catch(error => {
			send({ id: message.id, error: { code: -32000, message: String(error) } });
		});
	}
}
