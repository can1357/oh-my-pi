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
import type { Api, Context, Model, ToolCall } from "../types";
import { invalidToolCallArguments } from "./tool-call-arguments";

export type StreamMarkupHealingPattern = "kimi" | "dsml" | "qwen" | "thinking";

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
}

export class MarkupHealingScanner implements InbandScanner {
	readonly #toolCalls: InbandScanner | undefined;
	readonly #thinking: ThinkingInbandScanner | undefined;
	readonly #callsRun: boolean;
	readonly #refused: { name: string; rawBlock?: string }[] = [];

	constructor(options: MarkupHealingOptions = {}) {
		const { toolCallPattern, context } = options;
		this.#callsRun = options.callsRun !== false;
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
	 * the model so; asked once, at the end of the turn. None when the turn made
	 * a real call: the model leaked its template beside it.
	 */
	refused(turnMadeCall: boolean): { name: string; arguments: ToolCall["arguments"] }[] {
		const refused = turnMadeCall ? [] : this.#refused.splice(0);
		return refused.map(({ name, rawBlock }) => ({
			name,
			arguments: invalidToolCallArguments(
				rawBlock ?? "",
				"Tool call written as text was not run. Call the tool through the tool-calling interface instead.",
			),
		}));
	}

	/** Heal the tool grammar's text for reasoning, in stream order; its other events pass through. */
	#healThinking(events: readonly InbandScanEvent[]): InbandScanEvent[] {
		const out: InbandScanEvent[] = [];
		for (const event of events) {
			if (event.type === "text" && this.#thinking) out.push(...this.#thinking.feed(event.text));
			else if (event.type === "toolEnd" && !this.#callsRun) this.#refused.push(event);
			else out.push(event);
		}
		return out;
	}
}

/**
 * The call grammar the catalog gives `model` (`stream-markup-healing-pattern`),
 * and whether a call found in its text runs: unless the request turns text
 * tool calls off (`StreamOptions.textToolCalls`). Off, the reply is scanned all
 * the same and the call is refused.
 */
export function replyCallGrammar(
	model: Model<Api>,
	textToolCalls: boolean | undefined,
): { pattern: Exclude<StreamMarkupHealingPattern, "thinking">; runs: boolean } | undefined {
	const compat = model.compat;
	const pattern = compat && "streamMarkupHealingPattern" in compat ? compat.streamMarkupHealingPattern : undefined;
	if (pattern === undefined || pattern === "thinking") return undefined;
	return { pattern, runs: textToolCalls !== false };
}

/**
 * Whether text `model` writes may become a call: it has a call grammar, or no
 * tool calling at all (an in-band dialect), and the request allows it.
 */
export function writesToolCallsAsText(model: Model<Api>, textToolCalls: boolean | undefined): boolean {
	return textToolCalls !== false && (model.supportsTools === false || replyCallGrammar(model, true)?.runs === true);
}

/** Id for a tool call healed out of leaked text; shaped like the OpenAI-compatible ids hosts assign. */
export function generateHealedToolCallId(): string {
	return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}
