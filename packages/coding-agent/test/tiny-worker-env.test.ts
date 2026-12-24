import { describe, expect, it, test } from "bun:test";
import * as path from "node:path";
import {
	inferenceWorkerEnv,
	nativeLibraryPathOverlay,
	workerEnvFromParent,
} from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersTinyModelDevice } from "@oh-my-pi/pi-coding-agent/session/settings";
import { tinyWorkerEnvOverlay } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

describe("workerEnvFromParent", () => {
	it("drops inherited git repo-location overrides but keeps an explicit overlay", () => {
		// Managed PTY daemons spawn from this snapshot; an inherited GIT_DIR targets the wrong worktree (#11082).
		const previous = process.env.GIT_DIR;
		process.env.GIT_DIR = "/primary/.git";
		try {
			const env = workerEnvFromParent({ GIT_WORK_TREE: "/secondary", OMP_WORKER_ENV_PROBE: "kept" });
			expect(env.GIT_DIR).toBeUndefined();
			expect(env.GIT_WORK_TREE).toBe("/secondary");
			expect(env.OMP_WORKER_ENV_PROBE).toBe("kept");
		} finally {
			if (previous === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = previous;
		}
	});
});

test("inferenceWorkerEnv points a worker in another directory at the parent's relative agent directory", () => {
	const state = beginSettingsTest();
	try {
		setAgentDir("relative-agent");
		expect(inferenceWorkerEnv().PI_CODING_AGENT_DIR).toBe(path.resolve("relative-agent"));
	} finally {
		restoreSettingsTestState(state);
	}
});

test.each([
	["cuda", "fp16", { PI_TINY_DEVICE: "cuda", PI_TINY_DTYPE: "fp16" }],
	["default", "default", {}],
	[undefined, undefined, {}],
])("tinyWorkerEnvOverlay(%p, %p) maps only non-default settings", (device, dtype, expected) => {
	expect(tinyWorkerEnvOverlay(device, dtype)).toEqual(expected);
});

describe("PI_TINY_DEVICE", () => {
	it("wins over the persisted setting case-insensitively and ignores unknown devices", () => {
		const previous = process.env.PI_TINY_DEVICE;
		const settings = Settings.isolated();
		cfgProvidersTinyModelDevice.set(settings, "cuda");
		try {
			process.env.PI_TINY_DEVICE = "CPU";
			expect(cfgProvidersTinyModelDevice.get(settings)).toBe("cpu");
			process.env.PI_TINY_DEVICE = "quantum";
			expect(cfgProvidersTinyModelDevice.get(settings)).toBe("cuda");
		} finally {
			if (previous === undefined) delete process.env.PI_TINY_DEVICE;
			else process.env.PI_TINY_DEVICE = previous;
		}
	});
});

test.each<[string, Record<string, string>, NodeJS.Platform, Record<string, string>]>([
	[
		"appends advertised dirs after an inherited LD_LIBRARY_PATH",
		{ LD_LIBRARY_PATH: "/inherited", OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" },
		"linux",
		{ LD_LIBRARY_PATH: "/inherited:/store/gcc/lib" },
	],
	[
		"uses the advertised dirs alone when nothing is inherited",
		{ OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib:/store/libgcc/lib" },
		"linux",
		{ LD_LIBRARY_PATH: "/store/gcc/lib:/store/libgcc/lib" },
	],
	["stays out of the env on darwin", { OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" }, "darwin", {}],
	["stays out of the env on win32", { OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" }, "win32", {}],
	["stays out when no dirs are advertised", { LD_LIBRARY_PATH: "/inherited" }, "linux", {}],
	["stays out when the advertised dirs are empty", { OMP_NATIVE_LIBRARY_PATH: "" }, "linux", {}],
])("nativeLibraryPathOverlay %s", (_label, env, platform, expected) => {
	expect(nativeLibraryPathOverlay(env, platform)).toEqual(expected);
});
