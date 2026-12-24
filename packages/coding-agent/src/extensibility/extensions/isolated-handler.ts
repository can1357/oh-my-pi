/**
 * Session side of `pi.onIsolated`: runs a `tool_call` handler module in its own process.
 *
 * An in-process handler that blocks (a synchronous read of a terminal or pipe, an endless loop)
 * holds the thread its timeout is scheduled on, so the timeout never fires. A handler in another
 * process leaves that timer running, and killing the process ends whatever it was blocked in. A
 * worker thread would not do: a read of the terminal outlives the terminated worker and keeps
 * taking the user's keystrokes.
 */
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { killProcessGroup } from "../../eval/kernel-base";
import { shouldDetachKernel } from "../../eval/py/spawn-options";
import {
	createWorkerHandle,
	createWorkerSubprocess,
	resolveWorkerSpawnCmd,
	type SpawnedSubprocess,
	type WorkerHandle,
	workerEnvFromParent,
} from "../../subprocess/worker-client";
import { isThenable } from "../../utils/ipc";
import {
	ISOLATED_HANDLER_WORKER_ARG,
	type IsolatedHandlerRequest,
	type IsolatedHandlerResponse,
} from "./isolated-handler-protocol";
import type { ToolCallEvent, ToolCallEventResult } from "./types";

type PendingCall = PromiseWithResolvers<ToolCallEventResult | undefined>;

/** One handler process and the calls it has not answered. */
export class IsolatedHandlerProcess {
	readonly #module: string;
	readonly #pending = new Map<number, PendingCall>();
	readonly #proc: SpawnedSubprocess<IsolatedHandlerResponse>["proc"];
	readonly #worker: WorkerHandle<IsolatedHandlerRequest, IsolatedHandlerResponse>;
	#nextId = 0;
	#retired = false;
	#killed = false;

	constructor(module: string) {
		this.#module = module;
		const spawned = createWorkerSubprocess<IsolatedHandlerResponse>({
			spawnCommand: resolveWorkerSpawnCmd(ISOLATED_HANDLER_WORKER_ARG),
			env: workerEnvFromParent(),
			exitLabel: `isolated handler ${module}`,
			// Without the terminal, a handler cannot take keystrokes from the composer while it waits.
			detached: shouldDetachKernel(process.platform),
			reportCleanExit: true,
		});
		this.#proc = spawned.proc;
		this.#worker = createWorkerHandle<IsolatedHandlerRequest, IsolatedHandlerResponse>(spawned, request => {
			// A synchronous throw (an event that cannot be serialized) fails this call. An async one means
			// the pipe broke, and the exit reports that.
			const sent: unknown = spawned.proc.send(request);
			if (isThenable(sent)) sent.then(undefined, () => {});
		});
		this.#worker.onMessage(response => {
			const call = this.#pending.get(response.id);
			if (!call) return;
			this.#pending.delete(response.id);
			if (response.ok) call.resolve(response.result);
			else call.reject(new Error(response.error));
			if (this.#retired && this.#pending.size === 0) this.#kill();
		});
		this.#worker.onError(error => {
			// `error` quotes what the handler wrote to stderr: for the log, not for the model.
			logger.warn("Isolated extension handler process stopped", { module, error: error.message });
			this.#stop("the handler process exited; its output is in the omp log");
		});
	}

	/** Run the handler for `event`. Aborting `signal` kills the process, whatever it is blocked in. */
	async call(event: ToolCallEvent, cwd: string, signal: AbortSignal): Promise<ToolCallEventResult | undefined> {
		signal.throwIfAborted();
		const id = this.#nextId++;
		const call: PendingCall = Promise.withResolvers();
		this.#pending.set(id, call);
		// Calls that share the process fail too: their handlers may already have run, so they are not
		// sent again.
		const onAbort = () => this.#stop("the handler process was stopped while another call was blocked");
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			this.#worker.send({ id, module: this.#module, event, cwd });
			return await call.promise;
		} finally {
			this.#pending.delete(id);
			signal.removeEventListener("abort", onAbort);
		}
	}

	/** Stop once the calls already sent are answered; new calls get a new process. */
	retire(): void {
		this.#retired = true;
		if (processes.get(this.#module) === this) processes.delete(this.#module);
		if (this.#pending.size === 0) this.#kill();
	}

	#stop(reason: string): void {
		if (processes.get(this.#module) === this) processes.delete(this.#module);
		this.#kill();
		for (const call of this.#pending.values()) call.reject(new Error(reason));
		this.#pending.clear();
	}

	#kill(): void {
		// Once only: after that the group is gone and its id may be reused.
		if (this.#killed) return;
		this.#killed = true;
		// The process leads its own group, which holds the commands its handler started, even after it exits.
		killProcessGroup(this.#proc.pid, "SIGKILL");
		void this.#worker.terminate();
	}
}

/** Live handler processes by module path, shared by every session on this thread. */
const processes = new Map<string, IsolatedHandlerProcess>();

/** The process that runs `module`'s handler, started if there is none. */
export function isolatedHandlerProcess(module: string): IsolatedHandlerProcess {
	let handlerProcess = processes.get(module);
	if (!handlerProcess) {
		handlerProcess = new IsolatedHandlerProcess(module);
		processes.set(module, handlerProcess);
	}
	return handlerProcess;
}

/** `omp --smoke-test` probe: this build can start a handler process, import a module and get its answer. */
export async function smokeTestIsolatedHandler(): Promise<void> {
	const dir = TempDir.createSync("omp-isolated-handler-smoke-");
	const module = path.join(dir.path(), "gate.ts");
	await Bun.write(module, 'export default event => ({ block: true, reason: "smoke " + event.toolName });\n');
	const handlerProcess = isolatedHandlerProcess(module);
	// A referenced timer, unlike `AbortSignal.timeout`: the idle child does not keep this process alive.
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), 30_000);
	try {
		const event: ToolCallEvent = { type: "tool_call", toolName: "probe", toolCallId: "smoke", input: {} };
		const result = await handlerProcess.call(event, dir.path(), deadline.signal);
		if (result?.reason !== "smoke probe") throw new Error(`Isolated handler smoke: got ${JSON.stringify(result)}`);
	} finally {
		clearTimeout(timer);
		handlerProcess.retire();
		dir.removeSync();
	}
}
