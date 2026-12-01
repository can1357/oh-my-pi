/**
 * Process-wide task-runtime registry.
 *
 * Core owns `"omp"`; extensions register `"external"` runtimes through
 * `pi.registerTaskRuntime`. Registrations are process-wide because a task
 * spawn may originate from any session; `unregisterTaskRuntime` removes the
 * extension's entry when its factory fails to load or the extension unloads.
 */
import { logger } from "@oh-my-pi/pi-utils";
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
	readonly runtime: TaskRuntime;
	readonly owner: string;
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

	constructor() {
		this.#runtimes.set(OMP_TASK_RUNTIME_ID, { runtime: NATIVE_RUNTIME, owner: CORE_OWNER });
	}

	/** Register or replace a runtime. Built-in ids are reserved. */
	register(runtime: TaskRuntime, owner = CORE_OWNER): void {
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
			logger.warn("Task runtime registration replaced another owner's runtime", {
				id: runtime.id,
				previousOwner: existing.owner,
				nextOwner: owner,
			});
		}
		this.#runtimes.set(runtime.id, { runtime, owner });
	}

	/** Remove `id` when `owner` registered it (core ids cannot be removed). */
	unregister(id: string, owner: string): boolean {
		const existing = this.#runtimes.get(id);
		if (!existing || existing.owner === CORE_OWNER || existing.owner !== owner) return false;
		this.#runtimes.delete(id);
		return true;
	}

	get(id: string): TaskRuntime | undefined {
		return this.#runtimes.get(id)?.runtime;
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
		return this.#runtimes.has(id);
	}

	list(): readonly TaskRuntime[] {
		return [...this.#runtimes.values()].map(entry => entry.runtime);
	}

	/** Registered ids in registration order (native first). */
	ids(): readonly string[] {
		return [...this.#runtimes.keys()];
	}
}
