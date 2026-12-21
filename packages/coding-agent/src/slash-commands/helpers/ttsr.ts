/**
 * `/ttsr`: lets the user suspend stream rules (TTSR) the agent is stuck on. Only the user types a
 * slash command, never the model, so a suspension cannot be agent-authored.
 */
import { pickedNone, type TtsrRuleState } from "../../session/ttsr-coordinator";
import { parseCommandArgs } from "../../utils/command-args";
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
 * Splits rule arguments on whitespace or commas, with quotes and JSON-style escapes for exact names
 * (the labels {@link formatRuleLabel} prints). Empty input means every rule; separator-only,
 * unterminated or malformed input is undefined, not empty.
 */
function parseRuleNames(rest: string): string[] | undefined {
	if (rest.length === 0) return [];
	let names: string[];
	try {
		names = parseCommandArgs(rest, { strict: true, separators: ",", jsonEscapes: true });
	} catch {
		return undefined;
	}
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
