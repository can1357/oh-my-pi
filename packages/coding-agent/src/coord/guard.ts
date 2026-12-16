/** `mutex.guards`: tool calls that need the calling agent to hold a mutex first. */
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import commandUnreadableTemplate from "../prompts/system/coord-command-unreadable.md" with { type: "text" };
import mutexGuardTemplate from "../prompts/system/mutex-guard.md" with { type: "text" };
import mutexGuardUnreachableTemplate from "../prompts/system/mutex-guard-unreachable.md" with { type: "text" };
import { AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { ToolSession } from "../tools";
import {
	extractFlatShellCommandSegments,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "../tools/shell-tokenize";
import { resolveToolCommand, toolCommandCallName } from "../tools/tool-commands";
import { holdLine } from "./format";
import { CoordLink, coordLink } from "./link";
import type { CoordMutex, CoordState } from "./protocol";
import { cfgMutexEnabled, cfgMutexGuards, type MutexGuardRule } from "./settings";

/**
 * Whether `agent` of instance `pid` may use what `mutex` guards: it holds the
 * mutex, or an agent it descends from does, since a holder delegates work on
 * the resource to its own subagents.
 */
function holdsMutex(
	mutex: CoordMutex | undefined,
	pid: number,
	agent: string,
	registry: Pick<AgentRegistryApi, "get">,
): boolean {
	if (!mutex || mutex.holder.pid !== pid) return false;
	return descendsFrom(agent, mutex.holder.agent, registry);
}

/** Whether `agent` is `ancestor` or was spawned, directly or not, by it. */
export function descendsFrom(agent: string, ancestor: string, registry: Pick<AgentRegistryApi, "get">): boolean {
	const seen = new Set<string>();
	for (let id: string | undefined = agent; id !== undefined && !seen.has(id); id = registry.get(id)?.parentId) {
		if (id === ancestor) return true;
		seen.add(id);
	}
	return false;
}

/** The tool an agent takes the mutex a guard asks for with. */
export const MUTEX_TOOL = "mutex";

/** Tools that get what a guard asks for; their own calls are never guarded. */
const UNGUARDED_COMMANDS: readonly string[] = [MUTEX_TOOL];

/**
 * The texts a guard's pattern runs over: for a bash command each of its
 * segments but those that run the `mutex` command, whose arguments name the
 * resource; for any other tool the call's arguments as JSON. A command the
 * segment extractor declines to split is matched whole.
 */
function guardSubjects(toolName: string, args: unknown): string[] {
	if (toolName === "bash" && typeof args === "object" && args !== null && "command" in args) {
		const command = typeof args.command === "string" ? args.command : "";
		const segments = extractFlatShellCommandSegments(command);
		if (segments.length === 0) return [command];
		return segments.flatMap(segment => {
			const words = tokenizeShellSegments(withoutLeadingEnvironmentAssignments(segment.text) ?? segment.text)[0];
			return words && UNGUARDED_COMMANDS.includes(words[0]!) ? [] : [segment.text];
		});
	}
	return [JSON.stringify(args) ?? ""];
}

// Settings values keep their identity across reads, so each rule compiles once; null marks a pattern that does not compile.
const compiledGuards = new WeakMap<MutexGuardRule, RegExp | null>();

function compileGuard(rule: MutexGuardRule): RegExp | null {
	let regex = compiledGuards.get(rule);
	if (regex !== undefined) return regex;
	try {
		regex = new RegExp(rule.pattern, rule.flags ?? "");
	} catch {
		regex = null;
	}
	compiledGuards.set(rule, regex);
	return regex;
}

/** `g` and `y` flags make `test` stateful: start every match from the beginning. */
function matches(regex: RegExp, subject: string): boolean {
	regex.lastIndex = 0;
	return regex.test(subject);
}

/** The rules a call to `toolName` with `args` falls under, one per mutex. */
function matchingGuards(rules: readonly MutexGuardRule[], toolName: string, args: unknown): MutexGuardRule[] {
	if (UNGUARDED_COMMANDS.includes(toolName)) return [];
	const matched = new Map<string, MutexGuardRule>();
	let subjects: string[] | undefined;
	for (const rule of rules) {
		const ruleTool = rule.tool ?? "bash";
		if ((ruleTool !== "*" && ruleTool !== toolName) || matched.has(rule.mutex)) continue;
		const regex = compileGuard(rule);
		if (!regex) continue;
		subjects ??= guardSubjects(toolName, args);
		if (subjects.some(subject => matches(regex, subject))) matched.set(rule.mutex, rule);
	}
	return Array.from(matched.values());
}

export interface MutexGuardCall {
	rules: readonly MutexGuardRule[];
	toolName: string;
	args: unknown;
	/** Registry id of the calling agent. */
	agent: string;
	link: CoordLink;
	registry: Pick<AgentRegistryApi, "get">;
	/** Whether the agent has the `mutex` tool; default true. Without it the refusal sends the agent to its parent or the operator. */
	canAcquire?: boolean;
}

/**
 * Why the call may not run, or undefined when no guard matches or the agent
 * holds every mutex its guards name. Without the room no mutex can be proven
 * held, so a guarded call is refused.
 */
export async function mutexGuardRefusal(call: MutexGuardCall): Promise<string | undefined> {
	const guards = matchingGuards(call.rules, call.toolName, call.args);
	if (guards.length === 0) return undefined;
	let state: CoordState;
	try {
		state = await call.link.ready();
	} catch (error) {
		return prompt
			.render(mutexGuardUnreachableTemplate, {
				mutexes: guards.map(guard => guard.mutex),
				reason: error instanceof Error ? error.message : String(error),
			})
			.trim();
	}
	const self = { pid: call.link.pid, agent: call.agent };
	const refusals: string[] = [];
	for (const guard of guards) {
		const mutex = state.mutexes.find(candidate => candidate.name === guard.mutex);
		if (holdsMutex(mutex, self.pid, self.agent, call.registry)) continue;
		refusals.push(
			prompt
				.render(mutexGuardTemplate, {
					mutex: guard.mutex,
					holder: mutex ? holdLine(state, mutex.holder, self) : undefined,
					waiters: mutex?.waiters.length || undefined,
					canAcquire: call.canAcquire !== false,
					message: guard.message,
				})
				.trim(),
		);
	}
	if (refusals.length === 0) return undefined;
	// The line leads with `mutex`, so only its form can be why a guard caught it: say how to write it.
	const unreadable = unreadableCoordCommand(call.toolName, call.args);
	if (unreadable) refusals.push(commandUnreadableNotice(unreadable));
	return refusals.join("\n\n");
}

/**
 * The `mutex` command a bash call leads with when the line cannot be split
 * into commands (a backtick, `$(`, a heredoc, grouping); undefined otherwise.
 */
export function unreadableCoordCommand(toolName: string, args: unknown): string | undefined {
	if (!isRecord(args) || typeof args.command !== "string") return undefined;
	const name = toolCommandCallName({ name: toolName, arguments: { command: args.command } });
	if (name !== "mutex") return undefined;
	return extractFlatShellCommandSegments(args.command).length === 0 ? name : undefined;
}

/** Why a coordination command line was not taken apart, and how to write it so it is. */
export function commandUnreadableNotice(command: string): string {
	return prompt.render(commandUnreadableTemplate, { command }).trim();
}

/**
 * {@link mutexGuardRefusal} for a tool that runs as a command inside `bash`,
 * where the guards see the tool and its arguments rather than the command line.
 */
export async function toolCommandGuardRefusal(
	session: Pick<ToolSession, "settings" | "getAgentId" | "agentRegistry" | "toolCommands">,
	toolName: string,
	args: unknown,
): Promise<string | undefined> {
	if (!cfgMutexEnabled.get(session.settings)) return undefined;
	const rules = cfgMutexGuards.get(session.settings);
	if (rules.length === 0) return undefined;
	return mutexGuardRefusal({
		rules,
		toolName,
		args,
		agent: session.getAgentId?.() ?? MAIN_AGENT_ID,
		link: coordLink(),
		registry: session.agentRegistry ?? AgentRegistry.global(),
		canAcquire:
			session.toolCommands !== undefined && resolveToolCommand(session.toolCommands, MUTEX_TOOL) !== undefined,
	});
}
