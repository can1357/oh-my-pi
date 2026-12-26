import type { ToolSession } from "../../tools";
import {
	type BackendAvailability,
	type ExecutorBackend,
	type ExecutorBackendExecOptions,
	type ExecutorBackendResult,
	prepareEvalUrlRoots,
} from "../backend";
import { namespaceSessionId as sharedNamespace, toExecutorBackendResult } from "../backend-helpers";
import { defaultEvalSessionId } from "../session-id";
import { executeJs } from "./executor";

const JS_SESSION_PREFIX = "js:";

export function namespaceSessionId(sessionId: string): string {
	return sharedNamespace(sessionId, JS_SESSION_PREFIX);
}

/** Resolve the retained JavaScript kernel identity owned by a tool session. */
export function resolveJsKernelIdentity(session: ToolSession): {
	sessionKey: string;
	ownerId: string | undefined;
} {
	return {
		sessionKey: namespaceSessionId(session.getEvalSessionId?.() ?? defaultEvalSessionId(session)),
		ownerId: session.getEvalKernelOwnerId?.() ?? undefined,
	};
}

export default {
	id: "js",
	label: "JavaScript",
	highlightLang: "javascript",

	async checkAvailability(_session: ToolSession): Promise<BackendAvailability> {
		return { ok: true };
	},

	async execute(code: string, opts: ExecutorBackendExecOptions): Promise<ExecutorBackendResult> {
		const identity = resolveJsKernelIdentity(opts.session);
		const urlRoots = prepareEvalUrlRoots(opts.session);
		const result = await executeJs(code, {
			cwd: opts.cwd,
			idleTimeoutMs: opts.idleTimeoutMs,
			signal: opts.signal,
			sessionId: identity.sessionKey,
			kernelOwnerId: identity.ownerId,
			sessionFile: opts.sessionFile,
			filename: opts.filename,
			packages: opts.packages,
			environment: opts.environment,
			reset: opts.reset,
			onChunk: opts.onChunk,
			onStatus: opts.onStatus,
			onFileChange: opts.onFileChange,
			parentToolCallId: opts.parentToolCallId,
			session: opts.session,
			localRoots: urlRoots.localRoots,
			pendingUrlRoots: urlRoots.pendingUrlRoots,
			awaitUrlRoot: urlRoots.awaitUrlRoot,
		});
		return toExecutorBackendResult(result);
	},
} satisfies ExecutorBackend;
