import * as os from "node:os";
import { errorMessage, logger, Serial } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../daemon/build";
import { daemonClient } from "../daemon/client";
import {
	decodeMessage,
	encodeMessage,
	FrameDecoder,
	FrameWriter,
	SPEECH_INFO_METHOD,
	SPEECH_KEEP_METHOD,
	SPEECH_MODULE_KIND,
	SPEECH_MODULE_VERSION,
	type SpeechFlavor,
	speechUnitKey,
	speechUnitParams,
} from "../daemon/modules/speech-frames";
import {
	compareDaemonBuilds,
	type DaemonClient,
	type DaemonTunnel,
	GLOBAL_SCOPE,
	type OpenRequest,
	type UnitSnapshot,
} from "../daemon/protocol";
import { ModelDownloadActivity, type ModelLoadProgressEvent } from "../downloads/model-downloads";
import { tinyWorkerEnv } from "../tiny/title-client";
import { resolveWorkerSpawnCmd } from "./worker-client";

/**
 * Client-side plumbing for the warm model workers (speech-to-text and
 * text-to-speech). The worker process lives in the omp daemon's `speech`
 * module, keyed on the tiny-model device/dtype env and shared by every
 * session; this host opens (find-or-start) that unit, attaches a tunnel, and
 * speaks the binary frame protocol over it. It owns pending-request
 * bookkeeping, progress fan-out, model downloads, and teardown; each client
 * keeps its own request kinds, streaming, and message semantics.
 */

/** Outcome of a {@link ModelWorkerHost.downloadModel} request. */
export interface ModelDownloadResult {
	ok: boolean;
	error?: string;
}

export interface ModelDownloadOptions<Progress> {
	signal?: AbortSignal;
	onProgress?: (event: Progress) => void;
}

/** Pending model download, owned and settled by the host. */
export interface ModelDownloadRequest<Key extends string> {
	kind: "download";
	modelKey: Key;
	resolve: (result: ModelDownloadResult) => void;
}

/** Pending readiness probe, owned and settled by the host. */
export interface PingRequest {
	kind: "ping";
	resolve: () => void;
	reject: (error: Error) => void;
}

/** Worker messages left for the client once the host consumed progress/pong/downloaded. */
export type ModelWorkerMessage<Outbound> = Exclude<Outbound, { type: "log" | "progress" | "pong" | "downloaded" }>;

/** Ordered sender bound to one tunnel; messages sent before it connects are delivered once it does. */
export interface ModelWorkerSender<Inbound> {
	/** `isLive` gates a queued send: the frame is skipped when the request was aborted or settled while waiting. */
	send(message: Inbound, isLive?: () => boolean): void;
}

export interface ModelWorkerHostOptions<Outbound, Request> {
	/** Log/error prefix and unit flavor. */
	name: SpeechFlavor;
	/** The daemon connection came back after a restart and the worker tunnel was lost with it; lets the client re-warm. */
	onWorkerLost?: () => void;
	/** Hidden CLI selector that boots the worker (`STT_WORKER_ARG` / `TTS_WORKER_ARG`). */
	workerArg: string;
	/** Display label for a model key in the download registry. */
	modelLabel: (modelKey: string) => string;
	handleMessage: (message: ModelWorkerMessage<Outbound>) => void;
	/** Settle a client request when the host is torn down (`terminated`) or the worker connection fails. */
	failRequest: (request: Request, error: Error, terminated: boolean) => void;
	/** Whether work tracked outside the pending map (live streams) is active. */
	hasStreams?: () => boolean;
	/** Fail work tracked outside the pending map when the worker connection goes away. */
	failStreams?: (error: Error) => void;
	/** Smoke test: a unit of its own (`:smoke` key) that the daemon stops as soon as the lease is released. */
	smoke?: boolean;
}

interface Connection {
	daemon: DaemonClient;
	tunnel: DaemonTunnel;
	lease: string | undefined;
	unitId: string;
	/** Speech module version the daemon advertises; below {@link SPEECH_MODULE_VERSION} the keep/info protocol is absent. */
	capability: number;
	/** Whether the unit is kept loaded, as this connection last saw or set it. */
	kept: boolean;
	writer: FrameWriter;
	/** Sends and keep-policy alignment run in call order on this connection. */
	serial: Serial;
}

/** How often a host holding the process alive rechecks whether any work is still in flight. */
const KEEP_ALIVE_CHECK_MS = 250;

/** Any request tracked in {@link ModelWorkerHost.pending}: the client's own kinds plus host-owned ones. */
export type HostRequest<Key extends string, Request> = Request | ModelDownloadRequest<Key> | PingRequest;

/**
 * A quiet request is background work whose failure is nobody's download error, and which never keeps the process
 * alive: the host reports no progress error for it and does not hold the process for it.
 */
function isQuiet(request: object): boolean {
	return "quiet" in request && request.quiet === true;
}

export class ModelWorkerHost<
	Key extends string,
	Inbound extends { type: string; id: string },
	Outbound extends { type: string; id?: string; event?: Progress },
	Request extends { kind: string; modelKey: Key; quiet?: boolean },
	Progress extends ModelLoadProgressEvent & { modelKey: Key },
> {
	/** In-flight correlated requests by id. */
	readonly pending = new Map<string, HostRequest<Key, Request>>();
	#connection: Promise<Connection> | null = null;
	/** Unit key the current connection was opened under. */
	#connectionKey: string | undefined;
	/** The keep choice of the session using this host (`stt.keepLoaded`), set explicitly by the client. */
	#keepLoaded: boolean | undefined;
	/** The last unit this host opened, its key, and the daemon connection it talks to: a policy change reaches it without a tunnel. */
	#lastUnit: { daemon: DaemonClient; unitId: string; key: string } | undefined;
	/** The daemon client whose reconnect this host watches; survives worker-tunnel teardown until the host terminates. */
	#daemonWatched: DaemonClient | undefined;
	#daemonReconnectOff: (() => void) | undefined;
	/** Bumped on every connect/teardown; stale tunnel callbacks compare against it. */
	#generation = 0;
	/** Generations whose pending open still owes an unkeep when it lands (rollover, or termination with keep disabled). */
	#releaseKeepGenerations = new Set<number>();
	#progressListeners = new Set<(event: Progress) => void>();
	#downloads: ModelDownloadActivity;
	#nextRequestId = 0;
	#options: ModelWorkerHostOptions<Outbound, Request>;
	/** Ref'd while requests or streams are in flight; the tunnel itself never holds the process. */
	#keepAlive: NodeJS.Timeout | undefined;

	constructor(options: ModelWorkerHostOptions<Outbound, Request>) {
		this.#options = options;
		this.#downloads = new ModelDownloadActivity(options.modelLabel);
	}

	nextId(): string {
		return String(++this.#nextRequestId);
	}

	onProgress(listener: (event: Progress) => void): () => void {
		this.#progressListeners.add(listener);
		return () => this.#progressListeners.delete(listener);
	}

	emitProgress(event: Progress, error?: string): void {
		this.#downloads.observe(event, error);
		for (const listener of this.#progressListeners) listener(event);
	}

	/**
	 * Sender over the shared worker for the current device/dtype. Reuses the open
	 * tunnel unless the env changed while idle, in which case the old lease is
	 * dropped and the matching unit is opened.
	 */
	ensureWorker(): ModelWorkerSender<Inbound> {
		const connection = this.#connect();
		return {
			send: (message, isLive = () => true) => {
				this.#holdWhileBusy();
				void connection.then(
					open => {
						void open.serial
							.run(async () => {
								if (!isLive()) return;
								await this.#alignKeep(open);
								if (!isLive()) return;
								open.writer.write(encodeMessage(message));
							})
							.catch(error => {
								logger.debug(`${this.#options.name}: worker send failed`, { error: errorMessage(error) });
							});
					},
					() => {
						// Connection failure already settled every request.
					},
				);
			},
		};
	}

	/** Set the keep choice (`stt.keepLoaded`) of the session using this host; used by the next open and alignment. */
	setKeepLoaded(keepLoaded: boolean): void {
		this.#keepLoaded = keepLoaded;
	}

	/**
	 * Apply the current keep choice now: to the open connection, or after a lost tunnel to the unit this host last
	 * opened through the daemon control connection (when that daemon still runs it). Sessions call this when the
	 * setting changes or their connection comes back.
	 */
	syncKeepLoaded(): void {
		void this.#syncKeepPolicy();
	}

	/** Speech module version the connected daemon advertises (below {@link SPEECH_MODULE_VERSION}: old protocol). */
	async speechModuleVersion(): Promise<number> {
		return this.#speechVersion(await daemonClient());
	}

	async #syncKeepPolicy(): Promise<void> {
		const keepLoaded = this.#keepLoaded;
		if (keepLoaded === undefined) return;
		const connection = this.#connection;
		if (connection) {
			try {
				const open = await connection;
				await open.serial.run(() => this.#alignKeep(open));
				return;
			} catch {
				// The open rejected (e.g. attach failed after recording #lastUnit): fall through to the last unit.
			}
		}
		const last = this.#lastUnit;
		const latest = this.#keepLoaded;
		// Without a tunnel this host holds no lease on the unit; unkeep only when nobody else leases it either.
		if (last && latest !== undefined) await this.#callKeep(last.daemon, last.unitId, latest, latest ? undefined : 0);
	}

	/** Register a pending request. */
	addPending(id: string, request: HostRequest<Key, Request>): void {
		this.pending.set(id, request);
	}

	deletePending(id: string): void {
		this.pending.delete(id);
	}

	/**
	 * Send one correlated request and await its settlement. An abort
	 * unregisters it and settles it through `onAbort`.
	 */
	async request<T>(
		signal: AbortSignal | undefined,
		message: (id: string) => Inbound,
		pending: (resolve: (value: T) => void, reject: (error: Error) => void) => HostRequest<Key, Request>,
		onAbort: (resolve: (value: T) => void, reject: (error: Error) => void) => void,
	): Promise<T> {
		if (signal?.aborted) {
			const { promise, resolve, reject } = Promise.withResolvers<T>();
			onAbort(resolve, reject);
			return promise;
		}
		const worker = this.ensureWorker();
		const id = this.nextId();
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		this.addPending(id, pending(resolve, reject));
		const abort = (): void => {
			if (!this.pending.has(id)) return;
			this.deletePending(id);
			onAbort(resolve, reject);
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			worker.send(message(id), () => this.pending.has(id));
			return await promise;
		} finally {
			signal?.removeEventListener("abort", abort);
			this.deletePending(id);
		}
	}

	/** Round-trip a `ping` through the daemon to the worker; rejects after `timeoutMs`. */
	async ping(timeoutMs: number): Promise<void> {
		const timeout = AbortSignal.timeout(timeoutMs);
		await this.request<void>(
			timeout,
			// Every model worker's Inbound union carries `ping`; the generic cannot prove it.
			id => ({ type: "ping", id }) as unknown as Inbound,
			(resolve, reject) => ({ kind: "ping", resolve: () => resolve(), reject }),
			(_resolve, reject) => reject(new Error(`${this.#options.name} worker did not pong within ${timeoutMs}ms`)),
		);
	}

	async downloadModel(modelKey: Key, options: ModelDownloadOptions<Progress> = {}): Promise<ModelDownloadResult> {
		if (options.signal?.aborted) return { ok: false };
		const unsubscribe = options.onProgress ? this.onProgress(options.onProgress) : undefined;
		try {
			return await this.request<ModelDownloadResult>(
				options.signal,
				// Every model worker's Inbound union carries this `download` request; the generic cannot prove it.
				id => ({ type: "download", id, modelKey }) as unknown as Inbound,
				resolve => ({ kind: "download", modelKey, resolve }),
				resolve => resolve({ ok: false }),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.debug(`${this.#options.name}: local model download failed`, { modelKey, error: message });
			return { ok: false, error: message };
		} finally {
			unsubscribe?.();
		}
	}

	/** Close the tunnel and drop the lease; the shared worker stays warm for its idle window unless keep was disabled. */
	async terminate(options: { releaseKeep?: boolean } = {}): Promise<void> {
		const connection = this.#connection;
		const superseded = this.#generation;
		const unkeep = options.releaseKeep === true || this.#keepLoaded === false;
		const last = this.#lastUnit;
		this.#connection = null;
		this.#connectionKey = undefined;
		this.#lastUnit = undefined;
		this.#generation++;
		// An open still in flight when keep was disabled (or on rollover) must unkeep its unit when it lands;
		// an ordinary exit with keep still enabled leaves the worker persisted.
		if (connection && unkeep) this.#releaseKeepGenerations.add(superseded);
		this.#unwatchDaemon();
		this.#failAll(new Error(`${this.#options.name} worker terminated`), true);
		if (!connection) {
			if (unkeep && last) await this.#callKeep(last.daemon, last.unitId, false, 0);
			return;
		}
		try {
			const open = await connection;
			if (options.releaseKeep) await this.#unkeepReplacedUnit(open);
			await this.#dispose(open);
		} catch {
			// Never connected, or the daemon is already gone.
		}
	}

	#watchDaemonReconnect(daemon: DaemonClient): void {
		if (this.#daemonWatched === daemon) return;
		this.#daemonReconnectOff?.();
		this.#daemonWatched = daemon;
		this.#daemonReconnectOff = daemon.onReconnect(() => {
			// The daemon is back (a shutdown stops the speech worker before closing the control connection, so the
			// tunnel may already be gone): drop whatever connection this host had, bring the keep choice in line,
			// and let the listening session warm again.
			this.#lost(new Error(`${this.#options.name} worker lost: daemon restarted`));
			this.syncKeepLoaded();
			this.#options.onWorkerLost?.();
		});
	}

	#unwatchDaemon(): void {
		this.#daemonReconnectOff?.();
		this.#daemonReconnectOff = undefined;
		this.#daemonWatched = undefined;
	}

	/** Whether work that holds the process is in flight: a stream, or a request that is not quiet. */
	#busy(): boolean {
		if (this.#options.hasStreams?.()) return true;
		for (const request of this.pending.values()) if (!isQuiet(request)) return true;
		return false;
	}

	/** Keep the process alive until every request and stream in flight settled. */
	#holdWhileBusy(): void {
		if (this.#keepAlive || !this.#busy()) return;
		this.#keepAlive = setInterval(() => {
			if (this.#busy()) return;
			clearInterval(this.#keepAlive);
			this.#keepAlive = undefined;
		}, KEEP_ALIVE_CHECK_MS);
	}

	/**
	 * A device/dtype replacement abandons this unit key: release this host's keep before dropping its lease so
	 * an idle old worker gets its normal deadline instead of staying pinned forever. `maxLeases` counts this
	 * host's own lease (still held until `#dispose`), so the daemon leaves the worker alone when another client
	 * has leased it by the time the call arrives.
	 */
	async #unkeepReplacedUnit(open: Connection): Promise<void> {
		if (open.capability < SPEECH_MODULE_VERSION) return;
		// Drain any in-flight keep alignment on this connection first: it may have made the unit persistent.
		await open.serial.run(async () => {
			if (!open.kept) return;
			if (await this.#callKeep(open.daemon, open.unitId, false, open.lease ? 1 : 0)) open.kept = false;
		});
	}

	async #dispose(open: Connection): Promise<void> {
		open.writer.close();
		open.tunnel.close();
		if (open.lease) await open.daemon.release(open.lease);
	}

	#connect(): Promise<Connection> {
		const env = tinyWorkerEnv();
		const baseKey = speechUnitKey(this.#options.name, env);
		const key = this.#options.smoke ? `${baseKey}:smoke` : baseKey;
		if (this.#connection) {
			if (this.#connectionKey === key || this.pending.size > 0 || this.#options.hasStreams?.()) {
				return this.#connection;
			}
			// Device/dtype changed while idle: release the old unit and open the matching one.
			void this.terminate({ releaseKeep: true });
		}
		const generation = ++this.#generation;
		const connection = this.#open(key, env, generation);
		this.#connection = connection;
		this.#connectionKey = key;
		connection.catch(error => {
			this.#releaseKeepGenerations.delete(generation);
			if (generation !== this.#generation) return;
			const failure = error instanceof Error ? error : new Error(String(error));
			logger.warn(`${this.#options.name}: worker unavailable`, { error: failure.message });
			this.#lost(failure);
		});
		return connection;
	}

	#speechVersion(daemon: DaemonClient): number {
		return daemon.welcome.caps[SPEECH_MODULE_KIND] ?? 0;
	}

	async #open(key: string, env: Record<string, string>, generation: number): Promise<Connection> {
		const daemon = await daemonClient();
		if (generation !== this.#generation) {
			throw new Error(`${this.#options.name} worker connection superseded`);
		}
		this.#watchDaemonReconnect(daemon);
		const capability = this.#speechVersion(daemon);
		const replaceIf = await this.#shouldReplace(daemon, key, capability);
		const keepLoaded = this.#keepLoaded ?? false;
		const { unit, lease } = await daemon.open({
			kind: SPEECH_MODULE_KIND,
			scope: GLOBAL_SCOPE,
			key,
			label: `${this.#options.name} worker`,
			params: speechUnitParams(
				resolveWorkerSpawnCmd(this.#options.workerArg),
				env,
				os.homedir(),
				keepLoaded,
				daemonBuildId(),
			),
			policy: this.#options.smoke ? { idleMs: 0 } : undefined,
			replaceIf,
		});
		if (generation !== this.#generation) {
			// A rollover superseded this pending open before it had a Connection to unkeep; apply the same
			// conditional cleanup once its unit lands, before releasing this open's lease.
			await this.#unkeepSupersededOpen(generation, daemon, unit, lease, capability);
			if (lease) void daemon.release(lease).catch(() => {});
			throw new Error(`${this.#options.name} worker connection superseded`);
		}
		// Remember the unit before attaching: if attach fails, a later keep change (or daemon reconnect) can still
		// unpin a unit this host opened but never tunneled to. A retained unit from a failed attach under another
		// key has no connection left to trigger rollover teardown, so unkeep it when moving to this key.
		const previous = this.#lastUnit;
		this.#lastUnit = { daemon, unitId: unit.id, key };
		if (previous && previous.key !== key && previous.unitId !== unit.id) {
			await this.#callKeep(previous.daemon, previous.unitId, false, 0);
		}
		let tunnel: DaemonTunnel;
		try {
			tunnel = await daemon.attach(unit.id);
		} catch (error) {
			// A rollover during a pending attach gets a rejected connection, so terminate() never sees a
			// Connection to unkeep; clean up a persistent unit here before releasing this open's lease.
			await this.#unkeepSupersededOpen(generation, daemon, unit, lease, capability);
			if (lease) void daemon.release(lease).catch(() => {});
			throw error;
		}
		// Pending work holds the process through #keepAlive; an idle tunnel must not.
		tunnel.unref();
		const decoder = new FrameDecoder();
		tunnel.start(
			chunk => {
				if (generation !== this.#generation) return;
				try {
					decoder.push(chunk, frame => this.#handleMessage(decodeMessage<Outbound>(frame)));
				} catch (error) {
					logger.warn(`${this.#options.name}: malformed worker frame`, {
						error: error instanceof Error ? error.message : String(error),
					});
					tunnel.close();
				}
			},
			reason => {
				if (generation !== this.#generation) return;
				this.#lost(new Error(`${this.#options.name} worker connection closed${reason ? `: ${reason}` : ""}`));
			},
		);
		const open: Connection = {
			daemon,
			tunnel,
			lease,
			unitId: unit.id,
			capability,
			kept: capability >= SPEECH_MODULE_VERSION ? unit.policy.hold === "persist" : keepLoaded,
			writer: new FrameWriter(tunnel),
			serial: new Serial(),
		};
		await this.#alignKeep(open);
		return open;
	}

	/** Conditionally unkeep a persistent unit opened by a generation a rollover already superseded. */
	async #unkeepSupersededOpen(
		generation: number,
		daemon: DaemonClient,
		unit: UnitSnapshot,
		lease: string | undefined,
		capability: number,
	): Promise<void> {
		if (
			this.#releaseKeepGenerations.delete(generation) &&
			capability >= SPEECH_MODULE_VERSION &&
			unit.policy.hold === "persist"
		) {
			await this.#callKeep(daemon, unit.id, false, lease ? 1 : 0);
		}
	}

	/**
	 * A keep-loaded client opening an idle worker spawned by an older build — already kept, or lease-held and about
	 * to become persistent — returns a conditional replacement for it: the worker runs the spawning client's code
	 * and may drop the `warm` message this build sends. The daemon rechecks the unit generation and idle state
	 * atomically, so a unit that became leased or replaced in the meantime is adopted as it is. An absent spawn
	 * build is legacy too: a pre-feature worker is replaced instead of remaining pinned without warm support.
	 * Answers undefined when the daemon speaks an older speech protocol or the worker is not stale.
	 */
	async #shouldReplace(daemon: DaemonClient, key: string, capability: number): Promise<OpenRequest["replaceIf"]> {
		if (this.#options.smoke || capability < SPEECH_MODULE_VERSION) return undefined;
		try {
			const { units } = await daemon.request({ op: "list", kind: SPEECH_MODULE_KIND });
			const existing = units.find(
				unit =>
					unit.key === key &&
					unit.scope.kind === "global" &&
					unit.state !== "exited" &&
					unit.state !== "failed" &&
					unit.state !== "stopping" &&
					unit.state !== "starting" &&
					(unit.policy.hold === "persist" || this.#keepLoaded === true) &&
					unit.leases === 0,
			);
			if (!existing) return undefined;
			const info = await daemon.call<{ build?: string }>(SPEECH_MODULE_KIND, SPEECH_INFO_METHOD, undefined, {
				unit: existing.id,
			});
			if (info.build !== undefined && compareDaemonBuilds(daemonBuildId(), info.build) <= 0) return undefined;
			return { id: existing.id, generation: existing.generation };
		} catch (error) {
			logger.debug(`${this.#options.name}: could not inspect the existing worker`, {
				error: errorMessage(error),
			});
			return undefined;
		}
	}

	/**
	 * Make the unit follow this host's `keepLoaded`: a unit found in the other state (opened earlier by a host with
	 * another choice, or by this one before the setting changed) is set with the `keep` call. A host calls it only
	 * when its own choice changed since it last looked, so hosts that disagree do not take turns.
	 */
	async #alignKeep(open: Connection): Promise<void> {
		const keepLoaded = this.#keepLoaded;
		if (keepLoaded === undefined || open.capability < SPEECH_MODULE_VERSION || keepLoaded === open.kept) return;
		const applied = await this.#callKeep(open.daemon, open.unitId, keepLoaded);
		if (applied) open.kept = keepLoaded;
	}

	/** Send the `keep` call for `unitId`; false when the daemon is too old, the unit is gone, or `maxLeases` blocked it. */
	async #callKeep(daemon: DaemonClient, unitId: string, keepLoaded: boolean, maxLeases?: number): Promise<boolean> {
		if (this.#speechVersion(daemon) < SPEECH_MODULE_VERSION) return false;
		try {
			const result = await daemon.call<{ applied?: boolean } | null>(
				SPEECH_MODULE_KIND,
				SPEECH_KEEP_METHOD,
				maxLeases === undefined ? { keepLoaded } : { keepLoaded, maxLeases },
				{ unit: unitId },
			);
			return result?.applied ?? true;
		} catch (error) {
			logger.debug(`${this.#options.name}: could not set keepLoaded on the worker`, {
				keepLoaded,
				maxLeases,
				error: errorMessage(error),
			});
			return false;
		}
	}

	/** The tunnel failed or closed under live work: settle everything and reconnect on next use. */
	#lost(error: Error): void {
		const connection = this.#connection;
		const superseded = this.#generation;
		this.#connection = null;
		this.#connectionKey = undefined;
		this.#generation++;
		// An open that retries on the successor daemon after keep was disabled must still unkeep when it lands;
		// with keep still enabled, the late open stays persisted for the reconnect warm.
		if (connection && this.#keepLoaded === false) this.#releaseKeepGenerations.add(superseded);
		this.#failAll(error, false);
		void connection?.then(open => this.#dispose(open)).catch(() => {});
	}

	#handleMessage(message: Outbound): void {
		if (message.type === "progress") {
			if (message.event) this.emitProgress(message.event);
			return;
		}
		if ((message.type === "downloaded" || message.type === "pong") && message.id !== undefined) {
			const request = this.pending.get(message.id);
			if (!request) return;
			this.deletePending(message.id);
			if (request.kind === "download") (request as ModelDownloadRequest<Key>).resolve({ ok: true });
			else if (request.kind === "ping") (request as PingRequest).resolve();
			return;
		}
		if (message.type === "log") return;
		this.#options.handleMessage(message as ModelWorkerMessage<Outbound>);
	}

	/** Emit an error progress event for and settle every pending request, then fail streams. */
	#failAll(error: Error, terminated: boolean): void {
		for (const request of this.pending.values()) {
			if (request.kind === "ping") {
				(request as PingRequest).reject(error);
				continue;
			}
			const modelRequest = request as Request | ModelDownloadRequest<Key>;
			if (!isQuiet(modelRequest)) {
				this.emitProgress({ modelKey: modelRequest.modelKey, status: "error" } as Progress, error.message);
			}
			if (modelRequest.kind === "download") {
				(modelRequest as ModelDownloadRequest<Key>).resolve(
					terminated ? { ok: false } : { ok: false, error: error.message },
				);
			} else {
				this.#options.failRequest(modelRequest as Request, error, terminated);
			}
		}
		this.pending.clear();
		this.#options.failStreams?.(error);
		this.#downloads.failAllOpen(error.message);
	}
}
