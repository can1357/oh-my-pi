import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { buildBinjaEnv, probeBinjaRuntime, resolveBinjaRuntime } from "@oh-my-pi/pi-coding-agent/binja/runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { headlessToolSession as toolSession } from "../helpers/ucodingagen7";

const PYTHON_DIR = path.join("opt", "binaryninja", "python");

it("buildBinjaEnv disables plugins, prepends the API dir, copies BN_USER_DIRECTORY, and never carries BN_LICENSE", () => {
	const interpreter = { HOME: "/u", PYTHONPATH: "/site", VIRTUAL_ENV: undefined, BN_LICENSE: "s", bn_license: "s" };
	expect(buildBinjaEnv(interpreter, PYTHON_DIR, { BN_LICENSE: "s", BN_USER_DIRECTORY: "/srv/binja-user" })).toEqual({
		HOME: "/u",
		PYTHONUNBUFFERED: "1",
		PYTHONIOENCODING: "utf-8",
		PYTHONPATH: `${PYTHON_DIR}${path.delimiter}/site`,
		BN_DISABLE_USER_PLUGINS: "1",
		BN_DISABLE_REPOSITORY_PLUGINS: "1",
		BN_USER_DIRECTORY: "/srv/binja-user",
	});
	expect(buildBinjaEnv({}, PYTHON_DIR, {})).not.toHaveProperty("BN_USER_DIRECTORY");
});

// The shims are `#!/bin/sh` scripts standing in for a Python interpreter.
describe.skipIf(process.platform === "win32")("Binary Ninja interpreter probe", () => {
	const dir = TempDir.createSync("binja-runtime-");
	const install = dir.join("install");
	const shims = {
		ok: "exit 0",
		refused: "echo 'License is not valid. Please supply a valid license.' >&2\nexit 1",
		broken: "echo \"ModuleNotFoundError: No module named 'binaryninja'\" >&2\nexit 1",
		stalled: "exec /bin/sleep 30",
	};
	const session = (python: string) =>
		toolSession({
			cwd: dir.path(),
			settings: Settings.isolated({ "binja.installDir": install, "binja.python": python }),
		});

	beforeAll(async () => {
		for (const lib of ["libbinaryninjacore.so.1", "libbinaryninjacore.dylib"]) {
			await Bun.write(path.join(install, lib), "");
		}
		for (const name in shims) {
			await Bun.write(dir.join(name), `#!/bin/sh\n${shims[name as keyof typeof shims]}\n`);
			await fs.chmod(dir.join(name), 0o755);
		}
		await Settings.init({ inMemory: true, cwd: dir.path() });
	});
	afterAll(() => dir.removeSync());

	it("tells a refused licence from every other failure, including a stalled interpreter", async () => {
		const probe = (pythonPath: string) => probeBinjaRuntime({ pythonPath, env: {} });
		expect(await probe(dir.join("ok"))).toBe("ok");
		expect(await probe(dir.join("refused"))).toBe("license");
		expect(await probe(dir.join("broken"))).toBe("unusable");
		expect(await probe(dir.join("missing"))).toBe("unusable");
		// An interpreter that does not answer in time is given up on.
		const started = performance.now();
		expect(await probeBinjaRuntime({ pythonPath: dir.join("stalled"), env: {} }, 300)).toBe("unusable");
		expect(performance.now() - started).toBeLessThan(10_000);
	});

	it("reports a refused licence as such, and any other failure as no usable interpreter", async () => {
		await expect(resolveBinjaRuntime(session(dir.join("refused")))).rejects.toThrow(/refused its license/);
		await expect(resolveBinjaRuntime(session(dir.join("broken")))).rejects.toThrow(
			/no Python interpreter can import binaryninja .*tried: .*broken/,
		);
	});
});
