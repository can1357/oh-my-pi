import { afterEach, beforeEach, expect, vi } from "bun:test";
import { type ConfigCommandArgs, runConfigCommand } from "@oh-my-pi/pi-coding-agent/cli/config-cli";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./settings-test-state";

/**
 * Points the agent dir at a fresh temp dir for each test, then puts back the profile and dirs state it found; returns
 * the temp dir's path getter. `setAgentDir` drops the active profile and both profile variables and replaces the
 * pre-profile agent dir, and the env alone cannot rebuild them, so the teardown restores a snapshot instead. Each test
 * also runs with `PI_CONFIG_FILES` unset, so a shell's overlay cannot override the settings `config get`/`list` report.
 */
export function useTempAgentDir(prefix: string): () => string {
	let dir: TempDir | undefined;
	let restoreDirs: (() => void) | undefined;
	let configFiles: string | undefined;
	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		configFiles = process.env.PI_CONFIG_FILES;
		restoreEnvValue("PI_CONFIG_FILES", undefined);
		resetSettingsForTest();
		dir = TempDir.createSync(prefix);
		setAgentDir(dir.path());
	});
	afterEach(async () => {
		try {
			vi.restoreAllMocks();
			AgentStorage.close();
			resetSettingsForTest();
		} finally {
			restoreDirs?.();
			restoreEnvValue("PI_CONFIG_FILES", configFiles);
			await dir?.remove().catch(() => {});
			dir = undefined;
		}
	});
	return () => dir!.path();
}

/** Runs one `config` command, returning its ANSI-stripped console.log lines and direct stdout writes. */
export async function runConfig(command: ConfigCommandArgs): Promise<string> {
	let out = "";
	const log = vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
		out += `${String(line ?? "")}\n`;
	});
	const write = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		...rest: unknown[]
	) => {
		out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		const done = rest.find(argument => typeof argument === "function") as
			| ((error?: Error | null) => void)
			| undefined;
		done?.(null);
		return true;
	}) as typeof process.stdout.write);
	try {
		await runConfigCommand(command);
	} finally {
		log.mockRestore();
		write.mockRestore();
	}
	return Bun.stripANSI(out);
}

/** Runs a `config` command with `--json` and parses its output. */
export async function runConfigJson<T = Record<string, unknown>>(command: ConfigCommandArgs): Promise<T> {
	return JSON.parse(await runConfig({ ...command, flags: { ...command.flags, json: true } })) as T;
}

/** Expects a `config` command to exit with status 1, optionally printing `message` to stderr. */
export async function expectConfigExit(command: ConfigCommandArgs, message?: string): Promise<void> {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const exit = vi.spyOn(process, "exit").mockImplementation((() => {
		throw new Error("process.exit");
	}) as typeof process.exit);
	await expect(runConfig(command)).rejects.toThrow("process.exit");
	expect(exit).toHaveBeenCalledWith(1);
	if (message) expect(error).toHaveBeenCalledWith(expect.stringContaining(message));
}
