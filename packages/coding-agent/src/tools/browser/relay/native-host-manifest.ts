import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBrowserRelayInstallRegistryFile, isCompiledBinary, isEnoent } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { resolveCliEntryCmd, resolveRestartCmd } from "../../../subprocess/worker-client";
import { writeFileAtomically } from "../../../utils/atomic-file";
import { quotePosixArgument, quotePosixArgv } from "../../../utils/shell-quote";
import { tokenizeShellSegments } from "../../shell-tokenize";
import { chromiumUserDataDirs } from "./chromium-profiles";
import { NATIVE_HOST } from "./protocol";

const CHROME_REGISTRY_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST}`;

/** Locations and executable used to install the host for this user. */
export interface RelayNativeHostOptions {
	platform?: NodeJS.Platform;
	home?: string;
	configHome?: string;
	dir?: string;
	command?: readonly string[];
	/** Environment whose {@link LAUNCHER_ENV} values the launcher exports; defaults to this process's. */
	env?: Record<string, string | undefined>;
}

/**
 * Variables that relocate omp's config root, agent dir, natives and stores. Chrome starts the launcher with the
 * desktop session's environment, not the user's shell profile, so the launcher pins the installing omp's values:
 * otherwise the host unpacks a second addon and runs panel sessions against another agent dir.
 */
const LAUNCHER_ENV = [
	"PI_CONFIG_DIR",
	"PI_NATIVES_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

type LauncherEnv = Partial<Record<(typeof LAUNCHER_ENV)[number], string>>;

function pickLauncherEnv(env: Record<string, string | undefined>): LauncherEnv {
	const picked: LauncherEnv = {};
	for (const name of LAUNCHER_ENV) {
		const value = env[name];
		if (value) picked[name] = value;
	}
	return picked;
}

/** The variables a launcher written by {@link launcherText} exports. */
function parseLauncherEnv(script: string, platform: NodeJS.Platform): LauncherEnv {
	const values: Record<string, string> = {};
	if (platform === "win32") {
		for (const [, name, value] of script.matchAll(/^set "(\w+)=(.*)"\r$/gm)) values[name] = value.replace(/%%/g, "%");
	} else {
		for (const [, name, value] of script.matchAll(/^export (\w+)=((?:'[^']*'|\\')+)$/gm)) {
			values[name] = value.replace(/'([^']*)'|\\'/g, (_, quoted: string | undefined) => quoted ?? "'");
		}
	}
	return pickLauncherEnv(values);
}

function hostDir(): string {
	return path.dirname(getBrowserRelayInstallRegistryFile());
}

function launcherPath(dir: string, platform: NodeJS.Platform): string {
	return path.join(dir, platform === "win32" ? "native-host.cmd" : "native-host");
}

/** The launcher every native host manifest names, written by `omp browser-relay install`. */
export function relayNativeHostLauncher(): string {
	return launcherPath(hostDir(), process.platform);
}

function manifestPaths(platform: NodeJS.Platform, options: RelayNativeHostOptions, dir: string): string[] {
	const file = `${NATIVE_HOST}.json`;
	if (platform === "win32") return [path.join(dir, file)];
	return chromiumUserDataDirs({
		platform,
		home: options.home,
		configHome: options.configHome,
	}).map(browser => path.join(browser.dir, "NativeMessagingHosts", file));
}

/**
 * The omp command Chrome starts. A source run names its own checkout, not the dev launcher it was started
 * through: {@link relayLauncherHeldByAnother} tells checkouts apart by this command.
 */
function nativeHostCommand(): string[] {
	return isCompiledBinary() ? resolveRestartCmd() : resolveCliEntryCmd();
}

function launcherText(platform: NodeJS.Platform, command: readonly string[], env: LauncherEnv): string {
	const argv = [...command, "browser-relay", "native-host"];
	const vars = LAUNCHER_ENV.flatMap(name => {
		const value = env[name];
		return value === undefined ? [] : [[name, value] as const];
	});
	// Chrome passes origin/window metadata to the launcher, not to the omp CLI.
	if (platform !== "win32") {
		const exports = vars.map(([name, value]) => `export ${name}=${quotePosixArgument(value)}\n`).join("");
		return `#!/bin/sh\n${exports}exec ${quotePosixArgv(argv)}\n`;
	}
	const sets = vars.map(([name, value]) => `set "${name}=${value.replace(/%/g, "%%")}"\r\n`).join("");
	const line = argv.map(arg => `"${arg.replace(/%/g, "%%")}"`).join(" ");
	return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${sets}${line}\r\nexit /b %errorlevel%\r\n`;
}

/** The omp command a launcher written by {@link launcherText} starts. */
function parseLauncherCommand(script: string, platform: NodeJS.Platform): string[] {
	const line = script.split(/\r?\n/).find(text => text.includes("native-host")) ?? "";
	const argv =
		platform === "win32"
			? Array.from(line.matchAll(/"([^"]*)"/g), match => match[1]!.replace(/%%/g, "%"))
			: (tokenizeShellSegments(line)[0]?.slice(1) ?? []);
	return argv.slice(0, argv.lastIndexOf("browser-relay"));
}

/**
 * Whether the launcher in `dir` starts another omp than `command` and that omp still exists. False without
 * a launcher, and for one whose program is gone, which any omp may repair.
 */
export async function relayLauncherHeldByAnother(
	dir: string,
	command: readonly string[] = nativeHostCommand(),
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	const script = await Bun.file(launcherPath(dir, platform))
		.text()
		.catch((error: unknown) => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
	if (script === undefined) return false;
	const held = parseLauncherCommand(script, platform);
	const same = held.length === command.length && held.every((arg, i) => path.relative(arg, command[i]!) === "");
	if (same || held.length === 0) return false;
	const present = await Promise.all(held.filter(arg => path.isAbsolute(arg)).map(arg => Bun.file(arg).exists()));
	return present.every(Boolean);
}

/**
 * Write the launcher exporting `options.env`'s {@link LAUNCHER_ENV} values. With `keepEnv`, values already in the
 * launcher survive unless `options.env` sets them: a startup refresh may run from an omp without the user's profile.
 */
async function writeLauncher(
	file: string,
	platform: NodeJS.Platform,
	options: RelayNativeHostOptions,
	{ keepEnv }: { keepEnv: boolean },
): Promise<void> {
	const prior = await Bun.file(file)
		.text()
		.catch(error => {
			if (!isEnoent(error)) throw error;
			return null;
		});
	const current = pickLauncherEnv(options.env ?? process.env);
	const env = keepEnv && prior !== null ? { ...parseLauncherEnv(prior, platform), ...current } : current;
	const script = launcherText(platform, options.command ?? nativeHostCommand(), env);
	if (prior !== script) await writeFileAtomically(file, script, 0o700);
}

/** Whether this user can start the launcher: a file it may execute and, for the POSIX shell script, read. */
export async function canRunRelayNativeHostLauncher(
	file: string,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	try {
		if (!(await fs.stat(file)).isFile()) return false;
		if (platform !== "win32") await fs.access(file, fs.constants.X_OK | fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function resolveHost(options: RelayNativeHostOptions): {
	platform: NodeJS.Platform;
	dir: string;
	launcher: string;
	targets: string[];
} {
	const platform = options.platform ?? process.platform;
	const dir = path.resolve(options.dir ?? hostDir());
	const targets = manifestPaths(platform, options, dir);
	return { platform, dir, launcher: launcherPath(dir, platform), targets };
}

/** Chrome admits a native host connection only from the extension ids listed here. */
function manifestText(launcher: string, extensionIds: readonly string[]): string {
	const manifest = {
		name: NATIVE_HOST,
		description: "omp browser native messaging host",
		path: launcher,
		type: "stdio",
		allowed_origins: [...new Set(extensionIds)].sort().map(id => `chrome-extension://${id}/`),
	};
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** A browser location whose manifest could not be written. */
export interface RelayNativeHostFailure {
	manifest: string;
	error: unknown;
}

/** The manifests {@link writeRelayNativeHost} wrote, and the browser locations it could not write. */
export interface RelayNativeHostWrite {
	manifests: string[];
	failures: RelayNativeHostFailure[];
}

/** Runs `write` for every target, so one browser's unwritable directory does not block the others. */
async function writeManifests(
	targets: readonly string[],
	write: (target: string) => Promise<void>,
): Promise<RelayNativeHostWrite> {
	const manifests: string[] = [];
	const failures: RelayNativeHostFailure[] = [];
	const written = await Promise.allSettled(targets.map(write));
	written.forEach((result, i) => {
		const manifest = targets[i];
		if (result.status === "fulfilled") manifests.push(manifest);
		else failures.push({ manifest, error: result.reason });
	});
	return { manifests, failures };
}

/**
 * Materialize the launcher and manifests admitting `extensionIds` (each install folder's path-derived id); the
 * Windows manifest must also be registered in HKCU. A location that cannot be written is reported in `failures`.
 *
 * @throws the first location's error when no manifest could be written, or the launcher's when it cannot be written.
 */
export async function writeRelayNativeHost(
	extensionIds: readonly string[],
	options: RelayNativeHostOptions = {},
): Promise<RelayNativeHostWrite> {
	const { platform, dir, launcher, targets } = resolveHost(options);
	if (targets.length === 0) return { manifests: [], failures: [] };
	await fs.mkdir(dir, { recursive: true });
	await writeLauncher(launcher, platform, options, { keepEnv: false });
	// An explicit install also repairs a current launcher Chrome can no longer run; startup refreshes leave its mode.
	if (!(await canRunRelayNativeHostLauncher(launcher, platform))) await fs.chmod(launcher, 0o700);
	const content = manifestText(launcher, extensionIds);
	const written = await writeManifests(targets, async target => {
		await fs.mkdir(path.dirname(target), { recursive: true });
		await writeFileAtomically(target, content);
	});
	if (written.manifests.length === 0) throw written.failures[0].error;
	return written;
}

/**
 * Install the native host manifest admitting `extensionIds` where the user's Chromium browsers look for it; returns
 * the browser locations it could not write. Throws when no location could be written or HKCU rejects the manifest.
 */
export async function registerRelayNativeHost(extensionIds: readonly string[]): Promise<RelayNativeHostFailure[]> {
	const {
		manifests: [manifest],
		failures,
	} = await writeRelayNativeHost(extensionIds);
	if (process.platform !== "win32" || !manifest) return failures;
	const result = await $`reg.exe add ${CHROME_REGISTRY_KEY} /ve /t REG_SZ /d ${manifest} /f`.quiet().nothrow();
	if (result.exitCode !== 0) {
		throw new Error(`Could not register the omp native messaging host: ${result.stderr.toString().trim()}`);
	}
	return failures;
}

/**
 * After an omp update or a new install folder: repoint an installed launcher and widen the manifests that already
 * exist to `extensionIds`, without creating registrations for browsers that had none. Returns the manifests it could
 * not update; throws when the launcher cannot be written.
 */
export async function refreshRelayNativeHost(
	extensionIds: readonly string[],
	options: RelayNativeHostOptions = {},
): Promise<RelayNativeHostFailure[]> {
	const { platform, launcher, targets } = resolveHost(options);
	if (!(await Bun.file(launcher).exists())) return [];
	await writeLauncher(launcher, platform, options, { keepEnv: true });
	const content = manifestText(launcher, extensionIds);
	const { failures } = await writeManifests(targets, async target => {
		const prior = await Bun.file(target)
			.text()
			.catch((error: unknown) => {
				if (isEnoent(error)) return null;
				throw error;
			});
		if (prior !== null && prior !== content) await writeFileAtomically(target, content);
	});
	return failures;
}
