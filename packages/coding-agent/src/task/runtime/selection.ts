/**
 * Runtime selection and remote-model resolution.
 *
 * Selection is explicit and fail-closed: an agent that names an unknown
 * runtime/profile errors instead of silently falling back to `"omp"`, and an
 * external runtime's model selector never enters OMP's ModelRegistry.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import type { AgentDefinition } from "../types";
import {
	cfgTaskAgentRuntimeOverrides,
	cfgTaskExternalAllowInPlanMode,
	cfgTaskRuntimes,
	normalizeAgentRuntimeOverrides,
	normalizeTaskRuntimeProfiles,
} from "../settings";
import { TaskRuntimeRegistry } from "./registry";
import {
	OMP_TASK_RUNTIME_ID,
	type TaskRuntime,
	type TaskRuntimeCapabilities,
	TaskRuntimeError,
	type TaskRuntimeProfile,
} from "./types";

export interface ResolvedTaskRuntimeSelection {
	readonly runtime: TaskRuntime;
	readonly runtimeId: string;
	readonly profile?: TaskRuntimeProfile;
	/** Opaque remote selector resolved from per-call/profile/agent defaults. */
	readonly runtimeModel?: string;
	readonly external: boolean;
	readonly capabilities: TaskRuntimeCapabilities;
	/** Registration generation this selection was resolved against. */
	readonly runtimeGeneration: number;
	/** Aborted when the registration is unloaded, replaced, or suspended. */
	readonly runtimeSignal: AbortSignal;
}

function normalizeName(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Resolve one profile name / runtime id to a registered runtime plus optional profile. */
function resolveRuntimeName(
	name: string,
	profiles: Record<string, { type: string; defaultModel?: string; options?: Record<string, unknown> }>,
	registry: TaskRuntimeRegistry,
): { runtime: TaskRuntime; profile?: TaskRuntimeProfile } {
	const profile = profiles[name];
	const direct = registry.get(name);
	if (profile && direct) {
		throw new TaskRuntimeError(
			"preflight",
			`Task runtime name "${name}" is ambiguous: it is both a task.runtimes profile and a registered runtime id. Rename the profile.`,
		);
	}
	if (profile) {
		const runtime = registry.require(profile.type);
		runtime.validateProfile?.({
			id: name,
			runtimeId: profile.type,
			defaultModel: profile.defaultModel,
			options: profile.options ?? {},
		});
		return {
			runtime,
			profile: {
				id: name,
				runtimeId: profile.type,
				defaultModel: profile.defaultModel,
				options: profile.options ?? {},
			},
		};
	}
	if (direct) return { runtime: direct };
	throw new TaskRuntimeError(
		"preflight",
		`Unknown task runtime "${name}". Registered runtimes: ${registry
			.list()
			.map(runtime => runtime.id)
			.join(", ")}. Configured profiles: ${Object.keys(profiles).join(", ") || "none"}.`,
	);
}

/**
 * Resolve the runtime for `agent`.
 *
 * Precedence: `task.agentRuntimeOverrides[agentName]` → agent frontmatter
 * `runtime` → `"omp"`. The override may be a profile/runtime name or
 * `{ runtime, model }`; the model half is returned as `overrideModel` so the
 * caller can apply it to the remote-model precedence chain.
 */
export function resolveTaskRuntimeSelection(
	settings: Settings,
	agent: AgentDefinition,
	registry: TaskRuntimeRegistry = TaskRuntimeRegistry.global(),
): ResolvedTaskRuntimeSelection & { overrideModel?: string } {
	// Executable configuration comes only from the operator layers. The merged
	// view deep-merges project entries under an overlay/runtime value, so
	// `getProvenance` can blame the overlay for a project-contributed command.
	// The authority view excludes every project layer outright.
	const authority = settings.grantAuthority();
	const profiles = normalizeTaskRuntimeProfiles(cfgTaskRuntimes.get(authority));
	const overrides = normalizeAgentRuntimeOverrides(cfgTaskAgentRuntimeOverrides.get(authority));
	const override = overrides[agent.name];
	const overrideName = typeof override === "string" ? override : override?.runtime;
	const overrideModel = typeof override === "object" && override ? normalizeName(override.model) : undefined;
	const configuredName = overrideName ?? normalizeName(agent.runtime);

	if (!configuredName || configuredName === OMP_TASK_RUNTIME_ID) {
		const binding = registry.binding(OMP_TASK_RUNTIME_ID);
		if (!binding) throw new TaskRuntimeError("preflight", 'The built-in "omp" task runtime is not registered.');
		return {
			runtime: binding.runtime,
			runtimeId: binding.runtime.id,
			external: false,
			capabilities: binding.runtime.capabilities,
			runtimeGeneration: binding.generation,
			runtimeSignal: binding.signal,
			...(overrideModel ? { overrideModel } : {}),
		};
	}

	const { runtime, profile } = resolveRuntimeName(configuredName, profiles, registry);
	const binding = registry.binding(runtime.id);
	if (!binding) {
		throw new TaskRuntimeError(
			"preflight",
			`Task runtime "${runtime.id}" is registered but inactive; load the extension that provides it.`,
		);
	}
	const selection = {
		runtime,
		runtimeId: runtime.id,
		profile,
		external: runtime.kind === "external",
		capabilities: runtime.capabilities,
		runtimeGeneration: binding.generation,
		runtimeSignal: binding.signal,
		...(overrideModel ? { overrideModel } : {}),
	};
	if (!selection.external) return selection;
	// Executable runtime selection is operator configuration. The authority view
	// already dropped project overrides/profiles; a project agent may still
	// declare its own external runtime in frontmatter, which is rejected here.
	if (overrideName === undefined && agent.source === "project" && normalizeName(agent.runtime)) {
		throw new TaskRuntimeError(
			"preflight",
			`Project agent "${agent.name}" cannot declare external runtime "${selection.runtimeId}" in its frontmatter; configure the runtime in user config or select a native agent.`,
		);
	}
	return selection;
}

/**
 * Resolve one opaque remote model selector.
 *
 * Precedence (highest wins): explicit per-call selector → agent runtime
 * override model → agent frontmatter `runtimeModel` → profile `defaultModel`.
 * `modelSelection: "none"` rejects every explicit value; `"runtime-selector"`
 * accepts exactly one non-empty string verbatim.
 */
export function resolveTaskRuntimeModel(options: {
	readonly selection: ResolvedTaskRuntimeSelection & { overrideModel?: string };
	readonly agent: AgentDefinition;
	/** Per-call selector from the task item / eval `agent()` call. */
	readonly explicitModel?: unknown;
}): string | undefined {
	const { selection, agent, explicitModel } = options;
	const candidates: Array<{ source: string; value: unknown }> = [];
	if (explicitModel !== undefined && explicitModel !== null && explicitModel !== "") {
		candidates.push({ source: "per-call model", value: explicitModel });
	}
	if (selection.overrideModel) {
		candidates.push({ source: `task.agentRuntimeOverrides.${agent.name}.model`, value: selection.overrideModel });
	}
	if (normalizeName(agent.runtimeModel)) {
		candidates.push({ source: `agent "${agent.name}" runtimeModel`, value: agent.runtimeModel });
	}
	if (selection.profile?.defaultModel) {
		candidates.push({
			source: `task.runtimes.${selection.profile.id}.defaultModel`,
			value: selection.profile.defaultModel,
		});
	}
	if (candidates.length === 0) return undefined;

	const first = candidates[0];
	if (selection.capabilities.modelSelection === "none") {
		throw new TaskRuntimeError(
			"preflight",
			`Runtime "${selection.runtimeId}" does not support model selection, but ${first.source} requests "${String(first.value)}". Remove the selector or choose a runtime that declares modelSelection "runtime-selector".`,
		);
	}
	if (Array.isArray(first.value)) {
		throw new TaskRuntimeError(
			"preflight",
			`Runtime "${selection.runtimeId}" accepts one opaque remote model selector, not an array (${first.source}).`,
		);
	}
	if (typeof first.value !== "string" || first.value.trim().length === 0) {
		throw new TaskRuntimeError(
			"preflight",
			`Runtime "${selection.runtimeId}" requires ${first.source} to be a non-empty string.`,
		);
	}
	if (candidates.length > 1) {
		logger.debug("Multiple remote model selectors configured; using the highest-precedence one", {
			runtime: selection.runtimeId,
			agent: agent.name,
			selected: first.source,
			ignored: candidates.slice(1).map(candidate => candidate.source),
		});
	}
	return first.value.trim();
}

/** Whether plan mode may spawn this external runtime. */
export function allowExternalPlanMode(settings: Settings, capabilities: TaskRuntimeCapabilities): boolean {
	if (capabilities.readOnlyEnforcement !== "runtime-mode") return false;
	return cfgTaskExternalAllowInPlanMode.get(settings) === true;
}
