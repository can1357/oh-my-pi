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
		.map(({ rule, suspended }) => `${rule.name}${suspended ? `  [${SUSPENDED_LABELS[suspended]}]` : ""}`)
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
			const names = rest.split(/[\s,]+/).filter(name => name.length > 0);
			const selection = verb === "once" ? ttsr.suspendNextRun(names) : ttsr.suspendSession(names);
			if (!selection) {
				await runtime.output(TTSR_OFF);
				return commandConsumed();
			}
			if (selection.unknown.length > 0) {
				await runtime.output(`ttsr: no active stream rule named ${selection.unknown.join(", ")}`);
			}
			if (pickedNone(selection)) return commandConsumed();
			const rules = selection.rules === "all" ? "all stream rules" : [...selection.rules].join(", ");
			const span = verb === "once" ? "your next prompt" : "this session";
			await runtime.output(`Suspended ${rules} for ${span}.`);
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
