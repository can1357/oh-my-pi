import { afterEach, describe, expect, it, vi } from "bun:test";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import * as piUtils from "@oh-my-pi/pi-utils";
import {
	getAdapterConfigs,
	type LaunchAdapterSelection,
	resolveAdapter,
	selectAttachAdapter,
	selectLaunchAdapter,
} from "../../src/dap/config";
import { injectPluginDirRoots } from "../../src/discovery/helpers";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

const ORIGINAL_ENV = {
	OMP_PLUGIN_DIR: process.env.OMP_PLUGIN_DIR,
	OMP_MARKETPLACE_DIR: process.env.OMP_MARKETPLACE_DIR,
};
const EXECUTABLE = process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n";
const GO_MAIN = "package main\n\nfunc main() {}\n";
const goMod = (module: string) => `module ${module}\n\ngo 1.22\n`;

/** A temp project holding `files`; values equal to `EXECUTABLE` become executable, objects become JSON. */
async function project(files: Record<string, string | object>): Promise<string> {
	const cwd = await tempDir("omp-dap-config-");
	for (const file in files) {
		const target = path.join(cwd, file);
		const content = files[file];
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.writeFile(target, typeof content === "string" ? content : JSON.stringify(content));
		if (content === EXECUTABLE) await fs.chmod(target, 0o755);
	}
	return cwd;
}

function selectedCommand(selection: LaunchAdapterSelection): string {
	if (selection.kind !== "adapter") throw new Error(`Expected an available adapter, received '${selection.kind}'`);
	return selection.adapter.resolvedCommand;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const key of ["OMP_PLUGIN_DIR", "OMP_MARKETPLACE_DIR"] as const) {
		if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
		else process.env[key] = ORIGINAL_ENV[key];
	}
	await injectPluginDirRoots(os.homedir(), []);
	await cleanupTempDirs();
});

describe("DAP adapter configuration", () => {
	it("loads a custom adapter from dap.json and selects it by file extension", async () => {
		const custom = {
			command: "bun",
			args: ["run", "debug-adapter"],
			languages: ["java", "kotlin"],
			fileTypes: [".java", ".kt"],
			rootMarkers: ["pom.xml", "build.gradle.kts"],
			launchDefaults: { request: "launch", mainClass: "" },
			attachDefaults: { request: "attach", host: "127.0.0.1" },
		};
		const cwd = await project({
			"pom.xml": "<project />\n",
			"src/Main.java": "class Main {}\n",
			"dap.json": { adapters: { "custom-jvm": custom } },
		});

		const { rootMarkers: _, ...resolved } = custom;
		expect(resolveAdapter("custom-jvm", cwd)).toMatchObject({ name: "custom-jvm", ...resolved });
		const selected = selectLaunchAdapter(path.join("src", "Main.java"), cwd);
		expect(selected.kind === "adapter" && selected.adapter.name).toBe("custom-jvm");
	});

	it("merges partial user overrides over built-in adapters", async () => {
		const args = ["-m", "debugpy.adapter", "--log-dir", ".debugpy-logs"];
		const cwd = await project({
			"script.py": "print('hi')\n",
			"dap.json": { adapters: { debugpy: { args, launchDefaults: { justMyCode: false } } } },
		});

		const config = getAdapterConfigs(cwd).debugpy;
		expect(config).toMatchObject({ command: "python", args });
		expect(config.fileTypes).toContain(".py");
		expect(config.launchDefaults).toMatchObject({ request: "launch", justMyCode: false });
	});

	it("loads adapter config from project config directories and YAML", async () => {
		const cwd = await project({
			"build.gradle.kts": "plugins {}\n",
			"Main.kt": "fun main() {}\n",
			".omp/dap.yaml": [
				"adapters:",
				"  yaml-kotlin:",
				"    command: bun",
				"    args: [run, kotlin-debug-adapter]",
				"    fileTypes: [.kt]",
				"    rootMarkers: [build.gradle.kts]",
				"    launchDefaults:",
				"      request: launch",
				"      projectRoot: .",
				"",
			].join("\n"),
		});

		const selected = selectLaunchAdapter("Main.kt", cwd);
		if (selected.kind !== "adapter") throw new Error("expected the YAML adapter");
		expect(selected.adapter.name).toBe("yaml-kotlin");
		expect(selected.adapter.launchDefaults).toEqual({ request: "launch", projectRoot: "." });
	});

	it("resolves relative adapter commands from the debug cwd", async () => {
		const relative = process.platform === "win32" ? ".\\tools\\debug-adapter.cmd" : "./tools/debug-adapter";
		const cwd = await project({
			[relative]: EXECUTABLE,
			"dap.json": { adapters: { relative: { command: relative, fileTypes: [".rel"] } } },
		});

		expect(resolveAdapter("relative", cwd)).toMatchObject({
			command: relative,
			resolvedCommand: path.join(cwd, relative),
		});
	});

	it("loads plugin DAP adapters from plugin config files", async () => {
		const cwd = await project({
			"app.rb": "puts 'hi'\n",
			"plugins/acme-debug/.claude-plugin/plugin.json": { name: "acme-debug" },
			"plugins/acme-debug/.dap.json": {
				adapters: { "acme-ruby": { command: "ruby-debug-adapter", fileTypes: [".rb"] } },
			},
		});
		process.env.OMP_PLUGIN_DIR = path.join(cwd, "plugins");
		process.env.OMP_MARKETPLACE_DIR = path.join(cwd, "marketplaces");
		await injectPluginDirRoots(cwd, [path.join(cwd, "plugins", "acme-debug")], cwd);

		expect(getAdapterConfigs(cwd)["acme-ruby"]?.command).toBe("ruby-debug-adapter");
	});

	it("ignores invalid custom adapters without discarding valid configs", async () => {
		const cwd = await project({
			"dap.json": {
				adapters: {
					"missing-command": { fileTypes: [".bad"] },
					valid: { command: "bun", fileTypes: [".ok"], rootMarkers: ["."] },
				},
			},
		});

		const config = getAdapterConfigs(cwd);
		expect(config["missing-command"]).toBeUndefined();
		expect(config.valid?.command).toBe("bun");
	});

	it("selects attach adapters by the OS image and falls back when the process exits", async () => {
		const cwd = await project({
			"dap.json": {
				adapters: { gdb: { command: process.execPath }, "js-debug-adapter": { command: process.execPath } },
			},
		});
		const image = process.platform === "win32" ? "node.exe" : "node";
		const runtime = path.join(cwd, image);
		// Use a real executable image without depending on Node being installed.
		await fs.copyFile(process.execPath, runtime, constants.COPYFILE_FICLONE);
		const target = Bun.spawn(
			[runtime, "-e", 'process.title = "ruby"; console.log("ready"); await Bun.sleep(60_000)'],
			{ stdout: "pipe" },
		);
		const reader = target.stdout.getReader();
		const attachName = async (pid: number) => (await selectAttachAdapter(cwd, undefined, { pid }))?.name;
		try {
			expect((await reader.read()).done).toBe(false);
			const pinned = Process.fromPid(target.pid);
			expect(pinned?.executableName()).toBe(image);
			expect(await attachName(target.pid)).toBe("js-debug-adapter");
			expect(await attachName(target.pid + 0x1_0000_0000)).toBe("gdb");

			target.kill("SIGKILL");
			await target.exited;
			expect(pinned?.executableName()).toBeNull();
			expect(await attachName(target.pid)).toBe("gdb");
		} finally {
			reader.releaseLock();
			if (target.exitCode === null && target.signalCode === null) target.kill("SIGKILL");
			await target.exited;
		}
	});

	it.each([
		{ program: "main.go", file: "main.go", kind: undefined },
		{ program: "cmd/server", file: "cmd/server/.keep", kind: "directory" as const },
	])(
		"reports missing dlv for $program instead of falling back to a native debugger",
		async ({ program, file, kind }) => {
			const cwd = await project({ "go.mod": goMod("example.com/app"), "bin/gdb": EXECUTABLE, [file]: GO_MAIN });
			const command = path.join(cwd, "tools", "missing-dlv");
			await fs.writeFile(path.join(cwd, "dap.json"), JSON.stringify({ adapters: { dlv: { command } } }));

			expect(selectLaunchAdapter(path.join(cwd, program), cwd, undefined, kind)).toEqual({
				kind: "unavailable",
				adapterName: "dlv",
				command,
			});
		},
	);

	it.each([
		{ name: "prefers a nested module adapter over cwd and PATH", requested: undefined, nested: true, root: true },
		{
			name: "uses a nested module adapter when dlv is requested explicitly",
			requested: "dlv",
			nested: true,
			root: false,
		},
		{
			name: "prefers the session cwd adapter over PATH after a nested-root miss",
			requested: undefined,
			nested: false,
			root: true,
		},
	])("$name", async ({ requested, nested, root }) => {
		const cwd = await project({
			"services/api/go.mod": goMod("example.com/api"),
			"services/api/main.go": GO_MAIN,
			...(nested ? { "services/api/bin/dlv": EXECUTABLE } : {}),
			...(root ? { "go.mod": goMod("example.com/repo"), "bin/dlv": EXECUTABLE } : {}),
		});
		const which = vi.spyOn(piUtils, "$which").mockReturnValue(path.join(cwd, "global", "dlv"));

		const command = selectedCommand(selectLaunchAdapter(path.join(cwd, "services/api/main.go"), cwd, requested));

		expect(command).toBe(path.join(cwd, nested ? "services/api" : "", "bin", "dlv"));
		expect(which).not.toHaveBeenCalled();
	});

	it("resolves a local dlv for Go workspaces rooted by go.work", async () => {
		const cwd = await project({
			"go.work": "go 1.22\n\nuse ./cmd/worker\n",
			"cmd/worker/.keep": "",
			"bin/dlv": EXECUTABLE,
		});

		expect(selectedCommand(selectLaunchAdapter(path.join(cwd, "cmd/worker"), cwd, undefined, "directory"))).toBe(
			path.join(cwd, "bin", "dlv"),
		);
	});

	it("re-resolves an adapter installed after an earlier miss", async () => {
		const relative = path.join("tools", process.platform === "win32" ? "dlv.cmd" : "dlv");
		const cwd = await project({ "go.mod": goMod("example.com/cache"), "main.go": GO_MAIN });
		const command = path.join(cwd, relative);
		await fs.writeFile(path.join(cwd, "dap.json"), JSON.stringify({ adapters: { dlv: { command } } }));
		const program = path.join(cwd, "main.go");

		expect(selectLaunchAdapter(program, cwd)).toEqual({ kind: "unavailable", adapterName: "dlv", command });
		await fs.mkdir(path.dirname(command), { recursive: true });
		await fs.writeFile(command, EXECUTABLE);
		await fs.chmod(command, 0o755);
		expect(selectedCommand(selectLaunchAdapter(program, cwd))).toBe(command);
	});
});
