/**
 * Appends to session files off the thread that reads keys, one at a time and in the order they were
 * recorded. {@link SessionAppendQueue.settleSync} finishes appends before it returns, also
 * from `process.on("exit")`, where no worker can answer through the event loop.
 */
import * as fs from "node:fs";
import { MessageChannel, type MessagePort, receiveMessageOnPort } from "node:worker_threads";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_APPEND_WORKER_ARG } from "../cli/worker-selectors";
import {
	type AppendTarget,
	appendToTarget,
	finishAppend,
	heldFile,
	isSameFile,
	openAppendTarget,
} from "./session-append";

/** States of a job's shared cell. Whoever moves it out of `Queued` performs the append. */
export const enum AppendState {
	Queued = 0,
	Running = 1,
	Done = 2,
	TakenBack = 3,
	/** The worker ended in the middle of it. */
	Lost = 4,
}

/**
 * The memory a job shares with the worker: its state, and what the worker says about the file right before
 * it writes, so that this thread can finish the append when the worker ends in the middle of it.
 */
export class AppendCell {
	readonly state: Int32Array;
	readonly #size: BigInt64Array;

	constructor(readonly buffer: SharedArrayBuffer = new SharedArrayBuffer(16)) {
		this.state = new Int32Array(buffer, 0, 2);
		this.#size = new BigInt64Array(buffer, 8, 1);
	}

	/** The worker is about to write to `fd`, whose file has `size` bytes. */
	announceWrite(fd: number, size: number): void {
		Atomics.store(this.state, 1, fd);
		// Never 0, which says that nothing was announced.
		Atomics.store(this.#size, 0, BigInt(size) + 1n);
	}

	/** What {@link announceWrite} said; undefined while the worker has written nothing. */
	announced(): { fd: number; size: number } | undefined {
		const size = Atomics.load(this.#size, 0);
		return size === 0n ? undefined : { fd: Atomics.load(this.state, 1), size: Number(size - 1n) };
	}
}

export interface AppendRequest {
	readonly id: number;
	readonly cell: SharedArrayBuffer;
	readonly target: AppendTarget;
	readonly line: string;
}

/** `target` is the worker's copy after the step; `error` says why nothing was appended. */
export interface AppendReply {
	readonly id: number;
	readonly target: AppendTarget;
	readonly appended: boolean;
	readonly error?: { message: string; code?: string };
}

/** What a writer hands over with a line. Both callbacks run on the queue's thread, exactly once. */
export interface AppendOwner {
	readonly target: AppendTarget;
	/** The file's publish path when the writer opened it, which writers of the same file share until it is moved. */
	readonly publishPath: string;
	/** Right before the append, wherever it runs; a throw fails it. */
	starting(): void;
	/** `appended` is false without an error when the file was deleted. */
	finished(appended: boolean, error: Error | undefined): void;
}

interface AppendJob {
	readonly id: number;
	readonly owner: AppendOwner;
	readonly line: string;
	readonly cell: AppendCell;
	readonly settled: PromiseWithResolvers<void>;
}

export class SessionAppendQueue {
	/** Jobs not finished, oldest first. Jobs of one file never overtake each other. */
	#jobs: AppendJob[] = [];
	/** The job the worker was given. */
	#posted: AppendJob | undefined;
	#nextId = 0;
	#worker: Worker | undefined;
	#port: MessagePort | undefined;

	push(owner: AppendOwner, line: string): void {
		this.#jobs.push({
			id: this.#nextId++,
			owner,
			line,
			cell: new AppendCell(),
			settled: Promise.withResolvers<void>(),
		});
		this.#postNext();
	}

	/** Resolves once every append queued so far whose owner `matches` has finished; undefined when none is queued. */
	settled(matches: (owner: AppendOwner) => boolean): Promise<void> | undefined {
		return this.#jobs.findLast(({ owner }) => matches(owner))?.settled.promise;
	}

	get idle(): boolean {
		return this.#jobs.length === 0;
	}

	/**
	 * Finish every queued append whose owner `matches`, or every one, before returning, and the ones queued
	 * earlier for the same file: a later writer's line must not overtake an earlier one's.
	 */
	settleSync(matches: (owner: AppendOwner) => boolean = () => true): void {
		for (;;) {
			const matched = this.#jobs.find(({ owner }) => matches(owner));
			if (!matched) return;
			const { target } = matched.owner;
			const held = matched === this.#jobs[0] ? undefined : heldFile(target);
			const job =
				this.#jobs.find(({ owner }) => owner.target === target || isSameFile(held, heldFile(owner.target))) ??
				matched;
			if (
				job !== this.#posted ||
				Atomics.compareExchange(job.cell.state, 0, AppendState.Queued, AppendState.TakenBack) === AppendState.Queued
			) {
				this.#runHere(job);
				continue;
			}
			const { state } = job.cell;
			// The worker is in the middle of it; its write cannot be stopped, and a second one would double the entry.
			// Without a time limit, as a disk can be slow: a worker that ends says so.
			while (Atomics.load(state, 0) === AppendState.Running) Atomics.wait(state, 0, AppendState.Running);
			if (Atomics.load(state, 0) === AppendState.Lost) {
				this.#forgetWorker();
				this.#recover(job);
				continue;
			}
			// The reply was posted before the state changed. The event loop may have taken it off the port already.
			while (this.#posted === job) {
				const received = this.#port && receiveMessageOnPort(this.#port);
				if (!received) {
					this.#finish(job, false, new Error("The session append worker sent no result"));
					break;
				}
				this.#receive(received.message);
			}
		}
	}

	#runHere(job: AppendJob): void {
		let appended = false;
		let error: Error | undefined;
		try {
			// A posted job already ran it.
			if (job !== this.#posted) job.owner.starting();
			appended = appendToTarget(job.owner.target, job.line);
		} catch (caught) {
			error = toError(caught);
		}
		this.#finish(job, appended, error);
	}

	/** Finish `job`, whose worker ended while it ran, from what the file holds now. */
	#recover(job: AppendJob): void {
		const { target } = job.owner;
		const before = job.cell.announced();
		let appended = false;
		let error: Error | undefined;
		try {
			// The worker may have opened the file anew, which closed the descriptor known here.
			if (before && before.fd !== target.fd)
				Object.assign(target, { fd: before.fd, held: undefined, named: undefined });
			job.owner.starting();
			appended = before ? finishAppend(target, job.line, before.size) : appendToTarget(target, job.line);
		} catch (caught) {
			error = toError(caught);
		}
		this.#finish(job, appended, error);
	}

	#postNext(): void {
		while (!this.#posted) {
			const job = this.#jobs[0];
			if (!job) {
				this.#worker?.unref();
				return;
			}
			let port: MessagePort;
			try {
				port = this.#openPort();
			} catch (error) {
				// The OS refused the thread: append here, blocking, rather than lose the line.
				logger.warn("Could not start the session append worker", { error: String(error) });
				this.#runHere(job);
				continue;
			}
			try {
				job.owner.starting();
			} catch (error) {
				this.#finish(job, false, toError(error));
				continue;
			}
			this.#posted = job;
			const request: AppendRequest = {
				id: job.id,
				cell: job.cell.buffer,
				target: job.owner.target,
				line: job.line,
			};
			port.postMessage(request);
			// Someone may await the append with nothing else keeping the process alive.
			this.#worker?.ref();
		}
	}

	#receive = (reply: AppendReply): void => {
		const job = this.#posted;
		if (job?.id !== reply.id) return;
		Object.assign(job.owner.target, reply.target);
		const { error } = reply;
		this.#finish(job, reply.appended, error && Object.assign(new Error(error.message), { code: error.code }));
	};

	/** Take the job off the queue first: its owner may settle, or drop, the file's other appends. */
	#finish(job: AppendJob, appended: boolean, error: Error | undefined): void {
		this.#jobs.splice(this.#jobs.indexOf(job), 1);
		if (this.#posted === job) this.#posted = undefined;
		try {
			job.owner.finished(appended, error);
		} finally {
			job.settled.resolve();
			this.#postNext();
		}
	}

	/** Forget the appends still waiting for `target`: the whole journal is about to be written. True if there were any. */
	drop(target: AppendTarget): boolean {
		const dropped = this.#jobs.filter(job => job !== this.#posted && job.owner.target === target);
		if (dropped.length === 0) return false;
		this.#jobs = this.#jobs.filter(job => !dropped.includes(job));
		for (const job of dropped) job.settled.resolve();
		return true;
	}

	#forgetWorker(): void {
		this.#port?.close();
		this.#worker = undefined;
		this.#port = undefined;
	}

	#openPort(): MessagePort {
		if (this.#port) return this.#port;
		const worker = spawnSessionAppendWorker();
		const { port1, port2 } = new MessageChannel();
		this.#worker = worker;
		this.#port = port1;
		port1.on("message", this.#receive);
		port1.unref();
		const stopped = (message: string): void => {
			if (this.#worker !== worker) return;
			this.#forgetWorker();
			logger.warn("Session append worker stopped", { error: message });
			const job = this.#posted;
			if (!job) return;
			// Append it here, blocking, rather than lose it; one that had started may be in the file in part or whole.
			if (
				Atomics.compareExchange(job.cell.state, 0, AppendState.Queued, AppendState.TakenBack) === AppendState.Queued
			) {
				this.#runHere(job);
			} else this.#recover(job);
		};
		worker.addEventListener("error", (event: ErrorEvent) => {
			event.preventDefault();
			stopped(event.message);
		});
		worker.addEventListener("close", () => stopped("it exited"));
		worker.postMessage(port2, [port2]);
		return port1;
	}
}

/** Bundle probe: the worker appends one line to a file in a private directory. */
export async function smokeTestSessionAppendWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-session-append-");
	const target = openAppendTarget(temp.join("session.jsonl"), "a");
	const done = Promise.withResolvers<void>();
	const timer = setTimeout(() => done.reject(new Error("session append worker did not answer")), 30_000);
	const { port1, port2 } = new MessageChannel();
	const worker = spawnSessionAppendWorker();
	try {
		worker.addEventListener("error", (event: ErrorEvent) => done.reject(new Error(event.message)));
		port1.on("message", (reply: AppendReply) => {
			if (reply.appended) done.resolve();
			else done.reject(new Error(reply.error?.message ?? "session append worker appended nothing"));
		});
		worker.postMessage(port2, [port2]);
		const request: AppendRequest = { id: 0, cell: new AppendCell().buffer, target, line: "{}\n" };
		port1.postMessage(request);
		await done.promise;
	} finally {
		clearTimeout(timer);
		port1.close();
		worker.terminate();
		fs.closeSync(target.fd);
	}
}

function spawnSessionAppendWorker(): Worker {
	const host = workerHostEntry();
	return host
		? new Worker(host, { type: "module", argv: [SESSION_APPEND_WORKER_ARG] })
		: new Worker(new URL("./session-append-worker.ts", import.meta.url).href, { type: "module" });
}
