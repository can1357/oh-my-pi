import { logger } from "@oh-my-pi/pi-utils";
import type { ToolSession } from ".";

import type { EvalBackendDefinition, EvalBackendPromptContext } from "../eval/plugin-host";
import { getCachedPythonKernelAvailability } from "../eval/py/kernel";
import { cfgEvalJs, cfgEvalPy, cfgPythonInterpreter } from "../eval/settings";

export interface EvalBackendsAllowance {
	python: boolean;
	js: boolean;
}

/** Active eval backend allowance (`eval.py` / `eval.js`; `PI_PY` / `PI_JS` override). */
export function resolveEvalBackends(session: ToolSession): EvalBackendsAllowance {
	return {
		python: cfgEvalPy.get(session.settings),
		js: cfgEvalJs.get(session.settings),
	};
}

/** Advertise settings-allowed runtimes unless a definitive probe found Python unavailable. */
export function resolveAdvertisedEvalBackends(session: ToolSession): EvalBackendsAllowance {
	const allowed = resolveEvalBackends(session);
	if (!allowed.python) return allowed;
	const availability = getCachedPythonKernelAvailability(
		session.cwd,
		cfgPythonInterpreter.get(session.settings)?.trim() || undefined,
		session.settings,
	);
	return { python: availability?.ok !== false, js: allowed.js };
}

/** Extension-registered eval backends available in `session`, keyed by language id. */
export function getRegisteredEvalBackends(session: ToolSession): Map<string, EvalBackendDefinition> {
	const runner = session.getExtensionRunner?.();
	if (!runner) return new Map();
	const result = new Map<string, EvalBackendDefinition>();
	for (const [id, entry] of runner.getEvalBackends()) {
		result.set(id, entry.definition);
	}
	return result;
}

// Plugin hooks run on every schema, prompt and summary rebuild: one that keeps throwing is reported once.
const reportedHookFailures = new WeakMap<EvalBackendDefinition, Set<string>>();

function warnHookFailure(def: EvalBackendDefinition, hook: string, error: unknown, consequence: string): void {
	let reported = reportedHookFailures.get(def);
	if (!reported) {
		reported = new Set();
		reportedHookFailures.set(def, reported);
	}
	if (reported.has(hook)) return;
	reported.add(hook);
	logger.warn(`Eval backend ${hook} threw; ${consequence}`, {
		id: def.id,
		error: error instanceof Error ? error.message : String(error),
	});
}

/** Whether `def` is advertised in `session`; an `isAdvertised` that throws hides the backend instead of failing its caller. */
export function isEvalBackendAdvertised(def: EvalBackendDefinition, session: ToolSession): boolean {
	if (!def.isAdvertised) return true;
	try {
		return def.isAdvertised(session);
	} catch (error) {
		warnHookFailure(def, "isAdvertised", error, "hiding backend");
		return false;
	}
}

/** A plugin prompt callback's trimmed text; a callback that throws or returns a non-string contributes none. */
export function evalBackendPromptText(
	def: EvalBackendDefinition,
	hook: "promptDescription" | "criticalGuidance",
	ctx: EvalBackendPromptContext,
): string | undefined {
	try {
		const text = def[hook]?.(ctx);
		return typeof text === "string" ? text.trim() || undefined : undefined;
	} catch (error) {
		warnHookFailure(def, hook, error, "omitting its prompt text");
		return undefined;
	}
}

/** Extension-registered eval backends currently advertised to the model in `session`. */
export function resolveAdvertisedExtraEvalBackends(session: ToolSession): EvalBackendDefinition[] {
	const runner = session.getExtensionRunner?.();
	if (!runner) return [];
	const advertised: EvalBackendDefinition[] = [];
	for (const { definition } of runner.getEvalBackends().values()) {
		if (isEvalBackendAdvertised(definition, session)) advertised.push(definition);
	}
	return advertised;
}

/** True when at least one extension-registered eval backend is advertised in `session`. */
export function hasAdvertisedExtraEvalBackend(session: ToolSession): boolean {
	const runner = session.getExtensionRunner?.();
	if (!runner) return false;
	for (const { definition } of runner.getEvalBackends().values()) {
		if (isEvalBackendAdvertised(definition, session)) return true;
	}
	return false;
}
