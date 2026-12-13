/**
 * Local launch bridge for PowerShell commands running through an ACP terminal.
 *
 * ACP terminal requests must not carry the scoped child environment: it can
 * contain session secrets. When the client explicitly shares this Windows
 * filesystem, the environment travels only through an owner-private local
 * descriptor; the terminal receives an omp re-entry argv containing just that
 * descriptor path. The hidden entry reads the descriptor locally and starts
 * the real PowerShell child with that exact environment.
 */
import { Process } from "@oh-my-pi/pi-natives";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { isPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import type { ClientBridgeCapabilities } from "../session/client-bridge";
import { resolveCliEntryCmd } from "../subprocess/worker-client";
import { writeFileAtomically } from "../utils/atomic-file";
import type { PowerShellLaunch } from "./powershell-executor";

/** Hidden argv selector re-entering the CLI as the local PowerShell launcher. */
export const POWERSHELL_ACP_LAUNCH_ARG = "__omp_worker_powershell_acp_launch";

const DESCRIPTOR_PROTOCOL_VERSION = 1;
const DESCRIPTOR_FILENAME = "launch.json";

/** Serialized local invocation contract shared only through the filesystem. */
export interface PowerShellAcpLaunchDescriptor {
	protocolVersion: 1;
	argv: string[];
	cwd?: string;
	env: Record<string, string>;
}

/**
 * ACP-facing launch whose argv starts this build's hidden local launcher.
 *
 * `env` is deliberately empty: the wrapper's environment is whatever the ACP
 * client terminal already has, while the scoped PowerShell environment stays
 * inside {@link descriptorPath}. Ownership of the input `PowerShellLaunch` is
 * unchanged; this object owns only the descriptor directory.
 */
export interface PowerShellAcpLaunch extends PowerShellLaunch {
	readonly descriptorPath: string;
}

function invalidDescriptor(reason: string): never {
	throw new Error(`Invalid PowerShell ACP launch descriptor: ${reason}`);
}

function validProcessString(value: string): boolean {
	return !value.includes("\0");
}

function validateDescriptor(value: unknown): PowerShellAcpLaunchDescriptor {
	if (typeof value !== "object" || value === null || Array.isArray(value)) invalidDescriptor("root must be an object");
	const record = value as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== "protocolVersion" && key !== "argv" && key !== "cwd" && key !== "env") {
			invalidDescriptor("unexpected field");
		}
	}
	if (record.protocolVersion !== DESCRIPTOR_PROTOCOL_VERSION) invalidDescriptor("unsupported protocol version");
	if (!Array.isArray(record.argv) || record.argv.length === 0) invalidDescriptor("argv must be a non-empty array");
	for (const [index, arg] of record.argv.entries()) {
		if (typeof arg !== "string" || !validProcessString(arg)) invalidDescriptor(`argv[${index}] must be a string`);
	}
	const argv = record.argv as string[];
	if (!isPowerShell(argv[0]!)) invalidDescriptor("argv[0] must name a PowerShell executable");

	let cwd: string | undefined;
	if (Object.hasOwn(record, "cwd")) {
		if (typeof record.cwd !== "string" || record.cwd.length === 0 || !validProcessString(record.cwd)) {
			invalidDescriptor("cwd must be a non-empty string");
		}
		cwd = record.cwd;
	}

	if (typeof record.env !== "object" || record.env === null || Array.isArray(record.env)) {
		invalidDescriptor("env must be an object");
	}
	const env: [string, string][] = [];
	const foldedNames = new Set<string>();
	for (const [name, envValue] of Object.entries(record.env)) {
		if (name.length === 0 || name.includes("=") || !validProcessString(name))
			invalidDescriptor("env name is invalid");
		if (typeof envValue !== "string" || !validProcessString(envValue))
			invalidDescriptor(`env ${name} must be a string`);
		const folded = process.platform === "win32" ? name.toUpperCase() : name;
		if (foldedNames.has(folded)) invalidDescriptor("env names must be unique");
		foldedNames.add(folded);
		env.push([name, envValue]);
	}
	return { protocolVersion: 1, argv, ...(cwd === undefined ? {} : { cwd }), env: Object.fromEntries(env) };
}

/** Read and validate one local launch descriptor. Values are never echoed into errors. */
export async function readPowerShellAcpLaunchDescriptor(
	descriptorPath: string,
): Promise<PowerShellAcpLaunchDescriptor> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await Bun.file(descriptorPath).text());
	} catch (error) {
		throw new Error("Invalid PowerShell ACP launch descriptor: unreadable or malformed JSON", { cause: error });
	}
	return validateDescriptor(parsed);
}

/**
 * Prepare `launch` for execution through a same-filesystem ACP terminal.
 *
 * The complete scoped environment in `launch.env` is serialized unchanged into
 * an owner-private file. The returned argv contains only the omp re-entry and
 * descriptor path, so `executePowerShellAcpTerminal` can send it over ACP
 * without forwarding scoped env or secrets.
 */
export async function preparePowerShellAcpLaunch(
	launch: PowerShellLaunch,
	capabilities: ClientBridgeCapabilities,
): Promise<PowerShellAcpLaunch> {
	if (process.platform !== "win32") {
		throw new Error("PowerShell ACP launches are supported only on Windows");
	}
	if (capabilities.sharedWindowsFilesystem !== true) {
		throw new Error("The ACP client did not opt in to sharing the agent's Windows filesystem");
	}
	if (launch.argv.length === 0 || launch.argv[0]!.length === 0) {
		throw new Error("A PowerShell launch must contain an executable at argv[0]");
	}

	const tempDir = await TempDir.create("omp-powershell-acp-launch-");
	const descriptorPath = tempDir.join(DESCRIPTOR_FILENAME);
	const descriptor: PowerShellAcpLaunchDescriptor = {
		protocolVersion: 1,
		argv: [...launch.argv],
		...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
		env: { ...launch.env },
	};
	try {
		validateDescriptor(descriptor);
		await writeFileAtomically(descriptorPath, JSON.stringify(descriptor));
	} catch (error) {
		await tempDir.remove().catch(() => {});
		throw error;
	}

	let disposed = false;
	const disposeSync = (): void => {
		if (disposed) return;
		disposed = true;
		tempDir.removeSync();
	};
	const cancelCleanup = postmortem.register(
		`powershell-acp-launch-${process.pid}-${crypto.randomUUID()}`,
		() => {
			disposeSync();
		},
		{ exitOnly: true },
	);
	const dispose = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		cancelCleanup();
		await tempDir.remove();
	};

	return {
		argv: [...resolveCliEntryCmd(), POWERSHELL_ACP_LAUNCH_ARG, descriptorPath],
		cwd: launch.cwd,
		env: {},
		metadataPath: launch.metadataPath,
		descriptorPath,
		dispose,
		[Symbol.asyncDispose]: dispose,
	};
}

function writeLaunchError(message: string): void {
	process.stderr.write(`omp: ${message}\n`);
}

/**
 * Hidden CLI entry for the ACP-facing wrapper: read one descriptor, run exactly
 * the child it names with the descriptor environment, inherit the terminal's
 * stdin/stdout/stderr, and return the child status as this process's status.
 */
export async function runPowerShellAcpLaunch(args: readonly string[]): Promise<number> {
	if (process.platform !== "win32") {
		writeLaunchError("PowerShell ACP launches are supported only on Windows");
		return 2;
	}
	if (args.length !== 1 || args[0]!.length === 0) {
		writeLaunchError(`usage: ${POWERSHELL_ACP_LAUNCH_ARG} <launch-descriptor>`);
		return 2;
	}

	let descriptor: PowerShellAcpLaunchDescriptor;
	try {
		descriptor = await readPowerShellAcpLaunchDescriptor(args[0]!);
	} catch (error) {
		writeLaunchError(error instanceof Error ? error.message : String(error));
		return 2;
	}

	// This entry installs CLI-wide postmortem signal handlers before dispatch.
	// A terminal interrupt must end the PowerShell child first and report the
	// signal-derived shell status, not kill the wrapper mid-wait and orphan it.
	let signalStatus: number | undefined;
	let child: Bun.Subprocess | undefined;
	const terminate = (status: number): void => {
		signalStatus ??= status;
		if (!child) return;
		const root = Process.fromPid(child.pid);
		if (root) {
			root.killTree();
			return;
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
	};
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeAllListeners(signal);
	process.on("SIGINT", () => terminate(130));
	process.on("SIGTERM", () => terminate(143));
	process.on("SIGHUP", () => terminate(129));

	try {
		child = Bun.spawn(descriptor.argv, {
			cwd: descriptor.cwd,
			env: descriptor.env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
		});
	} catch (error) {
		writeLaunchError(error instanceof Error ? error.message : String(error));
		return 1;
	}
	if (signalStatus !== undefined) terminate(signalStatus);

	const rawExitCode = await child.exited;
	return signalStatus ?? (typeof rawExitCode === "number" ? rawExitCode : 1);
}
