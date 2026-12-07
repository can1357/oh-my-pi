/**
 * Arguments some models write into the intent field `i` instead of their own field (`{"i": "cfg.go:2440-2560"}`
 * for `read`). The agent loop offers the stripped `i` back to a tool's `adaptArguments` only for a call that failed
 * validation; each tool's adapter decides whether its `i` is the missing argument or an intent.
 */
import type { AdaptedToolArguments } from "@oh-my-pi/pi-agent-core";
import { type Tool, toolWireSchema } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

/** The trimmed text of `i` in a call that left out `field`; undefined when the call sends `field` or `i` holds no text. */
export function intentInPlaceOf(args: Record<string, unknown>, field: string): string | undefined {
	if (args[field] !== undefined) return undefined;
	const intent = args[INTENT_FIELD];
	if (typeof intent !== "string") return undefined;
	const text = intent.trim();
	return text.length > 0 ? text : undefined;
}

/** Whether `text` is one token: no whitespace, so not a sentence. */
export function isSingleToken(text: string): boolean {
	return !/\s/.test(text);
}

/** `args` with `value`, found in `i`, as `field`, and without `i`: the loop then runs the call with it. */
export function intentAsArgument(args: Record<string, unknown>, field: string, value: string): AdaptedToolArguments {
	const adapted: Record<string, unknown> = { ...args, [field]: value };
	delete adapted[INTENT_FIELD];
	return { arguments: adapted };
}

/**
 * Whether `text` opens the way the system prompt asks intents to: a capitalized present participle ("Searching
 * valibot docs", "Checking retry timing: …"). A word that only ends like one ("Spring Boot") also matches, which
 * keeps the call's validation error rather than guessing.
 */
export function opensLikeIntent(text: string): boolean {
	return /^[A-Z][a-z]+ing\b/.test(text);
}

/** Names a call to `tool` may carry: the arguments it declares and the intent field `i`. */
export function callFieldNames(tool: Tool): Set<string> {
	const { properties } = toolWireSchema(tool);
	return new Set([INTENT_FIELD, ...(isRecord(properties) ? Object.keys(properties) : [])]);
}
