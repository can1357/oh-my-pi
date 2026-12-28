import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { RpcOpenSessionSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** AgentSession stand-in whose session transitions run against a real SessionManager. */
export function sessionOver(manager: SessionManager): { session: RpcOpenSessionSession; transitions: string[] } {
	const transitions: string[] = [];
	const session: RpcOpenSessionSession = {
		get sessionFile() {
			return manager.getSessionFile();
		},
		sessionManager: manager,
		get messages(): AgentMessage[] {
			return manager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		},
		model: undefined,
		async setModel() {
			transitions.push("setModel");
			return { switched: true };
		},
		async newSession(options) {
			transitions.push("new");
			await manager.newSession(options);
			return true;
		},
		async switchSession(sessionPath) {
			transitions.push("switch");
			await manager.setSessionFile(sessionPath);
			return true;
		},
	};
	return { session, transitions };
}

/** Wait (bounded) for the transport's per-message writer lock to clear before closing; closing while held rejects. */
export async function closeTransport(writable: WritableStream<unknown>): Promise<void> {
	for (let i = 0; i < 100 && writable.locked; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
	await Promise.allSettled([writable.close()]);
}
