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

function turnParts(message: Message, label: boolean) {
	const parts: PromptPart[] = [];
	if (typeof message.content === "string") {
		if (message.content.trim()) parts.push({ type: "text", text: message.content });
	} else {
		for (const part of message.content) {
			if (
				(part.type === "text" && part.text.trim()) ||
				part.type === "image" ||
				part.type === "audio" ||
				part.type === "video"
			)
				parts.push(part);
		}
	}
	const tool = message.role === "toolResult" ? message : undefined;
	if (!tool && (!parts.length || (!label && message.role === "user"))) return parts;
	const first = parts[0];
	const text = first?.type === "text" ? first.text : "";
	const header = tool?.isError
		? prompt.render(deniedTemplate, { toolName: tool.toolName, text })
		: prompt.render(transcriptTemplate, {
				user: message.role === "user",
				developer: message.role === "developer",
				toolName: tool?.toolName,
				toolCallId: tool?.toolCallId,
				text,
			});
	if (first?.type === "text") parts[0] = { type: "text", text: header.trimEnd() };
	else parts.unshift({ type: "text", text: header.trimEnd() });
	return parts;
}

function buildReplay(messages: readonly Message[], end: number) {
	const history: PromptPart[] = [];
	let remaining = 60_000;
	for (let i = end - 1; i >= 0 && remaining > 0; i--) {
		const parts = turnParts(messages[i]!, true);
		for (let j = parts.length - 1; j >= 0 && remaining > 0; j--) {
			const part = parts[j]!;
			// Charge media against the replay budget too, even for attachment-only turns.
			const cost = part.type === "text" ? part.text.length : 1024;
			if (cost > remaining) {
				if (part.type === "text") history.push({ type: "text", text: part.text.slice(-remaining) });
				return history.reverse();
			}
			history.push(part);
			remaining -= cost + 2;
		}
	}
	return history.reverse();
}

function requestedTools(context: Context, options: SimpleStreamOptions): Tool[] | undefined {
	const choice = options.toolChoice;
	if (options.textToolCalls === false || choice === "none" || !context.tools?.length) return undefined;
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

export async function preparePrompt(context: Context, resume: boolean) {
	const { messages } = context;
	const start = messages.findLastIndex(message => message.role === "assistant") + 1;
	if (start === messages.length) throw new Error("No new user message.");
	const blocks = resume ? [] : buildReplay(messages, start);
	const replayEnd = blocks.length;
	for (const text of context.systemPrompt ?? []) {
		if (text.trim()) blocks.push({ type: "text", text: text.trim() });
	}
	const pending = blocks.length;
	for (let i = start; i < messages.length; i++) {
		blocks.push(...turnParts(messages[i]!, messages.length - start > 1));
	}
	if (blocks.length === pending) throw new Error("The agy prompt is empty.");
	const { text, replay, dir } = await materializePrompt(blocks, replayEnd);
	return {
		attachmentDir: dir,
		content: replay ? prompt.render(replayTemplate, { replay, message: text }).trimEnd() : text,
		async dispose() {
			if (dir) await fs.rm(dir, { recursive: true, force: true });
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
