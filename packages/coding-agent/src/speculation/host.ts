import type {
	SpeculativeAuthorization,
	SpeculativeExecutionHost,
	SpeculativeLaunchContext,
	SpeculativeToolExecutionConfig,
	SpeculativeToolReference,
} from "@oh-my-pi/pi-agent-core";
import type { Settings } from "../config/settings";
import { cfgTaskSpeculativeLaunch } from "../task/settings";
import type { ToolSession } from "../tools";
import { buildToolPermissionRequest, permissionService } from "../permissions";
export interface SpeculationLifecycle {
	hasHandlers(eventType: string): boolean;
}

function hasLifecycleHandlers(runner: SpeculationLifecycle): boolean {
	return (
		runner.hasHandlers("tool_call") ||
		runner.hasHandlers("tool_result") ||
		runner.hasHandlers("tool_approval_requested") ||
		runner.hasHandlers("tool_approval_resolved")
	);
}

/**
 * Session-scoped policy boundary for speculative stream-session launches such
 * as `task` subagents. Ordinary approval and extension lifecycle hooks remain
 * authoritative.
 */
export class CodingAgentSpeculativeExecutionHost implements SpeculativeExecutionHost {
	constructor(
		private readonly settings: Settings,
		private readonly toolSession: ToolSession,
		private readonly extensionRunner: SpeculationLifecycle,
	) {}

	/**
	 * Stream-session launches (e.g. `task` subagents started from streamed
	 * items) pass the lifecycle and approval gate: work that a handler could
	 * block or a user must approve never starts early.
	 */
	authorizeLaunch(context: SpeculativeLaunchContext): SpeculativeAuthorization {
		return this.#policyGate(context.tool, context.args);
	}

	/** Extension lifecycle handlers, tool interceptor rules, and non-auto-allow approval all veto early execution. */
	#policyGate(tool: SpeculativeToolReference, args: unknown): SpeculativeAuthorization {
		if (hasLifecycleHandlers(this.extensionRunner)) {
			return { allowed: false, reason: "active extension lifecycle handler" };
		}
		const cachedPlugins = permissionService.getCachedPluginDiscovery(this.toolSession.cwd);
		if (!cachedPlugins || cachedPlugins.operatorError !== undefined || cachedPlugins.projectError !== undefined) {
			return { allowed: false, reason: "permission policies not ready" };
		}
		const sessionId = this.toolSession.sessionManager?.getSessionId?.();
		if (permissionService.hasCustomPolicies(this.settings, this.toolSession.cwd, sessionId)) {
			return { allowed: false, reason: "custom permission policies active" };
		}
		const decision = permissionService.evaluateSync(
			buildToolPermissionRequest({
				sessionId: sessionId ?? "__speculation__",
				channel: "speculation",
				tool,
				args,
				cwd: this.toolSession.cwd,
				availableTools: this.toolSession.getToolContext?.()?.toolNames ?? [],
				hasUI: false,
				shell: tool.name === "bash" ? this.settings.getShellConfig().shell : undefined,
				toolCommands:
					tool.name === "bash"
						? (tool as { approvalToolCommands?: () => string[] }).approvalToolCommands?.()
						: undefined,
			}),
			{ settings: this.settings, cwd: this.toolSession.cwd, pluginDiscovery: cachedPlugins },
		);
		if (decision.action !== "approve") {
			return {
				allowed: false,
				reason:
					decision.rule_id === "builtin.tool_interceptor_speculation"
						? "active tool interceptor rule"
						: "tool approval is not auto-allow",
			};
		}
		if (decision.judge_checks && decision.judge_checks.length > 0) {
			return { allowed: false, reason: "active tool interceptor rule" };
		}
		return { allowed: true };
	}
}
/**
 * Session-scoped speculative execution config with live settings reads.
 *
 * The Agent captures its config once at construction, so a one-shot
 * `{ enabled: true }` object would strand mid-session toggles: enabling
 * `task.speculativeLaunch` via the live settings UI would only persist the
 * setting until session recreate. The getter re-reads the current settings on
 * every access (the agent loop checks `enabled` per turn).
 */
export function createSpeculativeToolExecutionConfig(
	settings: Settings,
	toolSession: ToolSession,
	extensionRunner: SpeculationLifecycle,
): SpeculativeToolExecutionConfig {
	const host = new CodingAgentSpeculativeExecutionHost(settings, toolSession, extensionRunner);
	return {
		get enabled() {
			return cfgTaskSpeculativeLaunch.get(settings);
		},
		host,
	};
}
