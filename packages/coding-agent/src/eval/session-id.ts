import type { ToolSession } from "../tools";

export type EvalSessionSource = Pick<ToolSession, "cwd" | "getSessionFile">;
/** Session accessors used to derive an isolated kernel identity. */
export type IsolatedKernelIdentitySource = Pick<
	ToolSession,
	"getSessionFile" | "getEvalSessionId" | "getSessionId" | "getEvalKernelOwnerId"
>;

const ephemeralSessionIds = new WeakMap<object, string>();

/** Stable per-object random session id for sessions with no persistent identity. */
export function getEphemeralSessionId(session: object): string {
	let generated = ephemeralSessionIds.get(session);
	if (!generated) {
		generated = `ephemeral:${crypto.randomUUID()}`;
		ephemeralSessionIds.set(session, generated);
	}
	return generated;
}

/** Resolve the id that keys a session's isolated kernel. */
export function resolveIsolatedSessionId(session: IsolatedKernelIdentitySource): string {
	const sessionFile = session.getSessionFile?.() || undefined;
	const evalId = session.getEvalSessionId?.() || undefined;
	// When backed by a session file, or given an explicit non-cwd eval id, use it.
	// For fileless sessions (where SDK's defaultEvalSessionId returns `cwd:<dir>`),
	// isolate per-session via sessionId / evalKernelOwnerId / ephemeral UUID so two
	// in-memory sessions in the same directory never share one isolated kernel.
	if (evalId && (sessionFile || !evalId.startsWith("cwd:"))) {
		return evalId;
	}
	const unique =
		sessionFile ?? (session.getSessionId?.() || undefined) ?? (session.getEvalKernelOwnerId?.() || undefined);
	return unique ?? getEphemeralSessionId(session);
}

/** Resolve the scope key isolating completion handles, batches, and workpools per session. */
export function resolveSessionHandleScope(session: ToolSession): string {
	return (
		(session.getEvalKernelOwnerId?.() || undefined) ??
		(session.getSessionId?.() || undefined) ??
		(session.getSessionFile?.() || undefined) ??
		getEphemeralSessionId(session)
	);
}

export function defaultEvalSessionId(session: EvalSessionSource): string {
	const sessionFile = session.getSessionFile?.() ?? undefined;
	return sessionFile ? `session:${sessionFile}:cwd:${session.cwd}` : `cwd:${session.cwd}`;
}
