import { hasV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import type { ToolSession } from "../../tools";
import type {
	BackendAvailability,
	ExecutorBackend,
	ExecutorBackendExecOptions,
	ExecutorBackendResult,
} from "../backend";
import { namespaceSessionId as sharedNamespace } from "../backend-helpers";
import type { BackendProbeOptions } from "../probe";
import { getEphemeralSessionId } from "../session-id";
import { executeV8 } from "./executor";

const V8_SESSION_PREFIX = "v8:";
export function namespaceSessionId(sessionId: string): string {
	return sharedNamespace(sessionId, V8_SESSION_PREFIX);
}

function resolveIsolatedV8SessionId(session: ToolSession): string {
	const sessionFile = session.getSessionFile?.();
	const evalId = session.getEvalSessionId?.();
	// When backed by a session file, or given an explicit non-cwd eval id, use it.
	// For fileless sessions (where SDK's defaultEvalSessionId returns `cwd:<dir>`),
	// isolate per-session via sessionId / evalKernelOwnerId / ephemeral UUID so two
	// in-memory sessions in the same directory never share one V8 isolate.
	if (evalId && (sessionFile || !evalId.startsWith("cwd:"))) {
		return evalId;
	}
	const unique = sessionFile ?? session.getSessionId?.() ?? session.getEvalKernelOwnerId?.();
	return unique || getEphemeralSessionId(session);
}

/** Resolve the retained V8 isolate kernel identity owned by a tool session. */
export function resolveV8KernelIdentity(session: ToolSession): {
	sessionKey: string;
	ownerId: string | undefined;
} {
	return {
		sessionKey: namespaceSessionId(resolveIsolatedV8SessionId(session)),
		ownerId: session.getEvalKernelOwnerId?.() ?? undefined,
	};
}

export default {
	id: "v8",
	label: "V8 Sandbox",
	highlightLang: "javascript",

	async checkAvailability(_session: ToolSession, _opts?: BackendProbeOptions): Promise<BackendAvailability> {
		if (hasV8EvalBinary()) return { ok: true };
		return {
			ok: false,
			reason:
				"Sandboxed V8 eval binary (omp_v8_eval) is unavailable on this platform. Build it with `bun run build:v8` or reinstall @oh-my-pi/pi-natives.",
		};
	},
	async execute(code: string, opts: ExecutorBackendExecOptions): Promise<ExecutorBackendResult> {
		return await executeV8(code, opts, resolveV8KernelIdentity(opts.session));
	},
} satisfies ExecutorBackend;
