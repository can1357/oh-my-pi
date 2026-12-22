import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";

/**
 * Exercises agent/docker_isolated_logs.py: with /logs/verifier container-local
 * and the environment reporting `mounted=False`, Harbor issues transfers for
 * the still bind-mounted /logs/agent and /logs/artifacts too. Copying a
 * bind-mounted path onto its own host source truncates the file mid-copy, so
 * those transfers must be elided while every other transfer goes through.
 * `harbor` is only installed where benchmarks run; the driver stubs the
 * modules the file imports, with a DockerEnvironment that records transfers.
 */

const AGENT_DIR = path.resolve(import.meta.dir, "../agent");

const DRIVER = String.raw`
import asyncio
import importlib.util
import json
import os
import sys
import types
import typing
from pathlib import PurePosixPath

if not hasattr(typing, "override"):
    typing.override = lambda fn: fn

mods = {}
for name in """harbor harbor.environments harbor.environments.capabilities harbor.environments.docker
    harbor.environments.docker.docker harbor.models harbor.models.trial harbor.models.trial.paths""".split():
    mods[name] = types.ModuleType(name)
    sys.modules[name] = mods[name]


class DockerEnvironment:
    def __init__(self, *, mounts, **_):
        self._mounts = mounts
        self.os = "linux"
        self.calls = []

    async def _chown_to_host_user(self, path, recursive=False):
        self.calls.append(["chown", path])

    async def upload_file(self, source_path, target_path):
        self.calls.append(["upload_file", str(source_path), target_path])

    async def upload_dir(self, source_dir, target_dir):
        self.calls.append(["upload_dir", str(source_dir), target_dir])

    async def download_file(self, source_path, target_path):
        self.calls.append(["download_file", source_path, str(target_path)])

    async def download_dir(self, source_dir, target_dir):
        self.calls.append(["download_dir", source_dir, str(target_dir)])

    async def download_dir_filtered(self, *, source_dir, target_dir, **_):
        self.calls.append(["download_dir_filtered", source_dir, str(target_dir)])


mods["harbor.environments.docker.docker"].DockerEnvironment = DockerEnvironment
mods["harbor.environments.docker"].write_mounts_compose_file = lambda path, mounts: mounts
mods["harbor.environments.capabilities"].EnvironmentCapabilities = object
mods["harbor.models.trial.paths"].EnvironmentPaths = types.SimpleNamespace(
    for_os=lambda _os: types.SimpleNamespace(verifier_dir=PurePosixPath("/logs/verifier"))
)

spec = importlib.util.spec_from_file_location("docker_isolated_logs", os.path.join(sys.argv[1], "docker_isolated_logs.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

trial = sys.argv[2]
env = module.DockerIsolatedLogsEnvironment(
    mounts=[
        {"type": "bind", "source": f"{trial}/verifier", "target": "/logs/verifier"},
        {"type": "bind", "source": f"{trial}/agent", "target": "/logs/agent"},
        {"type": "bind", "source": f"{trial}/artifacts/logs/artifacts", "target": "/logs/artifacts"},
    ]
)


async def main():
    out = []
    for op, a, b in json.loads(sys.argv[3]):
        env.calls = []
        if op == "download_dir_filtered":
            await env.download_dir_filtered(source_dir=a, target_dir=b, include=["*.txt"])
        else:
            await getattr(env, op)(a, b)
        out.append(env.calls)
    print(json.dumps({"compose": env._write_mounts_compose_file(), "calls": out}))


env._cleanup_mounts_compose_file = lambda: None
asyncio.run(main())
`;

const TRIAL = "/jobs/j/t";
type Call = [string, string, string];

describe("DockerIsolatedLogsEnvironment transfers", () => {
	it("bind-mounts everything but /logs/verifier and elides only copies onto a path's own bind source", async () => {
		const cases: Call[] = [
			// Harbor's non-mounted agent-log round trip and oracle log: same host files.
			["download_dir", "/logs/agent", `${TRIAL}/agent`],
			["download_dir_filtered", "/logs/agent", `${TRIAL}/agent`],
			["upload_dir", `${TRIAL}/agent`, "/logs/agent"],
			["download_file", "/logs/agent/oracle.txt", `${TRIAL}/agent/oracle.txt`],
			// Convention artifacts dir collected onto its mirrored host location.
			["download_dir", "/logs/artifacts", `${TRIAL}/artifacts/logs/artifacts`],
			// Container-local verifier dir: must really be copied out.
			["download_dir", "/logs/verifier", `${TRIAL}/verifier`],
			// Bind-mounted source but another host target (multi-step archive dir).
			["download_dir", "/logs/agent", `${TRIAL}/steps/one/agent`],
			// Sibling path sharing a prefix with a mount target is not inside it.
			["download_dir", "/logs/agent2", `${TRIAL}/agent`],
		];
		const python = Bun.which("python3") ?? Bun.which("python");
		if (!python) throw new Error("python3 is required to exercise agent/docker_isolated_logs.py");
		const result = await $`${python} -c ${DRIVER} ${AGENT_DIR} ${TRIAL} ${JSON.stringify(cases)}`.quiet().nothrow();
		if (result.exitCode !== 0) throw new Error(`python driver failed: ${result.stderr.toString()}`);
		const { compose, calls } = JSON.parse(result.text()) as { compose: Array<{ target: string }>; calls: Call[][] };

		expect(compose.map(m => m.target)).toEqual(["/logs/agent", "/logs/artifacts"]);
		expect(calls).toEqual([
			[["chown", "/logs/agent"]],
			[["chown", "/logs/agent"]],
			[],
			[["chown", "/logs/agent/oracle.txt"]],
			[["chown", "/logs/artifacts"]],
			[cases[5]],
			[cases[6]],
			[cases[7]],
		]);
	});
});
