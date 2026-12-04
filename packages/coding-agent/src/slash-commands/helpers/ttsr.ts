/**
 * `/ttsr`: lets the user suspend stream rules (TTSR) the agent is stuck on. Only the user types a
 * slash command, never the model, so a suspension cannot be agent-authored.
 */
import { pickedNone, type TtsrRuleState } from "../../session/ttsr-coordinator";
import type { SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, parseSubcommand, usage } from "./parse";

const TTSR_USAGE = "Usage: /ttsr [list] | /ttsr once [rule...] | /ttsr suspend [rule...] | /ttsr resume";
const TTSR_OFF = "Stream rules (TTSR) are off in this session.";

const SUSPENDED_LABELS: Record<NonNullable<TtsrRuleState["suspended"]>, string> = {
	run: "suspended for this reply",
	"next-run": "suspended for your next prompt",
	session: "suspended for this session",
};

/** Copyable single-line label for a rule name; lookup still uses the exact name. */
function formatRuleLabel(name: string): string {
	const needsQuotes = /[\s,"'\\]/.test(name);
	let label = "";
	for (const char of name) {
		const code = char.codePointAt(0) ?? 0;
		if (char === "\n") label += "\\n";
		else if (char === "\r") label += "\\r";
		else if (char === "\t") label += "\\t";
		else if (char === "\\" || char === '"') label += `\\${char}`;
		else if (code < 0x20 || code === 0x7f) label += `\\u${code.toString(16).padStart(4, "0")}`;
		else label += char;
	}
	return needsQuotes ? `"${label}"` : label;
}

/**
 * Splits rule arguments on whitespace or commas, with quotes and backslash escapes for exact names.
 * Empty input means every rule; separator-only or unterminated input is malformed, not empty.
 */
function parseRuleNames(rest: string): string[] | undefined {
	if (rest.length === 0) return [];
	const names: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let escaped = false;
	let hasToken = false;
	const flush = (): void => {
		if (!hasToken) return;
		names.push(current);
		current = "";
		hasToken = false;
	};
	const chars = [...rest];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i];
		if (escaped) {
			if (char === "n") current += "\n";
			else if (char === "r") current += "\r";
			else if (char === "t") current += "\t";
			else if (char === "u") {
				const hex = chars.slice(i + 1, i + 5).join("");
				if (!/^[0-9a-f]{4}$/i.test(hex)) return undefined;
				current += String.fromCharCode(Number.parseInt(hex, 16));
				i += 4;
			} else current += char;
			escaped = false;
			hasToken = true;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			hasToken = true;
			continue;
		}
		if (char === "," || /\s/.test(char)) {
			flush();
			continue;
		}
		current += char;
		hasToken = true;
	}
	if (escaped || quote !== undefined) return undefined;
	flush();
	if (names.length === 0 || names.some(name => name.length === 0)) return undefined;
	return names;
}

async function listRules(runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const states = runtime.session.ttsr.ruleStates();
	if (!states) {
		await runtime.output(TTSR_OFF);
		return commandConsumed();
	}
	if (states.length === 0) {
		await runtime.output("No active stream rules.");
		return commandConsumed();
	}
	const title = `Stream rules (${states.length})`;
	const body = states
		.map(
			({ rule, suspended }) =>
				`${formatRuleLabel(rule.name)}${suspended ? `  [${SUSPENDED_LABELS[suspended]}]` : ""}`,
		)
		.join("\n");
	if (runtime.report) runtime.report(title, body);
	else await runtime.output(`${title}\n${body}`);
	return commandConsumed();
}

/** Runs `/ttsr <args>` against the session's stream-rule coordinator. */
export async function handleTtsrCommand(args: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const { verb, rest } = parseSubcommand(args);
	const ttsr = runtime.session.ttsr;
	switch (verb) {
		case "":
		case "list":
			if (rest) return usage(TTSR_USAGE, runtime);
			return listRules(runtime);
		case "once":
		case "suspend": {
			// Rule names as `/ttsr list` shows them, separated by spaces or commas; none means every rule.
			const names = parseRuleNames(rest);
			if (!names) return usage(TTSR_USAGE, runtime);
			const selection = verb === "once" ? ttsr.suspendNextRun(names) : ttsr.suspendSession(names);
			if (!selection) {
				await runtime.output(TTSR_OFF);
				return commandConsumed();
			}
			const outcome: string[] = [];
			if (!pickedNone(selection)) {
				const rules =
					selection.rules === "all" ? "all stream rules" : [...selection.rules].map(formatRuleLabel).join(", ");
				const span = verb === "once" ? "your next prompt" : "this session";
				outcome.push(`Suspended ${rules} for ${span}.`);
			}
			if (selection.unknown.length > 0) {
				outcome.push(`ttsr: no active stream rule named ${selection.unknown.map(formatRuleLabel).join(", ")}`);
			}
			await runtime.output(outcome.join("\n"));
			return commandConsumed();
		}
		case "resume":
			if (rest) return usage(TTSR_USAGE, runtime);
			await runtime.output(
				ttsr.resumeRules() ? "Stream rules are active again." : "No stream rules were suspended.",
			);
			return commandConsumed();
		default:
			return usage(TTSR_USAGE, runtime);
	}
}
