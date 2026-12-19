import { sanitizeDisplayWarnings } from "../utils/render-utils";
import type { Args } from "../cli/args";
import type { Settings } from "../config/settings";
import type * as PythonKernel from "./py/kernel";
import { cfgEvalJs, cfgEvalPy, cfgPythonInterpreter } from "./settings";

const PYTHON_FIX_HINT = "Install Python 3.8+ or set python.interpreter, then verify with `omp setup python --check`.";

/**
 * Warning for an enabled Python eval backend with no working interpreter.
 * Disabled backends (`eval.py` / `eval.js`, `PI_PY` / `PI_JS`) are intentional and never reported,
 * and neither is a probe cancelled through `signal`.
 */
export async function resolvePythonEvalWarning({
	cwd,
	settings,
	signal,
	extraBackendLabels,
}: {
	cwd: string;
	settings: Settings;
	signal?: AbortSignal;
	extraBackendLabels?: readonly string[];
}): Promise<string | undefined> {
	if (!cfgEvalPy.get(settings)) return undefined;
	const interpreter = cfgPythonInterpreter.get(settings)?.trim() || undefined;
	const { checkPythonKernelAvailability } = require("./py/kernel") as typeof PythonKernel;
	const availability = await checkPythonKernelAvailability(cwd, interpreter, { signal, settings });
	if (availability.ok || signal?.aborted) return undefined;
	// The reason embeds interpreter paths and spawn errors: shorten home, strip controls, bound length.
	const [reason] = sanitizeDisplayWarnings([availability.reason ?? "no working Python interpreter"]);
	// Backend labels come from registrations: bound and strip them like the probe reason; empty ones name nothing.
	const namedLabels = (extraBackendLabels ?? []).filter(label => label.trim().length > 0);
	const extraLabels = sanitizeDisplayWarnings(namedLabels).filter(label => label.length > 0);
	const availableBackends = [...(cfgEvalJs.get(settings) ? ["JavaScript"] : []), ...extraLabels];
	return availableBackends.length > 0
		? `Python eval unavailable (${reason}); eval will run ${availableBackends.join(" / ")} only. ${PYTHON_FIX_HINT}`
		: `Eval tool unavailable: ${reason}, and JavaScript eval is disabled. ${PYTHON_FIX_HINT}`;
}

/**
 * {@link resolvePythonEvalWarning}, gated to a fresh install's first launch.
 *
 * `lastChangelogVersion` is the marker as read before this launch's changelog step. That step
 * writes it, except for `--continue`, `--resume`, and foreign session imports; those launches are
 * skipped so they cannot repeat the warning on every resumed start.
 */
export async function resolveFirstLaunchPythonEvalWarning({
	args,
	lastChangelogVersion,
	cwd,
	settings,
	signal,
	extraBackendLabels,
}: {
	args: Pick<Args, "continue" | "resume" | "fromClaude" | "fromCodex" | "fromAgy" | "tools" | "noTools">;
	lastChangelogVersion: string | undefined;
	cwd: string;
	settings: Settings;
	signal?: AbortSignal;
	extraBackendLabels?: readonly string[];
}): Promise<string | undefined> {
	if (lastChangelogVersion !== undefined) return undefined;
	if (args.continue || args.resume || args.fromClaude || args.fromCodex || args.fromAgy) return undefined;
	// An explicit --tools list wins over --no-tools, matching session tool selection.
	const evalExposed = args.tools ? args.tools.includes("eval") : !args.noTools;
	if (!evalExposed) return undefined;
	return resolvePythonEvalWarning({ cwd, settings, signal, extraBackendLabels });
}
