import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";

/**
 * Exercises `OmpLocal._collect_provider_keys` in agent/omp_local.py — the code
 * that decides which host env vars a task container receives in --no-gateway
 * (direct-auth) mode. The module imports `harbor`, which is only present where
 * benchmarks run, so the driver below stubs the harbor modules it touches and
 * then loads the real file.
 */

const AGENT_DIR = path.resolve(import.meta.dir, "../agent");
const PYTHON = Bun.which("python3") ?? Bun.which("python");

const DRIVER = String.raw`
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
mods["harbor.trial.trial"].Trial = type("Trial", (), {})

# The file reads env at import time; strip it so the module and each case see
# exactly the env they set.
os.environ.clear()
spec = importlib.util.spec_from_file_location("omp_local", os.path.join(sys.argv[2], "omp_local.py"))
module = importlib.util.module_from_spec(spec)
sys.modules["omp_local"] = module
spec.loader.exec_module(module)

out = []
for case in json.loads(sys.argv[1]):
    os.environ.clear()
    os.environ.update(case.get("host", {}))
    agent = module.OmpLocal.__new__(module.OmpLocal)
    agent._forward_env = case.get("forward", {})
    out.append(module.OmpLocal._collect_provider_keys(agent, case["provider"]))
print(json.dumps(out))
`;

type Env = Record<string, string>;
/** `[provider, host env, --env forward, expected forwarded keys]` */
type Case = [provider: string, host: Env, forward: Env, expected: Env];

const HF = { HUGGINGFACE_HUB_TOKEN: "hub-token", HF_TOKEN: "hf-token" };
const ANTHROPIC = { ANTHROPIC_OAUTH_TOKEN: "oauth-token", ANTHROPIC_API_KEY: "api-key" };
const OAUTH = { ANTHROPIC_OAUTH_TOKEN: "oauth-token" };
const AWS = { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "secret", AWS_REGION: "us-east-1" };

const CASES: Case[] = [
	// omp reads only COPILOT_GITHUB_TOKEN for github-copilot and refuses a generic GitHub token.
	[
		"github-copilot",
		{ COPILOT_GITHUB_TOKEN: "copilot-token", GITHUB_TOKEN: "x" },
		{},
		{ COPILOT_GITHUB_TOKEN: "copilot-token" },
	],
	// huggingface: HUGGINGFACE_HUB_TOKEN then HF_TOKEN, first non-blank wins; forwarding both would leak the shadowed token.
	["huggingface", HF, {}, { HUGGINGFACE_HUB_TOKEN: "hub-token" }],
	["huggingface", { HF_TOKEN: "hf-token" }, {}, { HF_TOKEN: "hf-token" }],
	["huggingface", { ...HF, HUGGINGFACE_HUB_TOKEN: "   " }, {}, { HF_TOKEN: "hf-token" }],
	// A non-blank --env credential under either name suppresses host tokens; JS-blank ones (incl. U+FEFF) do not.
	["huggingface", HF, { HF_TOKEN: "user-token" }, {}],
	["huggingface", { HF_TOKEN: "hf-token" }, { HUGGINGFACE_HUB_TOKEN: "user-token" }, {}],
	...["", "   ", "\ufeff"].map((blank): Case => [
		"huggingface",
		{ HUGGINGFACE_HUB_TOKEN: "hub-token" },
		{ HF_TOKEN: blank },
		{ HUGGINGFACE_HUB_TOKEN: "hub-token" },
	]),
	// anthropic: ANTHROPIC_FOUNDRY_API_KEY in Foundry mode, else ANTHROPIC_OAUTH_TOKEN then ANTHROPIC_API_KEY,
	// using JS trim() (U+FEFF is blank, unlike Python strip()).
	["anthropic", ANTHROPIC, {}, OAUTH],
	["anthropic", { ...ANTHROPIC, ANTHROPIC_OAUTH_TOKEN: "\ufeff" }, {}, { ANTHROPIC_API_KEY: "api-key" }],
	["anthropic", OAUTH, { ANTHROPIC_API_KEY: "user-key" }, {}],
	["anthropic", ANTHROPIC, { ANTHROPIC_OAUTH_TOKEN: "" }, { ANTHROPIC_API_KEY: "api-key" }],
	["anthropic", ANTHROPIC, { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_API_KEY: "foundry-key" }, {}],
	["anthropic", ANTHROPIC, { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_API_KEY: "\ufeff" }, OAUTH],
	["anthropic", ANTHROPIC, { CLAUDE_CODE_USE_FOUNDRY: "1" }, OAUTH],
	["anthropic", OAUTH, { ANTHROPIC_FOUNDRY_API_KEY: "foundry-key" }, OAUTH],
	// Independent multi-var credentials are forwarded whole.
	["amazon-bedrock", AWS, {}, AWS],
];

describe("OmpLocal._collect_provider_keys (direct-auth env forwarding)", () => {
	it("forwards exactly the credential env vars omp would read for each provider", async () => {
		if (!PYTHON) throw new Error("python3 is required to exercise agent/omp_local.py");
		const payload = JSON.stringify(CASES.map(([provider, host, forward]) => ({ provider, host, forward })));
		const result = await $`${PYTHON} -c ${DRIVER} ${payload} ${AGENT_DIR}`.quiet().nothrow();
		if (result.exitCode !== 0) {
			throw new Error(`python driver failed (${result.exitCode}): ${result.stderr.toString()}`);
		}
		const actual = JSON.parse(result.text()) as Env[];
		expect(CASES.map(([provider, host, forward], i) => ({ provider, host, forward, keys: actual[i] }))).toEqual(
			CASES.map(([provider, host, forward, keys]) => ({ provider, host, forward, keys })),
		);
	});
});
