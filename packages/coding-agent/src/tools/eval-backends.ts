import type { ToolSession } from ".";

import { getCachedPythonKernelAvailability } from "../eval/py/kernel";
import { cfgEvalJs, cfgEvalPy, cfgPythonInterpreter } from "../eval/settings";

export interface EvalBackendsAllowance {
	python: boolean;
	js: boolean;
}

/** Active eval backend allowance (`eval.py` / `eval.js`; `PI_PY` / `PI_JS` override). */
export function resolveEvalBackends(session: Pick<ToolSession, "settings">): EvalBackendsAllowance {
	return {
		python: cfgEvalPy.get(session.settings),
		js: cfgEvalJs.get(session.settings),
	};
}

/** Advertise settings-allowed runtimes unless a definitive probe found Python unavailable. */
export function resolveAdvertisedEvalBackends(session: Pick<ToolSession, "cwd" | "settings">): EvalBackendsAllowance {
	const allowed = resolveEvalBackends(session);
	if (!allowed.python) return allowed;
	const availability = getCachedPythonKernelAvailability(
		session.cwd,
		cfgPythonInterpreter.get(session.settings)?.trim() || undefined,
		session.settings,
	);
	return { python: availability?.ok !== false, js: allowed.js };
}
