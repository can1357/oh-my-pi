import { namespaceSessionId as namespaceJsSessionId } from "./js";
import { disposeVmContextsByOwner } from "./js/context-manager";
import { namespaceSessionId as namespacePythonSessionId } from "./py";
import { disposeKernelSessionsByOwner } from "./py/executor";
import { namespaceSessionId as namespaceV8SessionId } from "./v8";
import { disposeV8IsolatesByOwner } from "./v8/context-manager";

export * from "./backend";
export { default as jsBackend } from "./js";
export * from "./preludes";
export { default as pythonBackend } from "./py";
export * from "./state";
export * from "./types";
export { default as v8Backend, resolveV8KernelIdentity } from "./v8";

export async function disposeEvalKernelsByOwner(
	ownerId: string,
	options?: { keepSessionId?: string; keepV8SessionKey?: string },
): Promise<void> {
	const keepSessionId = options?.keepSessionId;
	const keepV8SessionId =
		options?.keepV8SessionKey !== undefined
			? namespaceV8SessionId(options.keepV8SessionKey)
			: keepSessionId === undefined
				? undefined
				: namespaceV8SessionId(keepSessionId);
	const results = await Promise.allSettled([
		disposeKernelSessionsByOwner(
			ownerId,
			keepSessionId === undefined ? undefined : { keepSessionId: namespacePythonSessionId(keepSessionId) },
		),
		disposeVmContextsByOwner(
			ownerId,
			keepSessionId === undefined ? undefined : { keepSessionId: namespaceJsSessionId(keepSessionId) },
		),
		disposeV8IsolatesByOwner(ownerId, keepV8SessionId === undefined ? undefined : { keepSessionId: keepV8SessionId }),
	]);
	const errors: unknown[] = [];
	for (const result of results) {
		if (result.status === "rejected") errors.push(result.reason);
	}
	if (errors.length > 0) {
		throw new AggregateError(errors, "Failed to dispose one or more eval kernels");
	}
}
