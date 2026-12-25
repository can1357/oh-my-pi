import { vi } from "bun:test";
import {
	type TanContext,
	TanCommandController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

/** Dispatches `/tan` from `parent` without starting its background job; the returned function runs that job to its end. */
export async function dispatchTan(parent: AgentSession, work = "Check the deploy host"): Promise<() => Promise<void>> {
	const manager = parent.asyncJobManager;
	if (!manager) throw new Error("Missing async job manager");
	let runJob: (() => Promise<void>) | undefined;
	const register = vi.spyOn(manager, "register").mockImplementation((_type, _label, run) => {
		runJob = async () => {
			await run({
				jobId: "tan-test",
				signal: new AbortController().signal,
				reportProgress: async () => {},
				markRunning: () => {},
			});
		};
		return "tan-test";
	});
	// Naming the clone asks a small model, which would take a scripted reply.
	const title = vi.spyOn(parent, "generateTitle").mockResolvedValue(null);
	const context: TanContext = {
		session: parent,
		sessionManager: parent.sessionManager,
		settings: parent.settings,
		showError: message => {
			throw new Error(message);
		},
		showStatus: () => {},
		dispatchTangent: () => ({ start: () => {}, [Symbol.dispose]: () => {} }),
	};
	try {
		await new TanCommandController(context).start(work);
	} finally {
		register.mockRestore();
		title.mockRestore();
	}
	if (!runJob) throw new Error("Tan did not register its job");
	return runJob;
}
