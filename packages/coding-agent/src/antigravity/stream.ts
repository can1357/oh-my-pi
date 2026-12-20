import * as fs from "node:fs/promises";
import type { Api, AssistantMessage, Context, Message, Model, SimpleStreamOptions, Tool } from "@oh-my-pi/pi-ai";
import { encodeInbandToolHistory, renderInbandToolPrompt, wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { inbandSystemPrompt } from "@oh-my-pi/pi-ai/utils/tool-markup-defuse";
import { preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { prompt } from "@oh-my-pi/pi-utils";
import { cost } from "./catalog";
import { provider } from "./cli";
import deniedTemplate from "./denied.md" with { type: "text" };
import { hasToolStarted } from "./errors";
import { materializePrompt, type PromptPart } from "./media";
import type { NativeResult } from "./native";
import replayTemplate from "./replay.md" with { type: "text" };
import transcriptTemplate from "./transcript.md" with { type: "text" };

export const api = "antigravity-native-acp";

function stripReminder(text: string) {
	return text.replace(/^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/, "").trim();
}

function textOf(message: Message) {
	if (typeof message.content === "string") return message.content;
	const parts: string[] = [];
	for (const part of message.content) if (part.type === "text") parts.push(part.text);
	return parts.join("\n");
}

function buildReplay(messages: readonly Message[], end: number) {
	const chunks: string[] = [];
	let length = 0;
	for (let i = end - 1; i >= 0 && length < 60_000; i--) {
		const message = messages[i]!;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const user = message.role === "user";
		const text = user ? stripReminder(textOf(message)) : textOf(message).trim();
		if (!text) continue;
		const line = prompt.render(transcriptTemplate, { user, text }).trimEnd();
		chunks.push(line);
		length += line.length;
	}
	return chunks.reverse().join("\n\n").slice(-60_000);
}

function requestedTools(context: Context, options: SimpleStreamOptions): Tool[] | undefined {
	const choice = options.toolChoice;
	if (choice === "none" || !context.tools?.length) return undefined;
	if (typeof choice !== "object") return context.tools;
	if (choice.type === "computer") return context.tools.filter(tool => tool.native?.type === "computer");
	const name = "name" in choice ? choice.name : choice.function.name;
	return context.tools.filter(tool => tool.name === name);
}

export interface ChatRequest {
	model: Model<Api>;
	options: SimpleStreamOptions;
	context: Context;
	side: boolean;
	text(delta: string): void;
	complete(result: NativeResult, responseId: string): void;
}

export async function preparePrompt(request: ChatRequest, task: boolean) {
	const { context, side } = request;
	const { messages } = context;
	const lastAssistant = messages.findLastIndex(m => m.role === "assistant");
	let index = messages.findLastIndex(m => m.role === "user" && (side || !m.synthetic));
	if (index <= lastAssistant && lastAssistant >= 0) {
		index = messages.findLastIndex(m => m.role === "developer" && (side || !m.synthetic));
	}
	if (index <= lastAssistant && messages.at(-1)?.role === "toolResult") index = messages.length - 1;
	const current = messages[index];
	if (
		index <= lastAssistant ||
		!current ||
		(current.role !== "user" && current.role !== "developer" && current.role !== "toolResult")
	) {
		throw new Error("No new user message.");
	}
	if (!side && !task && current.role === "user" && current.attribution === "agent")
		throw new Error("No new user message.");
	const blocks: PromptPart[] = [];
	for (const text of context.systemPrompt ?? []) {
		if (text.trim()) blocks.push({ type: "text", text: text.trim() });
	}
	if (current.role === "toolResult" && current.isError) {
		blocks.push({
			type: "text",
			text: prompt.render(deniedTemplate, { toolName: current.toolName, text: textOf(current).trim() }).trimEnd(),
		});
	} else if (typeof current.content === "string") {
		blocks.push({ type: "text", text: stripReminder(current.content) });
	} else {
		for (const part of current.content) {
			if (part.type === "text") {
				const text = stripReminder(part.text);
				if (text) blocks.push({ type: "text", text });
			} else blocks.push(part);
		}
	}
	const materialized = await materializePrompt(blocks);
	if (!materialized.text) throw new Error("The agy prompt is empty.");
	return {
		attachmentDir: materialized.dir,
		message(previous?: string) {
			if (previous) return materialized.text;
			const replay = buildReplay(messages, index);
			return replay
				? prompt.render(replayTemplate, { replay, message: materialized.text }).trimEnd()
				: materialized.text;
		},
		async dispose() {
			if (materialized.dir) await fs.rm(materialized.dir, { recursive: true, force: true });
		},
	};
}

export function streamChat(
	model: Model<Api>,
	context: Context,
	options: SimpleStreamOptions,
	execute: (request: ChatRequest) => Promise<void>,
) {
	const tools = requestedTools(context, options);
	const dialect = preferredDialect(model.id);
	const stream = new AssistantMessageEventStream();
	// Only the host parses and executes calls. A fabricated result is discarded, but
	// drain the CLI before handing the turn back so a continuation can take its lease.
	const output = tools?.length ? wrapInbandToolStream(stream, tools, dialect, undefined, false, model) : stream;
	const answer: AssistantMessage = {
		role: "assistant",
		api,
		model: model.id,
		provider,
		timestamp: Date.now(),
		content: [],
		stopReason: "stop",
		usage: { ...cost, totalTokens: 0, tokensMissing: true, cost: { ...cost, total: 0 } },
	};
	stream.push({ type: "start", partial: answer });
	const block = { type: "text" as const, text: "" };
	const text = (delta: string) => {
		if (!answer.content.length) {
			answer.content.push(block);
			stream.push({ type: "text_start", contentIndex: 0, partial: answer });
		}
		if (!delta) return;
		block.text += delta;
		stream.push({ type: "text_delta", contentIndex: 0, delta, partial: answer });
	};
	void (async () => {
		const wire = tools?.length
			? {
					systemPrompt: inbandSystemPrompt(
						context.systemPrompt ?? [],
						renderInbandToolPrompt(tools, dialect),
						dialect,
						model,
					),
					messages: encodeInbandToolHistory(context.messages, dialect, tools, model),
				}
			: context;
		await execute({
			model,
			context: wire,
			options,
			side: Boolean(options.parentSessionId || options.cacheReplay),
			text,
			complete(result, responseId) {
				if (!answer.content.length) text("");
				stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: answer });
				answer.responseId = responseId;
				const u = result.usage;
				answer.usage.contextTokens = result.contextTokens;
				if (u)
					answer.usage = {
						input: u.inputTokens,
						output: u.outputTokens,
						cacheRead: u.cachedReadTokens,
						cacheWrite: u.cachedWriteTokens,
						totalTokens: u.totalTokens,
						reasoningTokens: u.thoughtTokens || undefined,
						contextTokens: result.contextTokens,
						cost: { ...cost, total: 0 },
					};
				answer.stopReason = result.stopReason === "end_turn" ? "stop" : "length";
				stream.push({ type: "done", reason: answer.stopReason, message: answer });
			},
		});
	})()
		.catch(error => {
			answer.stopReason = options.signal?.aborted || error?.name === "AbortError" ? "aborted" : "error";
			answer.errorMessage = `agy: ${error instanceof Error ? error.message : String(error)}`;
			if (hasToolStarted(error) && answer.stopReason === "error") {
				answer.errorStatus = 400;
				answer.errorMessage = "agy: request failed after output began; replay skipped.";
			} else if (/\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(answer.errorMessage)) answer.errorStatus = 429;
			else if (
				/\b401\b|not signed in|authentication failed|unauthenticated|invalid_grant|token.*(?:expired|invalid)/i.test(
					answer.errorMessage,
				)
			)
				answer.errorStatus = 401;
			stream.push({ type: "error", reason: answer.stopReason, error: answer });
		})
		.finally(() => stream.end());
	return output;
}
