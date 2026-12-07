/**
 * Arguments some models write into the intent field `i` instead of their own field (`{"i": "cfg.go:2440-2560"}`
 * for `read`). The agent loop offers the stripped `i` back to a tool's `adaptArguments` only for a call that failed
 * validation; each tool's adapter decides whether its `i` is the missing argument or an intent.
 */
import type { AdaptedToolArguments } from "@oh-my-pi/pi-agent-core";
import { type Tool, toolWireSchema } from "@oh-my-pi/pi-ai";
import { $env, isRecord } from "@oh-my-pi/pi-utils";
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
 * Whether `text` may be an intent in the wording this process asks for. The default guidance and Spotlight's both
 * open an intent with a capitalized present participle ("Searching valibot docs", "Checking retry timing: …"); a
 * word that only ends like one ("Spring Boot") also counts, which keeps the call's validation error rather than
 * guessing. When `PI_INTENT_PROMPT` or `PI_INTENT_DESC` replaces that wording, an intent can take any shape, so any
 * text may be one.
 */
export function mayBeIntent(text: string): boolean {
	if ($env.PI_INTENT_PROMPT || $env.PI_INTENT_DESC) return true;
	return /^[A-Z][a-z]+ing\b/.test(text);
}

/** Names a call to `tool` may carry: the arguments it declares and the intent field `i`. */
export function callFieldNames(tool: Tool): Set<string> {
	const { properties } = toolWireSchema(tool);
	return new Set([INTENT_FIELD, ...(isRecord(properties) ? Object.keys(properties) : [])]);
}
