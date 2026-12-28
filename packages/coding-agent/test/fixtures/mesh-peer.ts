import { closeDaemonClient } from "../../src/daemon/client";
import { daemonDir } from "../../src/daemon/paths";
import { IrcBus } from "../../src/irc/bus";
import { AgentMesh } from "../../src/irc/mesh-link";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";

/** A real mesh link for a fixed, in-memory session without a model or tools. */
export function joinMesh(): AgentMesh {
	const project = daemonDir();
	return new AgentMesh(project, {
		sessionManager: {
			onSessionNameChanged: () => () => {},
			onLocationChanged: () => () => {},
			getSessionFile: () => undefined,
			getSessionId: () => String(process.pid),
			getSessionName: () => undefined,
			getCwd: () => project,
		},
		registerSessionChangeCallback: () => () => {},
	} as unknown as AgentSession);
}

if (import.meta.main) {
	AgentRegistry.global().register({
		id: "Remote",
		displayName: "Remote",
		kind: "sub",
		session: null,
		status: "running",
	});
	IrcBus.global().attachReceiver("Remote", message => {
		process.stdout.write(`${message.body}\n`);
	});
	let mesh: AgentMesh | undefined;
	process.stdout.write("ready\n");
	try {
		for await (const _line of console) mesh ??= joinMesh();
	} finally {
		mesh?.stop();
		await closeDaemonClient();
	}
}
