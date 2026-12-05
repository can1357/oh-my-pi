import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as touchClient from "@oh-my-pi/pi-coding-agent/daemon/touch-client";
import { applyDirenvPreflight, executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { clearDirenvCachesForTests, findEnvrc, loadDirenvEnv } from "@oh-my-pi/pi-coding-agent/exec/direnv";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import * as bashInteractive from "@oh-my-pi/pi-coding-agent/tools/bash-interactive";
import type { BashInteractiveResult } from "@oh-my-pi/pi-coding-agent/tools/bash-interactive";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";

const savedEnv = new Map<string, string | undefined>();
const tmpDirs: TempDir[] = [];

function tmp(): string {
	const dir = TempDir.createSync("@pi-direnv-");
	tmpDirs.push(dir);
	// direnv's working directory on macOS can resolve /var to /private/var.
	return realpathSync(dir.path());
}

/** Sets (or deletes, for undefined) a process env var, restored after the test. */
function setEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) savedEnv.set(key, Bun.env[key]);
	if (value === undefined) delete Bun.env[key];
	else Bun.env[key] = value;
}

beforeEach(() => {
	const home = tmp();
	for (const key of ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
		setEnv(key, path.join(home, key.toLowerCase()));
	}
	for (const key of ["DIRENV_CONFIG", "DIRENV_DISABLE", "DIRENV_EXE_PATH"]) setEnv(key, undefined);
	for (const key of ["PATH", "PI_DISABLE_UUTILS_BUILTINS"]) setEnv(key, Bun.env[key]);
});

afterEach(async () => {
	mock.restore();
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	savedEnv.clear();
	for (const dir of tmpDirs.splice(0)) await dir.remove();
	clearDirenvCachesForTests();
});

// Independent fixtures for the format written by upstream `direnv allow`/`deny`.
async function trustMarker(file: string, allow: boolean): Promise<string> {
	const hash = createHash("sha256").update(`${file}\n`);
	if (allow) hash.update(await fs.readFile(file));
	return path.join(Bun.env.XDG_DATA_HOME!, "direnv", allow ? "allow" : "deny", hash.digest("hex"));
}

async function allowEnvrc(dir: string, name = ".envrc"): Promise<void> {
	const file = path.join(dir, name);
	await Bun.write(await trustMarker(file, true), `${file}\n`);
}

/** Writes `<dir>/.envrc` and approves it. */
async function allowedEnvrc(dir: string, content: string): Promise<void> {
	await Bun.write(path.join(dir, ".envrc"), content);
	await allowEnvrc(dir);
}

async function deny(file: string): Promise<string> {
	const marker = await trustMarker(file, false);
	await Bun.write(marker, `${file}\n`);
	return marker;
}

const configPath = (...parts: string[]) => path.join(Bun.env.XDG_CONFIG_HOME!, "direnv", ...parts);
/** The loaded diff, or null for any load that merged nothing. */
async function diffOf(dir: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) {
	const result = await loadDirenvEnv(dir, opts);
	return result.type === "loaded" ? result.diff : null;
}
const loaded = async (dir: string, key: string) => (await diffOf(dir))?.set[key];
const exists = (dir: string, name: string) => Bun.file(path.join(dir, name)).exists();
const text = (dir: string, name: string) => Bun.file(path.join(dir, name)).text();

it("findEnvrc walks up to the nearest .envrc, or returns null", async () => {
	const root = tmp();
	await Bun.write(path.join(root, ".envrc"), "export A=1\n");
	const nested = path.join(root, "a", "b");
	await fs.mkdir(nested, { recursive: true });
	expect(await findEnvrc(nested)).toBe(path.join(root, ".envrc"));
	await Bun.write(path.join(root, "a", ".envrc"), "export B=2\n");
	expect(await findEnvrc(nested)).toBe(path.join(root, "a", ".envrc"));
	expect(await findEnvrc(tmp())).toBeNull();
	expect(await diffOf(tmp())).toBeNull();
});

describe("loadDirenvEnv (embedded Bash, upstream trust format)", () => {
	it("sources the approved bytes even if a user library replaces .envrc during startup", async () => {
		const root = tmp();
		await allowedEnvrc(root, `export PI_DIRENV_SNAPSHOT="\${BASH_SOURCE[0]}"\n`);
		await Bun.write(path.join(root, "replacement"), "printf leaked > ran\nexport PI_DIRENV_SNAPSHOT=changed\n");
		await Bun.write(configPath("lib", "replace.sh"), "if [[ -f replacement ]]; then mv -f replacement .envrc; fi\n");

		expect(await loaded(root, "PI_DIRENV_SNAPSHOT")).toBe("./.envrc");
		expect(await text(root, ".envrc")).toContain("=changed");
		expect(await diffOf(root)).toBeNull();
		expect(await exists(root, "ran")).toBe(false);
	});

	it("never executes an .envrc the user has not allowed", async () => {
		const root = tmp();
		await Bun.write(path.join(root, ".envrc"), "printf leaked > ran\nexport DIRENV_BLOCKED_TEST=leaked\n");
		expect(await diffOf(root)).toBeNull();
		expect(await exists(root, "ran")).toBe(false);
	});

	it("returns exports, PATH additions and unsets for an allowed .envrc", async () => {
		const root = tmp();
		await fs.mkdir(path.join(root, "bin"), { recursive: true });
		await allowedEnvrc(root, "export DIRENV_FEATURE_TEST=loaded\nPATH_add bin\nunset PI_DIRENV_UNSET_TEST\n");
		// A deletion only appears in the diff if the value starts in the env.
		setEnv("PI_DIRENV_UNSET_TEST", "present");

		const diff = await diffOf(root);
		expect(diff?.set.DIRENV_FEATURE_TEST).toBe("loaded");
		expect(diff?.set.PATH).toContain(path.join(root, "bin"));
		expect(diff?.set.PI_DIRENV_UNSET_TEST).toBeUndefined();
		expect(diff?.unset).toContain("PI_DIRENV_UNSET_TEST");
	});

	it("uses embedded direnv even with utilities disabled and no binary on PATH", async () => {
		const root = tmp();
		setEnv("PATH", root);
		setEnv("PI_DISABLE_UUTILS_BUILTINS", "1");
		setEnv("DIRENV_EXE_PATH", path.join(root, "missing-direnv"));
		await allowedEnvrc(
			root,
			`export PI_DIRENV_MULTILINE='line 1\nline 2' PI_DIRENV_GATE=$PI_DISABLE_UUTILS_BUILTINS\n`,
		);
		const diff = await diffOf(root);
		expect(diff?.set.PI_DIRENV_MULTILINE).toBe("line 1\nline 2");
		expect(diff?.set.PI_DIRENV_GATE).toBe("1");
	});

	it("applies deny precedence over a retained approval and notices revocation immediately", async () => {
		const root = tmp();
		const rc = path.join(root, ".envrc");
		await allowedEnvrc(root, "printf x >> runs\nexport DIRENV_DENY_TEST=allowed\n");
		expect(await loaded(root, "DIRENV_DENY_TEST")).toBe("allowed");
		const marker = await deny(rc);
		expect(await diffOf(root)).toBeNull();
		expect(await text(root, "runs")).toBe("x");
		await fs.unlink(marker);
		expect(await loaded(root, "DIRENV_DENY_TEST")).toBe("allowed");
		await fs.unlink(await trustMarker(rc, true));
		expect(await diffOf(root)).toBeNull();
		expect(await text(root, "runs")).toBe("xx");
	});

	it("honors user whitelists until a denial or a configuration change revokes them", async () => {
		const root = tmp();
		const rc = path.join(root, ".envrc");
		await Bun.write(rc, "export PI_DIRENV_WHITELIST=loaded\n");
		await Bun.write(configPath("direnv.toml"), `[whitelist]\nexact = [${JSON.stringify(root)}]\n`);
		expect(await loaded(root, "PI_DIRENV_WHITELIST")).toBe("loaded");

		const marker = await deny(rc);
		expect(await diffOf(root)).toBeNull();
		await fs.unlink(marker);
		expect(await loaded(root, "PI_DIRENV_WHITELIST")).toBe("loaded");

		await Bun.write(configPath("direnv.toml"), "[whitelist]\nexact = []\n");
		expect(await diffOf(root)).toBeNull();
	});

	it("restarts from a clean baseline when the OMP process environment changes", async () => {
		const root = tmp();
		await allowedEnvrc(root, "export PI_DIRENV_CHILD_TEST=$PI_DIRENV_PARENT_TEST\n");
		setEnv("PI_DIRENV_PARENT_TEST", "first");
		expect(await loaded(root, "PI_DIRENV_CHILD_TEST")).toBe("first");
		setEnv("PI_DIRENV_PARENT_TEST", "second");
		expect(await loaded(root, "PI_DIRENV_CHILD_TEST")).toBe("second");
	});

	it("requires re-approval when the .envrc content changes, then re-exports", async () => {
		const root = tmp();
		await allowedEnvrc(root, "export DIRENV_CACHE_TEST=one\n");
		expect(await loaded(root, "DIRENV_CACHE_TEST")).toBe("one");
		await Bun.write(path.join(root, ".envrc"), "export DIRENV_CACHE_TEST=two\n");
		expect(await diffOf(root)).toBeNull();
		await allowEnvrc(root);
		expect(await loaded(root, "DIRENV_CACHE_TEST")).toBe("two");
	});

	it("does not reuse a parent's warm env when a nearer unapproved .envrc appears", async () => {
		const root = tmp();
		const child = path.join(root, "child");
		await fs.mkdir(child);
		await allowedEnvrc(root, "export PI_DIRENV_PARENT_TEST=approved\n");
		expect(await loaded(child, "PI_DIRENV_PARENT_TEST")).toBe("approved");
		await Bun.write(path.join(child, ".envrc"), "printf unapproved > ran\n");
		expect(await diffOf(child)).toBeNull();
		expect(await exists(child, "ran")).toBe(false);
	});

	it("updates exports from a source_env dependency when it changes", async () => {
		const root = tmp();
		const helper = path.join(root, "child", ".envrc");
		await allowedEnvrc(root, "source_env child\n");
		await Bun.write(helper, "printf x >> ran\nexport PI_DIRENV_NESTED=first\n");

		expect(await loaded(root, "PI_DIRENV_NESTED")).toBe("first");
		expect(await loaded(root, "PI_DIRENV_NESTED")).toBe("first");
		await Bun.write(helper, "printf x >> ran\nexport PI_DIRENV_NESTED=second\n");
		expect(await loaded(root, "PI_DIRENV_NESTED")).toBe("second");
		expect(await text(root, "child/ran")).toBe("xx");
	});

	it("does not execute the remainder when a require_allowed input is unapproved or changed", async () => {
		const root = tmp();
		const rc = path.join(root, ".envrc");
		const input = path.join(root, "manifest");
		await allowedEnvrc(root, "require_allowed manifest\nprintf x >> ran\nexport PI_DIRENV_REQUIRED=ok\n");
		await Bun.write(input, "one");
		expect(await diffOf(root)).toBeNull();
		expect(await exists(root, "ran")).toBe(false);
		const rcHash = createHash("sha256").update(`${rc}\n`).digest("hex");
		const inputHash = createHash("sha256").update(`${input}\none`).digest("hex");
		const marker = path.join(Bun.env.XDG_DATA_HOME!, "direnv", "allowed-required", rcHash, inputHash);
		await Bun.write(marker, `${input}\n`);
		expect(await loaded(root, "PI_DIRENV_REQUIRED")).toBe("ok");
		await fs.unlink(marker);
		expect(await diffOf(root)).toBeNull();
		await Bun.write(marker, `${input}\n`);
		await Bun.write(input, "two");
		expect(await diffOf(root)).toBeNull();
		expect(await text(root, "ran")).toBe("x");
	});

	it("parses watched dotenv files as data rather than running them as Bash", async () => {
		const root = tmp();
		await allowedEnvrc(root, "dotenv_if_exists config\n");
		await Bun.write(path.join(root, "config"), `PI_DIRENV_DOTENV='$(touch ran)'\n`);
		expect(await loaded(root, "PI_DIRENV_DOTENV")).toBe("$(touch ran)");
		expect(await exists(root, "ran")).toBe(false);
		await Bun.write(path.join(root, "config"), "PI_DIRENV_DOTENV=changed\n");
		expect(await loaded(root, "PI_DIRENV_DOTENV")).toBe("changed");
	});

	it("ignores a nearer .env when disabled and caches the actual .envrc", async () => {
		const root = tmp();
		const sub = path.join(root, "sub");
		await Bun.write(path.join(sub, ".env"), "PI_DIRENV_ROOT=dotenv\n");
		await Bun.write(configPath("direnvrc"), "export PI_DIRENV_ROOT=$PWD\n");
		await allowedEnvrc(root, "printf x >> runs\n");
		expect(await loaded(sub, "PI_DIRENV_ROOT")).toBe(root);
		expect(await loaded(sub, "PI_DIRENV_ROOT")).toBe(root);
		expect(await text(root, "runs")).toBe("x");

		await Bun.write(configPath("direnv.toml"), "[global]\nload_dotenv = true\n");
		expect(await diffOf(sub)).toBeNull();
	});

	it("requires approval for config-enabled .env files and loads them as data", async () => {
		const root = tmp();
		await Bun.write(configPath("direnv.toml"), "[global]\nload_dotenv = true\n");
		await Bun.write(path.join(root, ".env"), "PI_DIRENV_AUTO_DOTENV=approved\n");
		expect(await diffOf(root)).toBeNull();
		await allowEnvrc(root, ".env");
		expect(await loaded(root, "PI_DIRENV_AUTO_DOTENV")).toBe("approved");
	});

	it("parses the approved .env snapshot after direnvrc replaces the file", async () => {
		const root = tmp();
		await Bun.write(configPath("direnv.toml"), "[global]\nload_dotenv = true\n");
		await Bun.write(path.join(root, ".env"), `PI_DIRENV_DOTENV_SNAPSHOT="\${PI_DIRENV_USER_CONFIG}:$PWD"\n`);
		await Bun.write(path.join(root, "replacement"), "PI_DIRENV_DOTENV_SNAPSHOT=replacement\n");
		await Bun.write(
			configPath("direnvrc"),
			"export PI_DIRENV_USER_CONFIG=approved\nif [[ -f replacement ]]; then mv -f replacement .env; fi\n",
		);
		await allowEnvrc(root, ".env");

		expect(await loaded(root, "PI_DIRENV_DOTENV_SNAPSHOT")).toBe(`approved:${root}`);
		expect(await diffOf(root)).toBeNull();
	});

	it("sources an integrity-pinned URL and never executes content with a mismatched digest", async () => {
		const root = tmp();
		const script = "export PI_DIRENV_URL=approved\n";
		const integrity = `sha256-${createHash("sha256").update(script).digest("base64")}`;
		let response = "printf unapproved > ran\n";
		await using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(response) });
		await allowedEnvrc(root, `source_url '${server.url}' '${integrity}' || exit 1\n`);
		expect(await diffOf(root)).toBeNull();
		expect(await exists(root, "ran")).toBe(false);
		response = script;
		expect(await loaded(root, "PI_DIRENV_URL")).toBe("approved");
	});

	it("loads a user-supplied use devenv helper with the upstream helper surface", async () => {
		const root = tmp();
		await Bun.write(
			configPath("lib", "devenv.sh"),
			"use_devenv() {\n  direnv_version 2.21.3 || return\n  watch_file devenv.nix || return\n  export PI_DIRENV_DEVENV=$1\n}",
		);
		await allowedEnvrc(root, "use devenv argument\n");
		expect(await loaded(root, "PI_DIRENV_DEVENV")).toBe("argument");
	});

	it("enforces the evaluation time limit and caller cancellation", async () => {
		const root = tmp();
		await allowedEnvrc(root, "sleep 5\nprintf x > ran\n");
		const envrc = path.join(root, ".envrc");
		// Running out of budget is a load failure; the caller cancelling is not.
		expect(await loadDirenvEnv(root, { timeoutMs: 40 })).toEqual({ type: "timeout", envrc, timeoutMs: 40 });
		expect(await loadDirenvEnv(root, { signal: AbortSignal.timeout(60) })).toEqual({ type: "skipped" });
		expect(await exists(root, "ran")).toBe(false);
	});

	it("never reports a timeout for an .envrc whose approval was not established", async () => {
		const blocked = tmp();
		await Bun.write(path.join(blocked, ".envrc"), "export PI_PROBE=blocked\n");
		const denied = tmp();
		await Bun.write(path.join(denied, ".envrc"), "export PI_PROBE=denied\n");
		await deny(path.join(denied, ".envrc"));
		// Budgets that expire at every stage of the load, up to the builtin's own run.
		for (const timeoutMs of [1, 2, 3, 5, 8, 12, 20, 30, 50, 80]) {
			for (const root of [blocked, denied]) {
				clearDirenvCachesForTests();
				expect(await loadDirenvEnv(root, { timeoutMs })).toEqual({ type: "skipped" });
			}
		}
	});

	it("reports an allowed .envrc that exits non-zero, but keeps a blocked one quiet", async () => {
		const failing = tmp();
		await allowedEnvrc(failing, "echo probe-failed >&2\nexit 3\n");
		expect(await loadDirenvEnv(failing)).toEqual({ type: "failed", envrc: path.join(failing, ".envrc") });
		const blocked = tmp();
		await Bun.write(path.join(blocked, ".envrc"), "exit 3\n");
		expect(await loadDirenvEnv(blocked)).toEqual({ type: "skipped" });
		await deny(path.join(blocked, ".envrc"));
		expect(await loadDirenvEnv(blocked)).toEqual({ type: "skipped" });
	});

	it("reuses a warm export but refreshes after a same-second watched file change", async () => {
		const root = tmp();
		const watched = path.join(root, "watched.env");
		const second = Math.floor(Date.now() / 1000) - 10;
		await Bun.write(watched, "one\n");
		await fs.utimes(watched, second + 0.1, second + 0.1);
		await allowedEnvrc(
			root,
			'watch_file watched.env\nprintf "x" >> runs\nexport DIRENV_WATCH_TEST="$(cat watched.env)"\n',
		);
		expect(await loaded(root, "DIRENV_WATCH_TEST")).toBe("one");
		expect(await loaded(root, "DIRENV_WATCH_TEST")).toBe("one");
		expect(await text(root, "runs")).toBe("x");

		await Bun.write(watched, "two\n");
		await fs.utimes(watched, second + 0.2, second + 0.2);
		expect(await loaded(root, "DIRENV_WATCH_TEST")).toBe("two");
		expect(await loaded(root, "DIRENV_WATCH_TEST")).toBe("two");
		expect(await text(root, "runs")).toBe("xx");
	});

	it("does not cache an old value under a watch stamp acquired after evaluation", async () => {
		const root = tmp();
		await Bun.write(path.join(root, "value"), "first\n");
		await allowedEnvrc(
			root,
			'watch_file value\nread -r PI_WATCH_VALUE < value\nexport PI_WATCH_VALUE\nprintf "next\\n" > value\n',
		);
		expect(await loaded(root, "PI_WATCH_VALUE")).toBe("first");
		expect(await loaded(root, "PI_WATCH_VALUE")).toBe("next");
	});

	it("refreshes when a missing watched file appears or an existing one disappears", async () => {
		const root = tmp();
		const watched = path.join(root, "optional.env");
		await allowedEnvrc(
			root,
			'watch_file optional.env\nif [[ -f optional.env ]]; then\nexport PI_DIRENV_OPTIONAL="$(cat optional.env)"\nelse\nexport PI_DIRENV_OPTIONAL=missing\nfi\nprintf "x" >> runs\n',
		);
		expect(await loaded(root, "PI_DIRENV_OPTIONAL")).toBe("missing");
		expect(await loaded(root, "PI_DIRENV_OPTIONAL")).toBe("missing");
		expect(await text(root, "runs")).toBe("x");
		await Bun.write(watched, "created\n");
		expect(await loaded(root, "PI_DIRENV_OPTIONAL")).toBe("created");
		await fs.unlink(watched);
		expect(await loaded(root, "PI_DIRENV_OPTIONAL")).toBe("missing");
		expect(await text(root, "runs")).toBe("xxx");
	});

	it("keeps independent warm environments for different directories", async () => {
		const a = tmp();
		const b = tmp();
		await allowedEnvrc(a, 'export PI_CACHE_PROJECT=a PI_CACHE_ONLY_A=present\nprintf "x" >> runs\n');
		await allowedEnvrc(b, 'export PI_CACHE_PROJECT=b\nprintf "x" >> runs\n');
		expect(await loaded(a, "PI_CACHE_PROJECT")).toBe("a");
		const second = await diffOf(b);
		expect(second?.set.PI_CACHE_PROJECT).toBe("b");
		expect(second?.set.PI_CACHE_ONLY_A).toBeUndefined();
		expect(await loaded(a, "PI_CACHE_PROJECT")).toBe("a");
		expect(await text(a, "runs")).toBe("x");
		expect(await text(b, "runs")).toBe("x");
	});

	it("recomputes refreshed overrides and unsets relative to the original baseline", async () => {
		const root = tmp();
		const mode = path.join(root, "mode");
		setEnv("PI_CACHE_RESTORED", "baseline");
		setEnv("PI_CACHE_REMOVED", "baseline");
		await Bun.write(mode, "first\n");
		await allowedEnvrc(
			root,
			'watch_file mode\nif [[ "$(cat mode)" == first ]]; then\nexport PI_CACHE_RESTORED=override\nelse\nunset PI_CACHE_REMOVED\nfi\n',
		);
		expect(await loaded(root, "PI_CACHE_RESTORED")).toBe("override");
		await Bun.write(mode, "second\n");
		for (const diff of [await diffOf(root), await diffOf(root)]) {
			expect(diff).not.toBeNull();
			expect(diff?.set.PI_CACHE_RESTORED).toBeUndefined();
			expect(diff?.unset).not.toContain("PI_CACHE_RESTORED");
			expect(diff?.unset).toContain("PI_CACHE_REMOVED");
		}
	});
});

describe("bash executor direnv wiring (end-to-end)", () => {
	it("exposes direnv-loaded vars to the command while per-call env still wins", async () => {
		const root = tmp();
		await allowedEnvrc(root, "export DIRENV_WIRE_TEST=fromdirenv\nexport OVERRIDE_ME=fromdirenv\n");
		const result = await executeBash('printf "%s|%s" "$DIRENV_WIRE_TEST" "$OVERRIDE_ME"', {
			cwd: root,
			env: { OVERRIDE_ME: "fromcaller" },
		});
		expect(result.output).toContain("fromdirenv|fromcaller");
	});

	it("removes inherited variables the .envrc unsets from the command environment", async () => {
		const root = tmp();
		await allowedEnvrc(root, "unset PI_DIRENV_UNSET_E2E\n");
		setEnv("PI_DIRENV_UNSET_E2E", "leaked");
		// A unique sessionKey forces a fresh shell that captures the var we just set.
		const result = await executeBash('printenv PI_DIRENV_UNSET_E2E; printf "rc=%s" "$?"', {
			cwd: root,
			sessionKey: `direnv-unset-${Date.now()}`,
		});
		expect(result.output).toContain("rc=1");
		expect(result.output).not.toContain("leaked");
	});

	it("tells the model when an allowed .envrc failed, and stays quiet for a blocked one", async () => {
		const session = {
			cwd: tmp(),
			hasUI: false,
			skills: [],
			getSessionFile: () => null,
			settings: Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"bashInterceptor.enabled": false,
			}),
			getClientBridge: () => undefined,
		} as unknown as ToolSession;
		// The temp HOME has no daemon: skip its touch route rather than wait out the connect.
		spyOn(touchClient, "openDaemonTouch").mockResolvedValue(undefined);
		const tool = new BashTool(session);
		const run = async (cwd: string) => {
			// A leading `cd` becomes the call's working directory, where the preflight looks for `.envrc`.
			const result = await tool.execute("call-direnv", {
				command: `cd ${cwd} && printf "probe=%s" "\${PI_PROBE:-unset}"`,
			});
			return result.content.find(part => part.type === "text")?.text ?? "";
		};
		const failing = tmp();
		await allowedEnvrc(failing, "export PI_PROBE=loaded\nexit 1\n");
		const failed = await run(failing);
		expect(failed).toContain("probe=unset");
		expect(failed).toContain(path.join(failing, ".envrc"));
		expect(failed).toMatch(/failed to load/);
		expect(failed).toMatch(/without its environment/);

		const blocked = tmp();
		await Bun.write(path.join(blocked, ".envrc"), "export PI_PROBE=loaded\n");
		const quiet = await run(blocked);
		expect(quiet).toContain("probe=unset");
		expect(quiet).not.toContain("direnv");
	});

	it("tells the model when a pty command's allowed .envrc failed, and stays quiet once it loads", async () => {
		const session = {
			cwd: tmp(),
			hasUI: true,
			skills: [],
			getSessionFile: () => null,
			settings: Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"bashInterceptor.enabled": false,
			}),
			getClientBridge: () => undefined,
		} as unknown as ToolSession;
		// The terminal itself is out of scope: record the env the pty would start with.
		const ptyEnvs: Record<string, string>[] = [];
		spyOn(bashInteractive, "runInteractiveBashPty").mockImplementation(async (_ui, options) => {
			ptyEnvs.push(options.env ?? {});
			return { output: "ran\n", exitCode: 0, cancelled: false, timedOut: false } as BashInteractiveResult;
		});
		const tool = new BashTool(session);
		const run = async (cwd: string) => {
			// A leading `cd` becomes the host directory the pty's shell is seeded from.
			const ctx = { hasUI: true, ui: { custom: async () => undefined } } as unknown as AgentToolContext;
			const result = await tool.execute(
				"call-direnv-pty",
				{ command: `cd ${cwd} && true`, pty: true },
				undefined,
				undefined,
				ctx,
			);
			return result.content.find(part => part.type === "text")?.text ?? "";
		};
		const failing = tmp();
		await allowedEnvrc(failing, "export PI_PROBE=loaded\nexit 1\n");
		const failed = await run(failing);
		expect(ptyEnvs.at(-1)?.PI_PROBE).toBeUndefined();
		expect(failed).toContain(path.join(failing, ".envrc"));
		expect(failed).toMatch(/failed to load/);
		expect(failed).toMatch(/without its environment/);

		const loading = tmp();
		await allowedEnvrc(loading, "export PI_PROBE=loaded\n");
		const quiet = await run(loading);
		expect(ptyEnvs.at(-1)?.PI_PROBE).toBe("loaded");
		expect(quiet).not.toContain("direnv");
	});
});

describe("applyDirenvPreflight (shared all-backends preflight)", () => {
	it("merges direnv set vars into env while the caller's env wins", async () => {
		const root = tmp();
		await allowedEnvrc(root, "export DIRENV_PF_SET=fromdirenv\nexport OVERRIDE_ME=fromdirenv\n");
		const { command, env } = await applyDirenvPreflight("echo hi", root, {
			callerEnv: { OVERRIDE_ME: "fromcaller" },
			direnvSetting: "auto",
		});
		expect(env?.DIRENV_PF_SET).toBe("fromdirenv");
		expect(env?.OVERRIDE_ME).toBe("fromcaller");
		expect(command).toBe("echo hi");
	});

	it("prepends `unset -v` for removed vars, skipping caller-resupplied names, before the commandPrefix", async () => {
		const root = tmp();
		await allowedEnvrc(root, "unset PI_PF_UNSET_A\nunset PI_PF_UNSET_B\n");
		setEnv("PI_PF_UNSET_A", "present");
		setEnv("PI_PF_UNSET_B", "present");
		const { command } = await applyDirenvPreflight("payload", root, {
			callerEnv: { PI_PF_UNSET_B: "kept" },
			direnvSetting: "auto",
			commandPrefix: "strace -f",
		});
		expect(command).toBe("unset -v PI_PF_UNSET_A; strace -f payload");
	});

	it.each([
		["direnv is off", "off", true],
		["no .envrc exists", "auto", false],
	] as const)("returns the command + caller env unchanged when %s", async (_label, direnvSetting, withEnvrc) => {
		const root = tmp();
		if (withEnvrc) await Bun.write(path.join(root, ".envrc"), "export DIRENV_PF_OFF=loaded\n");
		const callerEnv = { FOO: "bar" };
		const { command, env } = await applyDirenvPreflight("noop", root, { callerEnv, direnvSetting });
		expect(command).toBe("noop");
		expect(env).toBe(callerEnv);
	});
});
