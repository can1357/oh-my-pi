/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import type { Settings } from "../config/settings";
import type { EnvPassthrough } from "./py/runtime";

// Eval (per-backend toggles; add more as new backends ship, e.g. eval.ts)
export const cfgEvalPy = register({
	id: "eval.py",
	type: "boolean",
	default: true,
	env: "PI_PY",
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Python Eval Backend",
		description: "Allow the eval tool to dispatch Python cells to the IPython kernel",
	},
});

export const cfgEvalJs = register({
	id: "eval.js",
	type: "boolean",
	default: true,
	env: "PI_JS",
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "JavaScript Eval Backend",
		description: "Allow the eval tool to dispatch JavaScript cells to the in-process runtime",
	},
});

export const cfgEvalAutoProvision = register({
	id: "eval.autoProvision",
	type: "boolean",
	default: true,
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Eval Environment Provisioning",
		description: "Automatically create the managed JavaScript eval package environment on first install",
	},
});

export const cfgEvalToolsEnabled = register({
	id: "eval.tools.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Eval-Defined Tools",
		description:
			"Let eval cells define tools (@tool in Python, tool(fn) in JS) that task, agent(), and workpool() subagents can call",
	},
});

export const cfgEvalWorkpoolFreshAgents = register({
	id: "eval.workpool.freshAgents",
	type: "boolean",
	default: false,
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Fresh Workpool Agents",
		description: "Spawn a new subagent for every workpool item instead of reusing workers or batching queued items",
	},
});

const EMPTY_STRING_ARRAY: string[] = [];

/** Extra variable names Python kernels (and Python-hosted tool runtimes) inherit; provider API keys stay blocked. */
export const cfgEvalEnvPassthroughNames = register({
	id: "eval.envPassthrough.names",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

/** Extra variable-name prefixes Python kernels inherit; blank prefixes are ignored. */
export const cfgEvalEnvPassthroughPrefixes = register({
	id: "eval.envPassthrough.prefixes",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

/** User-configured env passthrough for `filterEnv`. */
export function evalEnvPassthrough(settings: Settings): EnvPassthrough {
	return {
		names: cfgEvalEnvPassthroughNames.get(settings),
		prefixes: cfgEvalEnvPassthroughPrefixes.get(settings),
	};
}

// Runtime knobs (consumed by eval backends and the /python slash command)
export const cfgPythonKernelMode = register({
	id: "python.kernelMode",
	type: "enum",
	values: ["session", "per-call"] as const,
	default: "session",
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Python Kernel Mode",
		description: "Keep the IPython kernel alive across eval calls or start fresh each time",
	},
});

export const cfgPythonKernelIdleTtlMs = register({
	id: "python.kernelIdleTtlMs",
	type: "number",
	default: 0,
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Python Kernel Idle TTL",
		description:
			"Milliseconds a retained Python kernel may sit idle before it is shut down. Its state is erased and the loss is reported on the next call. 0 disables expiry and keeps kernels until the session ends.",
		options: [
			{ value: "0", label: "0 (disabled)", description: "Never expire retained kernels" },
			{ value: "60000", label: "60s", description: "Shut down after 60 seconds idle" },
			{ value: "300000", label: "5m", description: "Shut down after 5 minutes idle" },
			{ value: "900000", label: "15m", description: "Shut down after 15 minutes idle" },
		],
	},
});

export const cfgPythonInterpreter = register({
	id: "python.interpreter",
	type: "string",
	default: "",
	ui: {
		tab: "shell",
		group: "Eval & Runtimes",
		label: "Python Interpreter",
		description:
			"Optional path to an exact Python executable. When set, automatic Python runtime discovery is skipped.",
	},
});
