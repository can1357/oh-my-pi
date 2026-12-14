import { hasV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import type { Settings } from "../config/settings";
import type { ToolSession } from ".";

import { getCachedPythonKernelAvailability } from "../eval/py/kernel";
import { cfgEvalJs, cfgEvalPy, cfgEvalV8, cfgPythonInterpreter } from "../eval/settings";

export interface EvalBackendsAllowance {
	python: boolean;
	js: boolean;
	v8: boolean;
}

/** True when V8 sandbox eval is enabled in settings and the companion binary is present. */
export function isV8EvalAvailable(settings: Settings): boolean {
	return cfgEvalV8.get(settings) && hasV8EvalBinary();
}

/** Active eval backend allowance (`eval.py` / `eval.js` / `eval.v8`; `PI_PY` / `PI_JS` / `PI_V8` override). */
export function resolveEvalBackends(session: ToolSession): EvalBackendsAllowance {
	return {
		python: cfgEvalPy.get(session.settings),
		js: cfgEvalJs.get(session.settings),
		v8: cfgEvalV8.get(session.settings),
	};
}

/** Advertise settings-allowed runtimes unless a definitive probe/binary check found one unavailable. */
export function resolveAdvertisedEvalBackends(session: ToolSession): EvalBackendsAllowance {
	const allowed = resolveEvalBackends(session);
	const v8 = isV8EvalAvailable(session.settings);
	if (!allowed.python) return { python: false, js: allowed.js, v8 };
	const availability = getCachedPythonKernelAvailability(
		session.cwd,
		cfgPythonInterpreter.get(session.settings)?.trim() || undefined,
		session.settings,
	);
	return { python: availability?.ok !== false, js: allowed.js, v8 };
}
