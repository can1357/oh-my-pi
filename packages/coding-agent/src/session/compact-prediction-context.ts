import {
	type AgentMessage,
	countContextOverrun,
	fitOutputTokensToContextWindow,
	isExcludedFromContext,
	OUTPUT_FIT_HEADWAY_TOKENS,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import type { Context, Message, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";
import { StreamRedactor } from "../stream/redactor";
import { cleanTinyMessage } from "../tiny/message-preproc";
import { truncateHeadBytes, truncateTailBytes } from "../tools/streaming-output";
import { redactUrlForLog } from "../utils/redact-url";
import { emptyForeignUsage } from "./foreign-session-store";
import { isUserWrittenPrompt } from "./messages";
import { textContent } from "./transcript/transcript-entry";

const HISTORY_ENTRIES = 64;
const USER_MESSAGES = 3;
const USER_BYTES = 512;
const REPLY_BYTES = 2048;
const PROMPT_BYTES = 4096;

// Mask credential shapes even when the session's outbound scanner is off.
const credentials = new StreamRedactor(
	CREDENTIAL_PATTERNS.map(({ source, flags }) => new RegExp(source, `${flags ?? ""}g`)),
	[],
);

function typedText(message: UserMessage): string {
	if (!message.richText) return textContent(message.content);
	// The flattened provider content can include the bodies of paste and attachment atoms.
	let text = "";
	for (const part of message.richText) {
		if (typeof part === "string") text += part;
		else if (part.type === "md") text += part.data;
	}
	return text;
}

/** Rebuild from visible text only: even a text-only copy of a turn can replay native history or tools. */
export function compactPredictionContext(
	history: readonly AgentMessage[],
	promptText: string,
	obfuscator: SecretObfuscator | undefined,
): Context {
	// Clipping first can leave a readable fragment of a credential across the cut.
	const redact = (text: string) => {
		const masked = obfuscator ? obfuscator.withOutputRedaction(() => obfuscator.obfuscate(text)) : text;
		const withoutUrlCredentials = masked.replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi, url =>
			redactUrlForLog(url, "omit"),
		);
		return credentials.redactRow(withoutUrlCredentials);
	};
	const prompt = redact(promptText);
	if (Buffer.byteLength(prompt) > PROMPT_BYTES) throw new Error("Composer prediction prompt is too large.");
	const messages: Message[] = [];
	let users = 0;
	let reply = false;
	const start = Math.max(0, history.length - HISTORY_ENTRIES);
	for (let i = history.length - 1; i >= start && (users < USER_MESSAGES || !reply); i--) {
		const message = history[i]!;
		if (isExcludedFromContext(message)) continue;
		const { timestamp } = message;
		if (message.role === "user" && users < USER_MESSAGES) {
			if (!isUserWrittenPrompt(message) || message.parentIrc || message.liveSteered) continue;
			const content = truncateHeadBytes(cleanTinyMessage(redact(typedText(message))), USER_BYTES).text;
			if (!content) continue;
			messages.push({ role: "user", content, attribution: "user", timestamp });
			users++;
		} else if (message.role === "assistant" && !reply) {
			if (message.retryRecovery || message.stopReason === "error" || message.stopReason === "aborted") continue;
			const text = truncateTailBytes(cleanTinyMessage(redact(textContent(message.content))), REPLY_BYTES).text;
			if (!text) continue;
			messages.push({
				role: "assistant",
				content: [{ type: "text", text }],
				api: message.api,
				provider: message.provider,
				model: message.model,
				usage: emptyForeignUsage(),
				stopReason: "stop",
				timestamp,
			});
			reply = true;
		}
	}
	messages.reverse();
	messages.push({ role: "user", content: prompt, attribution: "agent", timestamp: Date.now() });
	return { messages };
}

/** The normal output fitter floors a near-full turn for compaction. Predictions cannot compact. */
export function fitPredictionOutput(model: Model, context: Context, cap: number | undefined): number | undefined {
	if (model.maxTokens !== null && model.maxTokens <= 0) throw new Error("Prediction model has no output budget.");
	const limit = cap === undefined ? undefined : Math.min(cap, model.maxTokens ?? cap);
	if (model.contextWindow === null) return limit;
	const tokenizer = new Tokenizer(model);
	const { maxTokens, estimatedPromptTokens } = fitOutputTokensToContextWindow(model, context, limit, tokenizer);
	const room =
		estimatedPromptTokens === undefined
			? undefined
			: model.contextWindow - estimatedPromptTokens - (outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS);
	const overrun =
		room === undefined
			? model.contextWindow <= 0 || countContextOverrun(context, model, tokenizer) !== undefined
			: // An uncapped request goes out with the fitter's own cap, floor included.
				room < (limit === undefined ? (maxTokens ?? 1) : 1);
	if (overrun) throw new Error("Prediction input does not fit the target model's context window.");
	return limit === undefined || room === undefined ? limit : Math.min(limit, room);
}
