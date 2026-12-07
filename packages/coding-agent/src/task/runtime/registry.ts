/**
 * Task-runtime registry.
 *
 * Core owns `"omp"`; extensions register `"external"` runtimes through
 * `pi.registerTaskRuntime`. Each extension runtime owns one registry, exposed
 * on its session's `ToolSession`, so runtimes are visible only to the session
 * whose extensions registered them. Registrations never replace another
 * owner's id: the second registration fails instead of silently routing work
 * to a different executable.
 */
import {
	NATIVE_TASK_RUNTIME_CAPABILITIES,
	OMP_TASK_RUNTIME_ID,
	type TaskRuntime,
	type TaskRuntimeCapabilities,
	TaskRuntimeError,
	type TaskRuntimeHandle,
} from "./types";

const RUNTIME_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const RESERVED_RUNTIME_IDS: ReadonlySet<string> = new Set([OMP_TASK_RUNTIME_ID]);
const CORE_OWNER = "<core>";

/** The native runtime marker. Its `spawn` is unreachable: native agents stay on the in-process executor. */
const NATIVE_RUNTIME: TaskRuntime = Object.freeze({
	id: OMP_TASK_RUNTIME_ID,
	label: "OMP native",
	kind: "native",
	capabilities: NATIVE_TASK_RUNTIME_CAPABILITIES,
	spawn(): Promise<TaskRuntimeHandle> {
		return Promise.reject(
			new TaskRuntimeError(
				"unsupported",
				'The native "omp" runtime is executed by the in-process executor; it cannot be spawned through the runtime registry.',
			),
		);
	},
});

interface RegisteredRuntime {
	readonly id: string;
	readonly runtime: TaskRuntime;
	readonly owner: string;
	/** Registration generation, bumped whenever the owner replaces or re-enables the runtime. */
	readonly generation: number;
	/** False while the owning extension is still suspended. */
	active: boolean;
	/** Aborted when the runtime is unloaded or its extension is suspended. */
	lifetime: AbortController;
}

/** One exact registry row, including the lifetime its holders observe. */
export type TaskRuntimeCheckpointEntry = RegisteredRuntime;

/** A restorable registry snapshot; rows are the live objects, not copies. */
export interface TaskRuntimeCheckpoint {
	readonly entries: readonly TaskRuntimeCheckpointEntry[];
}

/** One immutable view of a live registration. */
export interface TaskRuntimeLiveBinding {
	readonly runtime: TaskRuntime;
	readonly owner: string;
	readonly generation: number;
	readonly signal: AbortSignal;
}

/** Validate the static shape of a runtime before it can be selected. */
function assertRuntimeShape(runtime: TaskRuntime): void {
	if (typeof runtime !== "object" || runtime === null) {
		throw new TypeError("registerTaskRuntime: runtime must be an object");
	}
	if (typeof runtime.id !== "string" || !RUNTIME_ID_PATTERN.test(runtime.id)) {
		throw new TypeError(
			'registerTaskRuntime: id must be lowercase letters/digits/".", "_" or "-", starting with a letter (max 64 chars)',
		);
	}
	if (typeof runtime.label !== "string" || runtime.label.trim().length === 0) {
		throw new TypeError(`registerTaskRuntime: runtime "${runtime.id}" must have a non-empty label`);
	}
	if (runtime.kind !== "native" && runtime.kind !== "external") {
		throw new TypeError(`registerTaskRuntime: runtime "${runtime.id}" must declare kind "native" or "external"`);
	}
	if (typeof runtime.spawn !== "function") {
		throw new TypeError(`registerTaskRuntime: runtime "${runtime.id}" must implement spawn()`);
	}
	if (typeof runtime.capabilities !== "object" || runtime.capabilities === null) {
		throw new TypeError(`registerTaskRuntime: runtime "${runtime.id}" must declare capabilities`);
	}
	assertCapabilities(runtime.id, runtime.capabilities);
}

function assertCapabilities(id: string, capabilities: TaskRuntimeCapabilities): void {
	const booleanFlags = [
		"streamingProgress",
		"toolActivity",
		"cancellation",
		"nativeRevival",
		"focusableSession",
		"speculativeLaunch",
	] as const;
	for (const flag of booleanFlags) {
		if (typeof capabilities[flag] !== "boolean") {
			throw new TypeError(`registerTaskRuntime: runtime "${id}" capability ${flag} must be a boolean`);
		}
	}
	if (capabilities.promptOwnership !== "omp" && capabilities.promptOwnership !== "remote") {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability promptOwnership is invalid`);
	}
	if (!["omp-registry", "runtime-selector", "none"].includes(capabilities.modelSelection)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability modelSelection is invalid`);
	}
	if (!["mid-turn", "cancel-and-prompt", "queue-next-turn", "none"].includes(capabilities.steering)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability steering is invalid`);
	}
	if (!["full", "partial", "none"].includes(capabilities.usageReporting)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability usageReporting is invalid`);
	}
	if (!["native-tool", "post-hoc-parse", "none"].includes(capabilities.structuredOutput)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability structuredOutput is invalid`);
	}
	if (!["cooperative-cwd", "remote-managed", "none"].includes(capabilities.workspaceIsolation)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability workspaceIsolation is invalid`);
	}
	if (!["omp-tools", "runtime-mode", "none"].includes(capabilities.readOnlyEnforcement)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability readOnlyEnforcement is invalid`);
	}
	if (!["in-memory", "persisted-session", "none"].includes(capabilities.resume)) {
		throw new TypeError(`registerTaskRuntime: runtime "${id}" capability resume is invalid`);
	}
}

/**
 * Fail closed on the thin-client boundary: an external runtime gets no OMP
 * prompts, no OMP model registry, no native revival, and no OMP focus.
 */
function assertExternalThinness(id: string, capabilities: TaskRuntimeCapabilities): void {
	if (capabilities.promptOwnership !== "remote") {
		throw new TypeError(
			`registerTaskRuntime: external runtime "${id}" must declare promptOwnership "remote" (core never injects OMP prompts or tools)`,
		);
	}
	if (capabilities.modelSelection === "omp-registry") {
		throw new TypeError(
			`registerTaskRuntime: external runtime "${id}" must not select models through the OMP registry; use "runtime-selector" or "none"`,
		);
	}
	if (capabilities.nativeRevival) {
		throw new TypeError(
			`registerTaskRuntime: external runtime "${id}" must declare nativeRevival false; core does not synthesize native-revivable transcripts`,
		);
	}
	if (capabilities.focusableSession) {
		throw new TypeError(`registerTaskRuntime: external runtime "${id}" must declare focusableSession false`);
	}
	if (capabilities.speculativeLaunch) {
		throw new TypeError(
			`registerTaskRuntime: external runtime "${id}" must declare speculativeLaunch false; v1 does not launch external runtimes speculatively`,
		);
	}
}

export class TaskRuntimeRegistry {
	static #global: TaskRuntimeRegistry | undefined;

	static global(): TaskRuntimeRegistry {
		return (TaskRuntimeRegistry.#global ??= new TaskRuntimeRegistry());
	}

	/** Test seam: drop every extension registration but keep the native runtime. */
	static resetGlobalForTests(): void {
		TaskRuntimeRegistry.#global = new TaskRuntimeRegistry();
	}

	readonly #runtimes = new Map<string, RegisteredRuntime>();
	/** Prior rows replaced or removed while an extension factory transaction is open; aborted only on commit. */
	readonly #pendingLifetimeAborts = new Map<string, RegisteredRuntime[]>();
	#nextGeneration = 1;

	constructor() {
		this.#runtimes.set(OMP_TASK_RUNTIME_ID, {
			id: OMP_TASK_RUNTIME_ID,
			runtime: NATIVE_RUNTIME,
			owner: CORE_OWNER,
			generation: this.#nextGeneration++,
			active: true,
			lifetime: new AbortController(),
		});
	}

	/** Register or replace a runtime. Built-in ids are reserved. */
	register(runtime: TaskRuntime, owner = CORE_OWNER, options?: { readonly deferPreviousAbort?: boolean }): void {
		assertRuntimeShape(runtime);
		if (RESERVED_RUNTIME_IDS.has(runtime.id) && owner !== CORE_OWNER) {
			throw new TaskRuntimeError("unsupported", `Runtime id "${runtime.id}" is reserved for OMP's built-in runtime`);
		}
		if (runtime.kind === "native" && owner !== CORE_OWNER) {
			throw new TaskRuntimeError(
				"unsupported",
				`Runtime "${runtime.id}" declares kind "native"; extensions may register only "external" runtimes`,
			);
		}
		if (runtime.kind === "external") assertExternalThinness(runtime.id, runtime.capabilities);
		const existing = this.#runtimes.get(runtime.id);
		if (existing && existing.owner !== owner) {
			throw new TaskRuntimeError(
				"unsupported",
				`Runtime id "${runtime.id}" is already registered by ${existing.owner}; a different owner cannot replace it.`,
			);
		}
		if (existing) {
			if (options?.deferPreviousAbort) this.#recordPendingLifetimeAbort(existing);
			else
				existing.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${runtime.id}" was replaced.`));
		}
		this.#runtimes.set(runtime.id, {
			id: runtime.id,
			runtime,
			owner,
			generation: this.#nextGeneration++,
			active: true,
			lifetime: new AbortController(),
		});
	}

	/** Remove `id` when `owner` registered it (core ids cannot be removed). */
	unregister(id: string, owner: string, options?: { readonly deferAbort?: boolean }): boolean {
		const existing = this.#runtimes.get(id);
		if (!existing || existing.owner === CORE_OWNER || existing.owner !== owner) return false;
		this.#runtimes.delete(id);
		if (options?.deferAbort) this.#recordPendingLifetimeAbort(existing);
		else existing.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${id}" was unloaded.`));
		return true;
	}

	#recordPendingLifetimeAbort(entry: RegisteredRuntime): void {
		const pending = this.#pendingLifetimeAborts.get(entry.id);
		if (pending) pending.push(entry);
		else this.#pendingLifetimeAborts.set(entry.id, [entry]);
	}

	/**
	 * Mark every extension registration active or inactive by owner. Suspending
	 * aborts that registration's lifetime, so in-flight spawns and control-plane
	 * children start no new work; re-enabling starts a fresh lifetime/generation.
	 */
	setActiveForOwners(isActive: (owner: string) => boolean): void {
		for (const entry of this.#runtimes.values()) {
			if (entry.owner === CORE_OWNER) continue;
			const active = isActive(entry.owner);
			if (entry.active === active) continue;
			entry.active = active;
			if (!active) {
				entry.lifetime.abort(
					new TaskRuntimeError(
						"unsupported",
						`Task runtime "${entry.runtime.id}" was suspended by its extension.`,
					),
				);
			} else {
				entry.lifetime = new AbortController();
			}
		}
	}

	/** Commit a factory transaction: abort every replaced or removed prior row exactly once. */
	commitPendingLifetimeAborts(): void {
		for (const [id, entries] of this.#pendingLifetimeAborts) {
			for (const entry of entries) {
				entry.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${id}" was replaced on commit.`));
			}
		}
		this.#pendingLifetimeAborts.clear();
	}

	/** Roll back the outermost factory transaction: abort rows that never became checkpoint rows. */
	abortPendingLifetimeAborts(): void {
		for (const [id, entries] of this.#pendingLifetimeAborts) {
			for (const entry of entries) {
				entry.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${id}" was rolled back.`));
			}
		}
		this.#pendingLifetimeAborts.clear();
	}

	/** Snapshot every row (core included) for an exact rollback of a failed extension factory. */
	checkpoint(): TaskRuntimeCheckpoint {
		return { entries: [...this.#runtimes.values()] };
	}

	/**
	 * Restore a {@link checkpoint} without re-registering or minting generations.
	 * Rows added by the failed factory are removed and their lifetimes aborted;
	 * checkpoint rows regain their exact active flag, generation, and lifetime.
	 */
	restore(checkpoint: TaskRuntimeCheckpoint): void {
		const checkpointEntries = new Set(checkpoint.entries);
		// A pending prior row that is itself a checkpoint row was restored untouched;
		// stop tracking it for a future commit. Prior rows from an outer transaction
		// stay pending so that transaction can still abort them on its own commit.
		for (const [id, entries] of this.#pendingLifetimeAborts) {
			const remaining = entries.filter(entry => !checkpointEntries.has(entry));
			if (remaining.length > 0) this.#pendingLifetimeAborts.set(id, remaining);
			else this.#pendingLifetimeAborts.delete(id);
		}
		const kept = new Set(checkpoint.entries.map(entry => entry.id));
		for (const [id, entry] of this.#runtimes) {
			if (kept.has(id)) continue;
			this.#runtimes.delete(id);
			if (entry.owner !== CORE_OWNER) {
				entry.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${id}" was rolled back.`));
			}
		}
		for (const entry of checkpoint.entries) {
			const current = this.#runtimes.get(entry.id);
			if (current && current !== entry) {
				current.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${entry.id}" was rolled back.`));
			}
			this.#runtimes.set(entry.id, entry);
		}
	}

	/** Snapshot of a live registration, including the lifetime its holders must observe. */
	binding(id: string): TaskRuntimeLiveBinding | undefined {
		const entry = this.#runtimes.get(id);
		if (!entry?.active) return undefined;
		return {
			runtime: entry.runtime,
			owner: entry.owner,
			generation: entry.generation,
			signal: entry.lifetime.signal,
		};
	}

	/** Remove every extension registration, keeping core runtimes; returns them for disposal. */
	clearExtensions(): readonly TaskRuntime[] {
		const removed: TaskRuntime[] = [];
		for (const [id, entry] of this.#runtimes) {
			if (entry.owner === CORE_OWNER) continue;
			removed.push(entry.runtime);
			this.#runtimes.delete(id);
			entry.lifetime.abort(new TaskRuntimeError("unsupported", `Task runtime "${id}" was unloaded.`));
		}
		this.abortPendingLifetimeAborts();
		return removed;
	}

	get(id: string): TaskRuntime | undefined {
		return this.binding(id)?.runtime;
	}

	require(id: string): TaskRuntime {
		const runtime = this.get(id);
		if (runtime) return runtime;
		const available = this.list()
			.map(runtime => runtime.id)
			.join(", ");
		throw new TaskRuntimeError(
			"preflight",
			`Unknown task runtime "${id}". Registered runtimes: ${available || "none"}.`,
		);
	}

	has(id: string): boolean {
		return this.binding(id) !== undefined;
	}

	list(): readonly TaskRuntime[] {
		return [...this.#runtimes.values()].filter(entry => entry.active).map(entry => entry.runtime);
	}

	/** Registered ids in registration order (native first). */
	ids(): readonly string[] {
		return [...this.#runtimes.entries()].filter(([, entry]) => entry.active).map(([id]) => id);
	}
}
