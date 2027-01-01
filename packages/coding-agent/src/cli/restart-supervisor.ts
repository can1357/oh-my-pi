import type * as Postmortem from "@oh-my-pi/pi-utils/postmortem";
import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";
import { OSC_7577_TOKEN_ENV } from "../utils/program-resume-token";

// The child is started from the physical binary, but /restart must still follow
// a launcher path that has since been repointed to a new build.
const SUPERVISED_ARG = "__omp_supervised";
export const OMP_RESTART_LAUNCHER_ENV = "OMP_RESTART_LAUNCHER";
let launcherArgv0: string | undefined;
let capturedRestartLauncher: string | undefined;

/**
 * Variables Bun sets so the child opens the supervisor's IPC pipe. Only this
 * process owns that channel: a program the bash tool starts would read them,
 * open the inherited pipe, and report `process.connected`.
 */
const IPC_CHANNEL_ENV = ["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"] as const;

interface Launch {
	cmd: string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
}

interface Restart extends Launch {
	type: "restart";
}

/**
 * Attach the CLI to its supervisor, remove the private argv suffix before
 * parsing, and drop the IPC channel variables so no child inherits them.
 */
export function attachRestartSupervisor(): boolean {
	const index = process.argv.length - 2;
	if (!process.connected || index < 2 || process.argv[index] !== SUPERVISED_ARG) return false;
	const launcher = process.argv[index + 1];
	process.argv.length = index;
	launcherArgv0 = launcher;
	process.once("disconnect", () => {
		const postmortem: typeof Postmortem = require("@oh-my-pi/pi-utils/postmortem.js");
		void postmortem.quit(1);
	});
	process.channel?.unref();
	unsetEnv(IPC_CHANNEL_ENV);
	return true;
}

/** Original invocation name, even when the interactive CLI is a supervised child. */
export function restartLauncherArgv0(): string {
	return launcherArgv0 ?? process.argv0;
}

/**
 * Capture an explicit restart launcher path (e.g. a Termux wrapper script) into
 * memory and remove it from `process.env` so child shells, tools, and nested
 * checkouts never inherit it.
 */
export function captureRestartLauncher(): void {
	const raw = process.env[OMP_RESTART_LAUNCHER_ENV]?.trim();
	if (raw) {
		capturedRestartLauncher = raw;
	}
	unsetEnv([OMP_RESTART_LAUNCHER_ENV]);
}

/** Explicit restart launcher path supplied by a wrapper script, if any. */
export function restartLauncherPath(): string | undefined {
	const raw = capturedRestartLauncher ?? process.env[OMP_RESTART_LAUNCHER_ENV]?.trim();
	return raw || undefined;
}

/** Test-only reset for {@link captureRestartLauncher}. */
export function resetRestartLauncherForTests(): void {
	capturedRestartLauncher = undefined;
}

/** Hand the resume command to the supervisor before the interactive runtime exits. */
export function requestSupervisedRestart(cmd: string[], resumeToken: string | undefined): Promise<void> | undefined {
	if (launcherArgv0 === undefined) return undefined;
	if (!process.send || !process.connected) throw new Error("Restart launcher disconnected");
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	const request: Restart = { type: "restart", cmd, cwd: process.cwd(), env };
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	process.send(request, error => (error ? reject(error) : resolve()));
	return promise;
}

/** Own the terminal command's lifetime without loading the interactive runtime. */
export async function superviseRestarts(cmd: string[], resumeToken: string | undefined): Promise<number> {
	const launcher = process.argv0;
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	let launch: Launch = { cmd, env };
	for (;;) {
		let replacement: Restart | undefined;
		const closed = Promise.withResolvers<void>();
		const child = Bun.spawn([...launch.cmd, SUPERVISED_ARG, launcher], {
			cwd: launch.cwd,
			env: launch.env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			ipc(message: Restart) {
				if (message?.type === "restart") replacement = message;
			},
			onDisconnect: () => closed.resolve(),
		});
		const status = await child.exited;
		// Bun may report process exit before delivering the last IPC message.
		await closed.promise;
		if (status !== 0 || !replacement) return status;
		launch = replacement;
	}
}
