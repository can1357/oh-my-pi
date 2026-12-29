import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RpcAgentProcess } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	CommandExitError,
	type CommandHandle,
	type CommandStartOpts,
	type ConnectionOpts,
	FileNotFoundError,
	Sandbox,
	Template,
	TimeoutError,
} from "e2b";
import { RelayConnection, type RelayFrame, splitLines } from "./guest-relay";
import { fetchImageConfig } from "./oci";
import type { GuestArch, VmonConfig } from "./types";

/** Control-plane request deadline; sandbox creates may wait for placement. */
const API_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** Deadline of one file upload (the omp binary is ~100 MiB). */
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
const RELAY_READY_TIMEOUT_MS = 60_000;
const STDERR_TAIL_CHARS = 32 * 1024;
/** Run commands with POSIX `sh` instead of the SDK's login bash, which resets PATH from `/etc/profile`. */
const GUEST_SHELL = ["/bin/sh", "-c"];
const RELAY_SOURCE = path.join(import.meta.dir, "guest-relay.ts");
const RELAY_GUEST_PATH = "/opt/omp/relay.ts";

/** A background guest process started with `retainOutput: false`. */
type GuestProcess = CommandHandle<undefined>;
/** One file of a multi-file upload. */
type UploadEntry = { path: string; data: Blob };

/** Captured result from a guest command. */
export interface VmonCommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** Options applied to one captured command inside a trial VM. */
export interface VmonExecOptions {
	/** Guest process deadline in seconds; defaults to the sandbox lifetime. */
	timeoutSec?: number;
	/** Environment merged over task defaults. */
	env?: Record<string, string>;
	/** Working directory; defaults to the image's. */
	cwd?: string;
}

function quoteGuestShell(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function connectionOpts(config: VmonConfig): ConnectionOpts {
	return {
		apiKey: config.token,
		apiUrl: config.url,
		sandboxUrl: config.url,
		requestTimeoutMs: API_REQUEST_TIMEOUT_MS,
	};
}

/** A ready template for one image and VM size. */
interface TaskTemplate {
	name: string;
	workdir: string;
	env: Record<string, string>;
}

const templates = new Map<string, Promise<TaskTemplate>>();

/** Build (or reuse) the template for `image` at this size, once per process. */
function ensureTemplate(
	config: VmonConfig,
	image: string,
	cpuCount: number,
	memoryMB: number,
	log?: (line: string) => void,
): Promise<TaskTemplate> {
	const key = `${config.url}\0${image}\0${cpuCount}\0${memoryMB}`;
	let template = templates.get(key);
	if (!template) {
		template = buildTemplate(config, image, cpuCount, memoryMB, log);
		templates.set(key, template);
		template.catch(() => templates.delete(key));
	}
	return template;
}

async function buildTemplate(
	config: VmonConfig,
	image: string,
	cpuCount: number,
	memoryMB: number,
	log?: (line: string) => void,
): Promise<TaskTemplate> {
	const imageConfig = await fetchImageConfig(image, config.arch);
	const hash = new Bun.CryptoHasher("sha256")
		.update(`${image}\0${imageConfig.digest}\0${cpuCount}\0${memoryMB}`)
		.digest("hex")
		.slice(0, 12);
	const slug = image
		.slice(image.lastIndexOf("/") + 1)
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.slice(0, 40)
		.replace(/^-+|-+$/g, "");
	const name = `tb-${slug}-${hash}`;
	const connection = connectionOpts(config);
	// Tags move to a build only once it is ready.
	const ready =
		(await Template.exists(name, connection)) &&
		(await Template.getTags(name, connection)).some(tag => tag.tag === "default");
	if (!ready) {
		log?.(`build template ${name} from ${image}`);
		await Template.build(Template().fromImage(image).setUser("root").setWorkdir(imageConfig.workdir), name, {
			...connection,
			cpuCount,
			memoryMB,
		});
	}
	return { name, workdir: imageConfig.workdir, env: imageConfig.env };
}

/** Batches writes to a background command's stdin, preserving order: one `SendInput` in flight at a time. */
class StdinPipe {
	#handle: GuestProcess | null = null;
	#queue: Uint8Array[] = [];
	#flushing = false;
	readonly #onError: (error: unknown) => void;

	constructor(onError: (error: unknown) => void) {
		this.#onError = onError;
	}

	attach(handle: GuestProcess): void {
		this.#handle = handle;
		void this.#flush();
	}

	write(data: string | Uint8Array): void {
		this.#queue.push(typeof data === "string" ? Buffer.from(data) : data);
		void this.#flush();
	}

	async #flush(): Promise<void> {
		const handle = this.#handle;
		if (!handle || this.#flushing) return;
		this.#flushing = true;
		try {
			while (this.#queue.length > 0) await handle.sendStdin(Buffer.concat(this.#queue.splice(0)));
		} catch (error) {
			this.#queue = [];
			this.#onError(error);
		} finally {
			this.#flushing = false;
		}
	}
}

async function waitExitCode(handle: GuestProcess): Promise<number> {
	try {
		return (await handle.wait()).exitCode;
	} catch (error) {
		if (error instanceof CommandExitError) return error.exitCode;
		throw error;
	}
}

async function collectFiles(root: string, dir: string, guestDir: string, entries: UploadEntry[]): Promise<void> {
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const absolute = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			await collectFiles(root, absolute, guestDir, entries);
		} else if (entry.isFile()) {
			const relative = path.relative(root, absolute).split(path.sep).join("/");
			entries.push({ path: path.posix.join(guestDir, relative), data: Bun.file(absolute) });
		}
	}
}

/** The guest relay process and its host-side connections to the tunnelled host services. */
interface Tunnels {
	handle: GuestProcess;
	connections: Map<number, RelayConnection>;
}

/** One Vibemon sandbox running a Terminal-Bench task image. */
export class TrialVm {
	/** Name recorded in the sandbox metadata. */
	readonly name: string;
	/** Guest CPU architecture selecting the matching omp binary. */
	readonly arch: GuestArch;
	/** OCI image working directory. */
	readonly workdir: string;
	/** Explicit agent home because TB images commonly leave HOME unset. */
	readonly home = "/root";
	readonly #sandbox: Sandbox;
	readonly #env: Record<string, string>;
	readonly #lifetimeMs: number;
	#tunnels: Tunnels | null = null;

	private constructor(
		sandbox: Sandbox,
		name: string,
		arch: GuestArch,
		workdir: string,
		env: Record<string, string>,
		lifetimeMs: number,
	) {
		this.#sandbox = sandbox;
		this.name = name;
		this.arch = arch;
		this.workdir = workdir;
		this.#env = env;
		this.#lifetimeMs = lifetimeMs;
	}

	/** Start a sandbox from the task image's template, building the template on first use. */
	static async start(opts: {
		config: VmonConfig;
		image: string;
		name: string;
		cpus: number;
		memoryMb: number;
		timeoutSec: number;
		env: Record<string, string>;
		log?: (line: string) => void;
	}): Promise<TrialVm> {
		// Builds take 1 or an even vCPU count and an even MiB count.
		let cpuCount = Math.max(1, Math.ceil(opts.cpus));
		if (cpuCount > 1 && cpuCount % 2 === 1) cpuCount++;
		const memoryMB = Math.max(512, Math.ceil(opts.memoryMb / 2) * 2);
		const template = await ensureTemplate(opts.config, opts.image, cpuCount, memoryMB, opts.log);
		const lifetimeMs = opts.timeoutSec * 1_000;
		const sandbox = await Sandbox.create(template.name, {
			...connectionOpts(opts.config),
			timeoutMs: lifetimeMs,
			metadata: { name: opts.name },
		});
		return new TrialVm(
			sandbox,
			opts.name,
			opts.config.arch,
			template.workdir,
			{ ...template.env, ...opts.env },
			lifetimeMs,
		);
	}

	#commandOpts(
		env: Record<string, string> | undefined,
		cwd: string,
		timeoutMs: number,
	): Pick<CommandStartOpts, "shell" | "user" | "cwd" | "envs" | "timeoutMs"> {
		return {
			shell: GUEST_SHELL,
			user: "root",
			cwd,
			envs: { ...this.#env, HOME: this.home, ...env },
			timeoutMs,
		};
	}

	/** Run a captured shell command inside the guest. */
	async exec(command: string, opts: VmonExecOptions = {}): Promise<VmonCommandResult> {
		const timeoutMs = opts.timeoutSec === undefined ? this.#lifetimeMs : opts.timeoutSec * 1_000;
		try {
			const result = await this.#sandbox.commands.run(
				command,
				this.#commandOpts(opts.env, opts.cwd ?? this.workdir, timeoutMs),
			);
			return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
		} catch (error) {
			if (error instanceof CommandExitError) {
				return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
			}
			// envd kills the process at its deadline; report it the way timeout(1) does.
			if (error instanceof TimeoutError) {
				return { exitCode: 124, stdout: "", stderr: `timed out after ${timeoutMs / 1_000}s` };
			}
			throw error;
		}
	}

	/** Upload one host file, creating parent directories. */
	async copyTo(hostPath: string, guestPath: string): Promise<void> {
		const file = Bun.file(hostPath);
		if (!(await file.exists())) throw new Error(`Host file does not exist: ${hostPath}`);
		await this.#sandbox.files.write(guestPath, file, { user: "root", requestTimeoutMs: UPLOAD_TIMEOUT_MS });
	}

	/** Upload a host directory tree under `guestDir`. */
	async copyDirectory(hostDir: string, guestDir: string): Promise<void> {
		const entries: UploadEntry[] = [];
		await collectFiles(hostDir, hostDir, guestDir, entries);
		if (entries.length > 0) {
			await this.#sandbox.files.write(entries, { user: "root", requestTimeoutMs: UPLOAD_TIMEOUT_MS });
		}
	}

	/** Read one guest file, returning null when it does not exist. */
	async readFile(guestPath: string): Promise<string | null> {
		try {
			return await this.#sandbox.files.read(guestPath, { user: "root" });
		} catch (error) {
			if (error instanceof FileNotFoundError) return null;
			throw error;
		}
	}

	/**
	 * Tunnel one guest loopback port to each of `localUrls` on this host and
	 * return the guest-side URLs in the same order. `runtime` is the uploaded
	 * omp binary, which runs the relay as Bun; see `guest-relay.ts`.
	 */
	async startTunnels(localUrls: string[], runtime: string): Promise<string[]> {
		if (this.#tunnels) throw new Error(`Tunnels already attached to ${this.name}`);
		const targets = localUrls.map(localUrl => {
			const url = new URL(localUrl);
			return { url, port: Number(url.port) || (url.protocol === "https:" ? 443 : 80) };
		});
		await this.copyTo(RELAY_SOURCE, RELAY_GUEST_PATH);

		const connections = new Map<number, RelayConnection>();
		const ready = Promise.withResolvers<number[]>();
		let stderrTail = "";
		const stdin = new StdinPipe(error => {
			ready.reject(error);
			for (const connection of connections.values()) connection.end();
			connections.clear();
		});
		const send = (frame: RelayFrame): void => stdin.write(`${JSON.stringify(frame)}\n`);
		const open = (id: number, target: number): void => {
			const connection = new RelayConnection(id);
			connections.set(id, connection);
			const closed = (): void => {
				if (connections.delete(id)) send({ t: "end", id });
			};
			Bun.connect<RelayConnection>({
				hostname: targets[target].url.hostname,
				port: targets[target].port,
				data: connection,
				socket: {
					open(socket) {
						connection.attach(socket);
					},
					data(_socket, chunk) {
						send({ t: "data", id, d: chunk.toString("base64") });
					},
					drain() {
						connection.flush();
					},
					close: closed,
				},
			}).catch(closed);
		};
		const onStdout = splitLines(line => {
			const frame = JSON.parse(line) as RelayFrame;
			switch (frame.t) {
				case "ready":
					ready.resolve(frame.ports);
					break;
				case "open":
					open(frame.id, frame.target);
					break;
				case "data":
					connections.get(frame.id)?.push(Buffer.from(frame.d, "base64"));
					break;
				case "end": {
					const connection = connections.get(frame.id);
					connections.delete(frame.id);
					connection?.end();
					break;
				}
			}
		});

		const handle = await this.#sandbox.commands.run(
			`exec ${quoteGuestShell(runtime)} ${quoteGuestShell(RELAY_GUEST_PATH)} ${targets.length}`,
			{
				...this.#commandOpts({ BUN_BE_BUN: "1" }, "/", this.#lifetimeMs),
				background: true,
				stdin: true,
				retainOutput: false,
				onStdout,
				onStderr: data => {
					stderrTail = (stderrTail + data).slice(-STDERR_TAIL_CHARS);
				},
			},
		);
		stdin.attach(handle);
		this.#tunnels = { handle, connections };
		void waitExitCode(handle)
			.then(
				code => new Error(`tunnel relay exited with code ${code}: ${stderrTail.trim()}`),
				(error: unknown) => error,
			)
			.then(error => ready.reject(error));
		const timer = setTimeout(
			() => ready.reject(new Error(`tunnel relay did not start within ${RELAY_READY_TIMEOUT_MS / 1_000}s`)),
			RELAY_READY_TIMEOUT_MS,
		);
		try {
			const ports = await ready.promise;
			return targets.map(
				({ url }, index) => `${url.protocol}//127.0.0.1:${ports[index]}${url.pathname.replace(/\/+$/, "")}`,
			);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Build an RpcClient launcher backed by a streaming guest process; `env` is merged over the guest defaults. */
	rpcTransport(
		entrypoint: string,
		timeoutSec: number,
		env: Record<string, string> = {},
	): (agentArgs: string[]) => Promise<RpcAgentProcess> {
		return async agentArgs => {
			const encoder = new TextEncoder();
			let stderrTail = "";
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			let handle: GuestProcess | null = null;
			const stdout = new ReadableStream<Uint8Array>({
				start(streamController) {
					controller = streamController;
				},
				cancel() {
					void handle?.kill().catch(() => false);
				},
			});
			const stdin = new StdinPipe(error => {
				stderrTail += `\n[stdin] ${error instanceof Error ? error.message : String(error)}`;
			});
			const running = await this.#sandbox.commands.run(
				`exec ${[entrypoint, ...agentArgs].map(quoteGuestShell).join(" ")}`,
				{
					...this.#commandOpts(env, this.workdir, timeoutSec * 1_000),
					background: true,
					stdin: true,
					retainOutput: false,
					onStdout: data => controller.enqueue(encoder.encode(data)),
					onStderr: data => {
						stderrTail = (stderrTail + data).slice(-STDERR_TAIL_CHARS);
					},
				},
			);
			handle = running;
			stdin.attach(running);
			const exited = waitExitCode(running)
				.catch((error: unknown) => {
					stderrTail += `\n[transport] ${error instanceof Error ? error.message : String(error)}`;
					return 1;
				})
				.finally(() => {
					try {
						controller.close();
					} catch {
						// Already closed by a reader cancel.
					}
				});
			return {
				stdin,
				stdout,
				peekStderr: () => stderrTail,
				kill() {
					void running.kill().catch(() => false);
				},
				exited,
			};
		};
	}

	/** Kill the sandbox; safe to call more than once. */
	async rm(): Promise<void> {
		const tunnels = this.#tunnels;
		this.#tunnels = null;
		if (tunnels) {
			for (const connection of tunnels.connections.values()) connection.end();
			tunnels.connections.clear();
			await tunnels.handle.kill().catch(() => false);
		}
		await this.#sandbox.kill().catch(() => {});
	}
}
