/** Bash intent interceptor: blocks shell patterns (`grep`, `cat`, …) that a dedicated tool should handle. */
import {
	extractFlatShellCommandSegments,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import type { Settings } from "../config/settings";
import {
	type BashInterceptorRule,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "../exec/settings";

export interface InterceptionResult {
	/** If true, the bash command should be blocked */
	block: boolean;
	/** Error message to return instead of executing */
	message?: string;
	/** Suggested tool to use instead */
	suggestedTool?: string;
}

function interceptionCandidates(command: string): string[] {
	const candidates = [command.trim()];
	for (const segment of extractFlatShellCommandSegments(command)) {
		// A stage reading piped stdin cannot be replaced by any dedicated tool.
		if (segment.pipedStdin) continue;
		candidates.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	return candidates;
}

/** Check whether a bash command matches a rule whose suggested tool is available. */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
): InterceptionResult {
	return checkCandidates(interceptionCandidates(command), availableTools, rules, originalCommand);
}

function checkCandidates(
	candidates: string[],
	availableTools: string[],
	rules: BashInterceptorRule[],
	originalCommand: string,
): InterceptionResult {
	for (const rule of rules) {
		if (!availableTools.includes(rule.tool)) continue;
		let regex: RegExp;
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			continue;
		}
		for (const candidate of candidates) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (!regex.test(candidate)) continue;
			return {
				block: true,
				message: `Blocked: ${rule.message}\n\nOriginal command: ${originalCommand}`,
				suggestedTool: rule.tool,
			};
		}
	}
	return { block: false };
}

/**
 * The interceptor's message for a shell command, or undefined when it may run. Checks both the raw
 * command and `command` (after a leading `cd … &&`); commands led by a session tool command pass,
 * and `name` (a bash service) drops rules redirecting to `bash`.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	name: string | undefined,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
	argv?: readonly string[],
): string | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	const rules = cfgBashInterceptorPatterns.get(settings).filter(rule => !name || rule.tool !== "bash");
	if (argv) {
		if (toolCommands.has(argv[0])) return undefined;
		// One expanded command. Keep simple flags visible to rules and quote literal data.
		const candidate = argv.map(word => Bun.$.escape(word)).join(" ");
		return checkCandidates([candidate], toolNames, rules, candidate).message;
	}
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		const first = tokenizeShellSegments(commandToCheck)[0]?.[0];
		if (first !== undefined && toolCommands.has(first)) continue;
		const interception = checkBashInterception(commandToCheck, toolNames, rules, rawCommand);
		if (interception.block) return interception.message ?? "Command blocked";
	}
	return undefined;
}
