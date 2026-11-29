/**
 * Bash intent interceptor - redirects common shell patterns to proper tools.
 *
 * When an LLM calls bash with patterns like `grep`, `cat`, `find`, etc.,
 * this interceptor provides helpful error messages directing them to use
 * the specialized tools instead.
 */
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

interface CompiledRule {
	rule: BashInterceptorRule;
	regex: RegExp;
	requiredTool: string;
}

/**
 * Compile bash interceptor rules into regexes, skipping invalid or malformed entries.
 */
function compileRules(rules: BashInterceptorRule[]): CompiledRule[] {
	const compiled: CompiledRule[] = [];
	for (const rule of rules) {
		if (!rule || typeof rule.pattern !== "string" || typeof rule.message !== "string") {
			continue;
		}
		if (rule.flags !== undefined && typeof rule.flags !== "string") {
			continue;
		}
		if (rule.tool !== undefined && typeof rule.tool !== "string") {
			continue;
		}
		const flags = rule.flags ?? "";
		const requiredTool = rule.tool ? rule.tool.trim() : "";
		try {
			compiled.push({ rule, regex: new RegExp(rule.pattern, flags), requiredTool });
		} catch {
			// Skip invalid regex patterns
		}
	}
	return compiled;
}

/** Whether the normalized command head (after any leading env assignments) is a mounted session tool command. */
function isMountedToolCommand(command: string, names: ReadonlySet<string>): boolean {
	const normalized = withoutLeadingEnvironmentAssignments(command) ?? command;
	const first = tokenizeShellSegments(normalized)[0]?.[0];
	return first !== undefined && names.has(first);
}

function interceptionCandidates(
	command: string,
	options: { includePipedStdin: boolean; skipToolCommands?: ReadonlySet<string> },
): string[] {
	const { includePipedStdin, skipToolCommands } = options;
	const candidates: string[] = [];
	const hasToolCommands = skipToolCommands !== undefined && skipToolCommands.size > 0;
	const segments = extractFlatShellCommandSegments(command);
	const hasMountedTool =
		hasToolCommands &&
		(segments.length > 0
			? segments.some(segment => isMountedToolCommand(segment.text, skipToolCommands))
			: isMountedToolCommand(command, skipToolCommands));

	if (!hasMountedTool) {
		candidates.push(command.trim());
	}

	let nonToolRun: string[] = [];
	const flushNonToolRun = () => {
		if (hasMountedTool && nonToolRun.length > 1) {
			candidates.push(nonToolRun.join("; "));
		}
		nonToolRun = [];
	};

	for (const segment of segments) {
		if (hasToolCommands && isMountedToolCommand(segment.text, skipToolCommands)) {
			flushNonToolRun();
			continue;
		}
		// Dedicated-tool redirects cannot replace a downstream pipe stage reading
		// piped stdin, so redirect rules skip `pipedStdin` segments. Unconditional
		// tool-less policy rules still inspect piped stages.
		if (!includePipedStdin && segment.pipedStdin) {
			flushNonToolRun();
			continue;
		}
		candidates.push(segment.text);
		nonToolRun.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	flushNonToolRun();
	return candidates;
}

/**
 * Check if a bash command should be intercepted.
 *
 * @param command The bash command to check
 * @param availableTools Set of tool names that are available
 * @returns InterceptionResult indicating if the command should be blocked
 */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
	toolCommands?: ReadonlySet<string>,
): InterceptionResult {
	const compiled = compileRules(rules);
	let redirectCandidates: string[] | undefined;
	let policyCandidates: string[] | undefined;

	for (const { rule, regex, requiredTool } of compiled) {
		// Tool-scoped rules only block when their suggested tool is available.
		// Rules without a `tool` apply unconditionally as custom policy blocks.
		if (requiredTool.length > 0 && !availableTools.includes(requiredTool)) {
			continue;
		}

		let candidates: string[];
		if (requiredTool.length > 0) {
			redirectCandidates ??= interceptionCandidates(command, {
				includePipedStdin: false,
				skipToolCommands: toolCommands,
			});
			candidates = redirectCandidates;
		} else {
			policyCandidates ??= interceptionCandidates(command, {
				includePipedStdin: true,
				skipToolCommands: toolCommands,
			});
			candidates = policyCandidates;
		}

		for (const candidate of candidates) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (regex.test(candidate)) {
				return {
					block: true,
					message: `Blocked: ${rule.message}\n\nOriginal command: ${originalCommand}`,
					...(requiredTool.length > 0 ? { suggestedTool: requiredTool } : {}),
				};
			}
		}
	}

	return { block: false };
}

/**
 * The configured interceptor's message for a shell command (bash tool and eval `sh()`), or
 * undefined when it may run. Checks the raw command and the one after a leading `cd … &&`
 * (`command`) so the wrapper hides neither shell-navigation rules nor the dedicated-tool command.
 * Pure session tool-command invocations are exempt; later shell segments in a compound command
 * are still checked against tool-less policy rules.
 * `name` set (a bash service) drops rules redirecting to `bash` itself.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	name: string | undefined,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
): string | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	const configured = cfgBashInterceptorPatterns.get(settings);
	const rules = name
		? configured.filter(rule => !rule || typeof rule.tool !== "string" || rule.tool.trim() !== "bash")
		: configured;
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		const leadIsToolCommand = isMountedToolCommand(commandToCheck, toolCommands);
		const activeRules = leadIsToolCommand
			? rules.filter(
					rule =>
						rule && (rule.tool === undefined || (typeof rule.tool === "string" && rule.tool.trim().length === 0)),
				)
			: rules;
		if (activeRules.length === 0) continue;
		const interception = checkBashInterception(
			commandToCheck,
			toolNames,
			activeRules,
			rawCommand,
			toolCommands.size > 0 ? toolCommands : undefined,
		);
		if (interception.block) return interception.message ?? "Command blocked";
	}
	return undefined;
}
