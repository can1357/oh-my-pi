import { toError, withTimeout } from "@oh-my-pi/pi-utils";
import type { ExtensionRunner } from "../extensibility/extensions/runner";
import { namespaceSessionId as namespaceJsSessionId } from "./js";
import { disposeVmContextsByOwner } from "./js/context-manager";
import { type EvalBackendDefinition, type EvalBackendHost, getEvalBackendHost } from "./plugin-host";
import { namespaceSessionId as namespacePythonSessionId } from "./py";
import { disposeKernelSessionsByOwner } from "./py/executor";
import type { IsolatedKernelIdentitySource } from "./session-id";

/** Default ceiling on one plugin backend's `disposeByOwner`, so a hung hook cannot stall session teardown. */
const PLUGIN_DISPOSE_TIMEOUT_MS = 2_000;

/** Options for {@link disposeEvalKernelsByOwner}. */
export interface DisposeEvalKernelsOptions {
	keepSessionId?: string;
	keepSession?: IsolatedKernelIdentitySource;
	extensionRunner?: ExtensionRunner;
	/** Ceiling in milliseconds on each plugin backend's `disposeByOwner`; defaults to 2000. */
	pluginDisposeTimeoutMs?: number;
}

/** A plugin eval backend definition that declares a retained-kernel cleanup hook. */
type DisposableEvalBackend = EvalBackendDefinition & Required<Pick<EvalBackendDefinition, "disposeByOwner">>;

function hasDisposer(definition: EvalBackendDefinition): definition is DisposableEvalBackend {
	return definition.disposeByOwner !== undefined;
}

/** Names the backend whose cleanup hook failed, keeping the plugin's own error as the cause. */
function attributeDisposeFailure(definition: EvalBackendDefinition, error: unknown): Error {
	return new Error(`Eval backend "${definition.id}" disposeByOwner failed: ${toError(error).message}`, {
		cause: error,
	});
}

/** Runs one plugin backend's cleanup hook bounded by `timeoutMs`; failures and timeouts name the backend. */
async function disposePluginBackend(
	definition: DisposableEvalBackend,
	ownerId: string,
	keepOptions: { keepSession?: IsolatedKernelIdentitySource } | undefined,
	host: EvalBackendHost,
	timeoutMs: number,
): Promise<void> {
	let pending: Promise<void>;
	try {
		// Called before the first `await`, in the caller's tick: a backend picks the kernels it releases
		// synchronously (see `EvalRunner.releaseStaleKernels`), and `definition` stays the receiver.
		pending = Promise.resolve(definition.disposeByOwner(ownerId, keepOptions, host));
	} catch (error) {
		throw attributeDisposeFailure(definition, error);
	}
	await withTimeout(
		pending.catch((error: unknown) => {
			throw attributeDisposeFailure(definition, error);
		}),
		timeoutMs,
		`Eval backend "${definition.id}" disposeByOwner timed out after ${timeoutMs}ms`,
	);
}

/** Dispose retained kernels across built-in and registered plugin eval backends for `ownerId`. */
export async function disposeEvalKernelsByOwner(ownerId: string, options?: DisposeEvalKernelsOptions): Promise<void> {
	const keepSessionId = options?.keepSessionId;
	// Loaded extensions include suspended ones, whose retained kernels still need cleanup.
	// Deduplicated by definition: one object registered twice is disposed once, and each keeps its own receiver.
	const pluginBackends = new Set<DisposableEvalBackend>();
	for (const extension of options?.extensionRunner?.getLoadedExtensions() ?? []) {
		for (const definition of extension.evalBackends?.values() ?? []) {
			if (hasDisposer(definition)) pluginBackends.add(definition);
		}
	}
	const tasks: Array<Promise<void>> = [
		disposeKernelSessionsByOwner(
			ownerId,
			keepSessionId ? { keepSessionId: namespacePythonSessionId(keepSessionId) } : undefined,
		),
		disposeVmContextsByOwner(
			ownerId,
			keepSessionId ? { keepSessionId: namespaceJsSessionId(keepSessionId) } : undefined,
		),
	];
	if (pluginBackends.size > 0) {
		const host = getEvalBackendHost();
		const keepOptions = options?.keepSession ? { keepSession: options.keepSession } : undefined;
		const timeoutMs = options?.pluginDisposeTimeoutMs ?? PLUGIN_DISPOSE_TIMEOUT_MS;
		for (const definition of pluginBackends) {
			tasks.push(disposePluginBackend(definition, ownerId, keepOptions, host, timeoutMs));
		}
	}
	const results = await Promise.allSettled(tasks);
	const errors: unknown[] = [];
	for (const result of results) {
		if (result.status === "rejected") errors.push(result.reason);
	}
	if (errors.length > 0) {
		throw new AggregateError(errors, "Failed to dispose one or more eval kernels");
	}
}
