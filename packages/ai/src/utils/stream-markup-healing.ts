/**
 * The one scanner for chat-template markup a model leaked into visible text.
 *
 * Hosted models sometimes write tool calls and reasoning as text instead of
 * returning structured events. {@link MarkupHealingScanner} recovers both: the
 * model family's tool-call grammar (the dialect scanners owned in-band tool
 * calling uses) runs first, and the text it leaves is healed for reasoning
 * idioms. `wrapLeakedThinkingStream` is its only streaming host.
 */

import { buildStringArgsResolver } from "../dialect/coercion";
import { createInbandScanner } from "../dialect/factory";
import { QwenXmlInbandScanner } from "../dialect/qwen-xml";
import { ThinkingInbandScanner } from "../dialect/thinking";
import type { InbandScanEvent, InbandScanner } from "../dialect/types";
import type { Api, Context, Model, StreamOptions, ToolCall } from "../types";
import { invalidToolCallArguments } from "./tool-call-arguments";

export type StreamMarkupHealingPattern = "kimi" | "dsml" | "qwen" | "thinking";

/**
 * Told to the model for each call it wrote as text that did not run. It must not press a model that
 * was quoting into making the call: repeating it knowingly is what tells an intended call apart.
 */
const TEXT_TOOL_CALL_REFUSED =
	"Nothing ran: this tool call was written as text, not made through the tool-calling interface. If you were quoting or producing text, carry on without calling anything. Only if you meant to use the tool yourself, call it again.";

/** {@link TEXT_TOOL_CALL_REFUSED} for a call without the intent its tool asks for: the likely mark of copied text. */
const TEXT_TOOL_CALL_WITHOUT_INTENT =
	"Nothing ran: this tool call was written as text and lacks the intent argument its tool asks for. If you were quoting or producing text, carry on without calling anything. Only if you meant to use the tool yourself, call it again with every argument it asks for.";

/** Why a call written as text did not run: text calls are off, or it lacks the intent its tool asks for. */
export type TextToolCallRefusal = "off" | "no-intent";

/** Arguments of the failed call that reports `written`, a call found in text, as not run. */
export function refusedTextToolCallArguments(
	written: string,
	refusal: TextToolCallRefusal = "off",
): ToolCall["arguments"] {
	return invalidToolCallArguments(
		written,
		refusal === "no-intent" ? TEXT_TOOL_CALL_WITHOUT_INTENT : TEXT_TOOL_CALL_REFUSED,
	);
}

/** Why `call`, written as text, was refused; undefined for any other call. */
export function textToolCallRefusal(call: ToolCall): TextToolCallRefusal | undefined {
	const error = call.arguments.__parseError;
	if (error === TEXT_TOOL_CALL_REFUSED) return "off";
	return error === TEXT_TOOL_CALL_WITHOUT_INTENT ? "no-intent" : undefined;
}

/** Whether `call` is one the model wrote as text that was reported as failed instead of run. */
export function isRefusedTextToolCall(call: ToolCall): boolean {
	return textToolCallRefusal(call) !== undefined;
}

export interface MarkupHealingOptions {
	/** Tool-call grammar healed ahead of reasoning (Kimi section tokens, DeepSeek DSML, Qwen XML); `thinking` adds none. */
	readonly toolCallPattern?: StreamMarkupHealingPattern;
	/** The request, whose tools type healed arguments. */
	readonly context?: Pick<Context, "tools">;
	/** A bare reasoning close ends reasoning the chat template opened (see {@link ThinkingInbandScanner}). */
	readonly impliedOpen?: boolean;
	/** Heal leaked reasoning too (default). Off for an official endpoint, which never leaks it. */
	readonly reasoning?: boolean;
	/** Whether a call found in the text runs (default); otherwise it is held for {@link MarkupHealingScanner.refused}. */
	readonly callsRun?: boolean;
	/** `StreamOptions.textCallLacksIntent`: a call it flags is held even while others run. */
	readonly textCallLacksIntent?: StreamOptions["textCallLacksIntent"];
}

export class MarkupHealingScanner implements InbandScanner {
	readonly #toolCalls: InbandScanner | undefined;
	readonly #thinking: ThinkingInbandScanner | undefined;
	readonly #callsRun: boolean;
	readonly #lacksIntent: MarkupHealingOptions["textCallLacksIntent"];
	readonly #refused: { name: string; arguments: ToolCall["arguments"] }[] = [];

	constructor(options: MarkupHealingOptions = {}) {
		const { toolCallPattern, context } = options;
		this.#callsRun = options.callsRun !== false;
		this.#lacksIntent = options.textCallLacksIntent;
		const parseThinking = options.reasoning !== false;
		if (toolCallPattern === "kimi") this.#toolCalls = createInbandScanner("kimi", { parseThinking });
		else if (toolCallPattern === "dsml") {
			this.#toolCalls = createInbandScanner("xml", { xmlTagset: "dsml", parseThinking });
		} else if (toolCallPattern === "qwen") {
			this.#toolCalls = new QwenXmlInbandScanner(buildStringArgsResolver(context?.tools));
		}
		if (parseThinking) this.#thinking = new ThinkingInbandScanner({ impliedOpen: options.impliedOpen });
	}

	feed(text: string): InbandScanEvent[] {
		if (this.#toolCalls) return this.#healThinking(this.#toolCalls.feed(text));
		return this.#thinking ? this.#thinking.feed(text) : [{ type: "text", text }];
	}

	/** Release held-back fragments. An unfinished call is dropped; unterminated reasoning ends. */
	flush(): InbandScanEvent[] {
		const events = this.#toolCalls ? this.#healThinking(this.#toolCalls.flush()) : [];
		if (this.#thinking) events.push(...this.#thinking.flush());
		return events;
	}

	/**
	 * The calls written as text that did not run, each as a failed call telling
	 * the model so; asked once, at the end of the turn. While text calls are
	 * off, none when the turn made a real call: the model leaked its template
	 * beside it.
	 */
	refused(turnMadeCall: boolean): { name: string; arguments: ToolCall["arguments"] }[] {
		return turnMadeCall && !this.#callsRun ? [] : this.#refused.splice(0);
	}

	/** Heal the tool grammar's text for reasoning, in stream order; its other events pass through. */
	#healThinking(events: readonly InbandScanEvent[]): InbandScanEvent[] {
		const out: InbandScanEvent[] = [];
		for (const event of events) {
			if (event.type === "text" && this.#thinking) out.push(...this.#thinking.feed(event.text));
			else if (event.type === "toolEnd") {
				const lacksIntent = this.#lacksIntent?.(event.name, event.arguments) === true;
				if (this.#callsRun && !lacksIntent) out.push(event);
				else {
					const written = JSON.stringify(event.arguments);
					this.#refused.push({
						name: event.name,
						arguments: refusedTextToolCallArguments(written, lacksIntent ? "no-intent" : "off"),
					});
				}
			} else out.push(event);
		}
		return out;
	}
}

/**
 * The call grammar the catalog gives `model` (`stream-markup-healing-pattern`),
 * and whether a call found in its text runs: only when the request turns text
 * tool calls on (`StreamOptions.textToolCalls`). Off, the reply is scanned all
 * the same and the call is refused.
 */
export function replyCallGrammar(
	model: Model<Api>,
	textToolCalls: boolean | undefined,
): { pattern: Exclude<StreamMarkupHealingPattern, "thinking">; runs: boolean } | undefined {
	const compat = model.compat;
	const pattern = compat && "streamMarkupHealingPattern" in compat ? compat.streamMarkupHealingPattern : undefined;
	if (pattern === undefined || pattern === "thinking") return undefined;
	return { pattern, runs: textToolCalls === true };
}

/**
 * Whether text `model` writes may become a call: it has a call grammar, or no
 * tool calling at all (an in-band dialect), and the request allows it.
 */
export function writesToolCallsAsText(model: Model<Api>, textToolCalls: boolean | undefined): boolean {
	return textToolCalls === true && (model.supportsTools === false || replyCallGrammar(model, true) !== undefined);
}

/** Id for a tool call healed out of leaked text; shaped like the OpenAI-compatible ids hosts assign. */
export function generateHealedToolCallId(): string {
	return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}
