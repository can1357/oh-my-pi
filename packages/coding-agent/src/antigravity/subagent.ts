import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAgentRunContext } from "@oh-my-pi/pi-coding-agent";
import { isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { NativeSubagentSpec, SubagentOwner } from "./owners";
import { numberField } from "./parse";

const idPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// Never open a path supplied by a tool. Only use the conversation id in this account's brain.
export function nativeSubagents(input: unknown): NativeSubagentSpec[] {
	if (typeof input === "string") {
		try {
			input = JSON.parse(input);
		} catch {
			return [];
		}
	}
	if (!isRecord(input) || !Array.isArray(input.subagents)) return [];
	const specs: NativeSubagentSpec[] = [];
	for (const row of input.subagents) {
		if (!isRecord(row)) continue;
		const id =
			row.conversation_id ??
			(typeof row.log_uri === "string"
				? row.log_uri.match(/\/brain\/([^/]+)\/\.system_generated\/logs\//)?.[1]
				: undefined);
		if (typeof id !== "string" || !idPattern.test(id)) continue;
		const typeName = typeof row.type_name === "string" && row.type_name.trim() ? row.type_name.trim() : "subagent";
		specs.push({
			typeName,
			conversationId: id,
			role: typeof row.role === "string" && row.role.trim() ? row.role.trim() : typeName,
			prompt: typeof row.initial_prompt === "string" ? row.initial_prompt : "",
		});
	}
	return specs;
}

interface TranscriptState {
	calls: { id: string; name: string }[];
	sent: string;
	index: number;
}

function appendStep(
	agent: ExtensionAgentRunContext,
	state: TranscriptState,
	row: Record<string, unknown>,
	model: string,
) {
	if (row.source === "SYSTEM" || row.type === "SYSTEM_MESSAGE" || row.type === "USER_INPUT") return;
	const text = typeof row.content === "string" ? row.content : "";
	const created = typeof row.created_at === "string" ? Date.parse(row.created_at) : numberField(row.created_at);
	const timestamp = created ? (created < 1e12 ? created * 1000 : created) : Date.now();
	if (row.type === "ERROR_MESSAGE") throw new Error("Native Antigravity subagent failed");
	if (row.type !== "PLANNER_RESPONSE") {
		const call = state.calls.shift();
		if (call)
			agent.append({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text }],
				isError: row.status === "ERROR",
				timestamp,
			});
		return;
	}
	const content: AssistantMessage["content"] = [];
	if (text.trim()) content.push({ type: "text", text });
	if (Array.isArray(row.tool_calls))
		for (const call of row.tool_calls) {
			if (!isRecord(call) || typeof call.name !== "string") continue;
			const name = call.name;
			const args = isRecord(call.args) ? call.args : {};
			const id = `agy_${state.index++}`;
			state.calls.push({ id, name });
			content.push({ type: "toolCall", id, name, arguments: args });
			agent.setActivity(`tool ${name}`);
			const message = args.Message ?? args.message;
			if (name === "send_message" && typeof message === "string") state.sent = message;
		}
	const tools = content.some(block => block.type === "toolCall");
	const input = numberField(row.input_tokens),
		output = numberField(row.output_tokens);
	if (content.length)
		agent.append({
			role: "assistant",
			content,
			api: "antigravity-native-acp",
			provider: "antigravity",
			model: (typeof row.model === "string" && row.model) || model,
			usage: {
				input,
				output,
				cacheRead: numberField(row.cache_read_tokens),
				cacheWrite: 0,
				totalTokens: input + output,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: tools ? "toolUse" : "stop",
			timestamp,
		});
	if (!tools && row.status === "DONE") return text.trim() || state.sent || undefined;
}

async function mirror(agent: ExtensionAgentRunContext, file: string, model: string) {
	agent.setActivity("Starting native subagent");
	const state: TranscriptState = { calls: [], sent: "", index: 0 };
	let offset = 0;
	const deadline = Date.now() + 30 * 60_000;
	const startup = Date.now() + 30_000;
	while (!agent.signal.aborted) {
		const stat = await fs.stat(file).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		if (stat && stat.size > offset) {
			if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
				throw new Error("Invalid or oversized native subagent transcript");
			const lines = await Bun.file(file).slice(offset, stat.size).text();
			let end = 0;
			for (const line of lines.split("\n")) {
				if (!line.trim()) {
					end += line.length + 1;
					continue;
				}
				let row: unknown;
				try {
					row = JSON.parse(line);
				} catch (error) {
					if (end + line.length === lines.length) break;
					throw error;
				}
				end += line.length + 1;
				if (!isRecord(row)) continue;
				const result = appendStep(agent, state, row, model);
				if (result) return result;
			}
			offset += Buffer.byteLength(lines.slice(0, end));
		}
		if (Date.now() > (offset ? deadline : startup))
			throw new Error("Timed out waiting for native subagent transcript");
		await Bun.sleep(250);
	}
	agent.signal.throwIfAborted();
	throw new Error("Native subagent cancelled");
}

export function startNativeSubagentMirror(owner: SubagentOwner, spec: NativeSubagentSpec, accountHome: string) {
	if (!owner.startAgent || !idPattern.test(spec.conversationId)) return;
	const file = path.join(
		accountHome,
		".gemini",
		"antigravity-cli",
		"brain",
		spec.conversationId,
		".system_generated",
		"logs",
		"transcript.jsonl",
	);
	const name = spec.role.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 48) || spec.typeName;
	const registration = owner.startAgent(
		{ name, agent: spec.typeName, description: spec.role, task: spec.prompt, model: owner.model },
		async (agent): Promise<string> => {
			const result = await mirror(agent, file, owner.model);
			agent.setActivity("Completed");
			// ACP has already delivered the result. Park the mirror without waking the parent a second time.
			const handle = await registration;
			await handle.close();
			return result;
		},
	);
	return registration.catch(error => {
		logger.warn("Unable to register native Antigravity subagent", { error: String(error) });
	});
}
