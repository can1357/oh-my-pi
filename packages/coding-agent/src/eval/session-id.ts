import type { ToolSession } from "../tools";

export type EvalSessionSource = Pick<ToolSession, "cwd" | "getSessionFile">;
export type V8KernelIdentitySource = Pick<
	ToolSession,
	"getSessionFile" | "getEvalSessionId" | "getSessionId" | "getEvalKernelOwnerId"
>;

const ephemeralSessionIds = new WeakMap<object, string>();

export function getEphemeralSessionId(session: object): string {
	let generated = ephemeralSessionIds.get(session);
	if (!generated) {
		generated = `ephemeral:${crypto.randomUUID()}`;
		ephemeralSessionIds.set(session, generated);
	}
	return generated;
}

export function resolveIsolatedV8SessionId(session: V8KernelIdentitySource): string {
	const sessionFile = session.getSessionFile?.() || undefined;
	const evalId = session.getEvalSessionId?.() || undefined;
	// When backed by a session file, or given an explicit non-cwd eval id, use it.
	// For fileless sessions (where SDK's defaultEvalSessionId returns `cwd:<dir>`),
	// isolate per-session via sessionId / evalKernelOwnerId / ephemeral UUID so two
	// in-memory sessions in the same directory never share one V8 isolate.
	if (evalId && (sessionFile || !evalId.startsWith("cwd:"))) {
		return evalId;
	}
	const unique =
		sessionFile ?? (session.getSessionId?.() || undefined) ?? (session.getEvalKernelOwnerId?.() || undefined);
	return unique ?? getEphemeralSessionId(session);
}

export function resolveSessionHandleScope(session: ToolSession): string {
	const explicit = session.getEvalKernelOwnerId?.() ?? session.getSessionId?.() ?? session.getSessionFile?.();
	return explicit || getEphemeralSessionId(session);
}

export function defaultEvalSessionId(session: EvalSessionSource): string {
	const sessionFile = session.getSessionFile?.() ?? undefined;
	return sessionFile ? `session:${sessionFile}:cwd:${session.cwd}` : `cwd:${session.cwd}`;
}
