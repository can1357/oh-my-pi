import * as path from "node:path";
import { $ } from "bun";

/**
 * Runs a Python driver against the real agent/omp_local.py. The module imports
 * `harbor`, which is only present where benchmarks run, so the prelude stubs
 * the harbor modules it touches (`Trial` keeps an async `_run_agent_phase`
 * that records its keyword arguments in `self.phase`), then loads the file as
 * `module` with an empty `os.environ`. The driver prints its JSON result.
 */
const AGENT_DIR = path.resolve(import.meta.dir, "../agent");

const PRELUDE = String.raw`
import importlib.util
import json
import os
import sys
import types
import typing

if not hasattr(typing, "override"):
    typing.override = lambda fn: fn

def _identity(fn):
    return fn

async def _run_agent_phase(self, **kwargs):
    self.phase = kwargs

mods = {}
for name in """harbor harbor.agents harbor.agents.installed harbor.agents.installed.base
    harbor.environments harbor.environments.base harbor.environments.apple_container
    harbor.models harbor.models.agent harbor.models.agent.context harbor.trial harbor.trial.trial""".split():
    mods[name] = types.ModuleType(name)
    sys.modules[name] = mods[name]

mods["harbor.agents.installed.base"].BaseInstalledAgent = type("BaseInstalledAgent", (), {})
mods["harbor.agents.installed.base"].with_prompt_template = _identity
mods["harbor.environments.base"].BaseEnvironment = type("BaseEnvironment", (), {})
mods["harbor.environments.apple_container"].AppleContainerEnvironment = type("AppleContainerEnvironment", (), {})
mods["harbor.models.agent.context"].AgentContext = type("AgentContext", (), {})
mods["harbor.trial.trial"].Trial = type("Trial", (), {"_run_agent_phase": _run_agent_phase})

# The file reads env at import time; strip it so the module and each case see
# exactly the env they set.
os.environ.clear()
spec = importlib.util.spec_from_file_location("omp_local", os.path.join(sys.argv[1], "omp_local.py"))
module = importlib.util.module_from_spec(spec)
sys.modules["omp_local"] = module
spec.loader.exec_module(module)
payload = json.loads(sys.argv[2])
`;

/** Runs `driver` (which reads `payload` and prints JSON) after the harbor-stub prelude; returns the parsed output. */
export async function runOmpLocal(driver: string, payload: unknown): Promise<unknown> {
	const python = Bun.which("python3") ?? Bun.which("python");
	if (!python) throw new Error("python3 is required to exercise agent/omp_local.py");
	const result = await $`${python} -c ${PRELUDE + driver} ${AGENT_DIR} ${JSON.stringify(payload)}`.quiet().nothrow();
	if (result.exitCode !== 0) {
		throw new Error(`python driver failed (${result.exitCode}): ${result.stderr.toString()}`);
	}
	return JSON.parse(result.text());
}
