import type { ToolSession } from "../tools";

export type EvalSessionSource = Pick<ToolSession, "cwd" | "getSessionFile">;

const ephemeralSessionIds = new WeakMap<ToolSession, string>();

export function getEphemeralSessionId(session: ToolSession): string {
	let generated = ephemeralSessionIds.get(session);
	if (!generated) {
		generated = `ephemeral:${crypto.randomUUID()}`;
		ephemeralSessionIds.set(session, generated);
	}
	return generated;
}

export function resolveSessionHandleScope(session: ToolSession): string {
	const explicit = session.getEvalKernelOwnerId?.() ?? session.getSessionId?.() ?? session.getSessionFile?.();
	return explicit || getEphemeralSessionId(session);
}

export function defaultEvalSessionId(session: EvalSessionSource): string {
	const sessionFile = session.getSessionFile?.() ?? undefined;
	return sessionFile ? `session:${sessionFile}:cwd:${session.cwd}` : `cwd:${session.cwd}`;
}
