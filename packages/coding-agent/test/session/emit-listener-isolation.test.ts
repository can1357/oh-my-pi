// #emit listener isolation in Agent and AgentSession: a throwing or rejecting listener must not
// keep later listeners from the event, and an async rejection must not become unhandled.
import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { sonnet } from "../helpers/agent-session-8";

interface Emitter {
	subscribe(listener: () => unknown): unknown;
	emit(): void;
	dispose(): Promise<void>;
}

const emitters: Record<string, () => Emitter> = {
	Agent: () => {
		const agent = new Agent();
		return {
			subscribe: listener => agent.subscribe(listener),
			emit: () =>
				agent.emitExternalEvent({ type: "tool_execution_start", toolCallId: "p", toolName: "probe", args: {} }),
			dispose: async () => {},
		};
	},
	AgentSession: () => {
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet(), systemPrompt: ["t"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage(), undefined, { cacheDbPath: ":memory:" }),
		});
		return {
			subscribe: listener => session.subscribe(listener),
			emit: () => session.emitNotice("info", "probe", "test"),
			dispose: () => session.dispose(),
		};
	},
};

let emitter: Emitter | undefined;
afterEach(async () => {
	await emitter?.dispose();
	emitter = undefined;
});

describe.each(Object.keys(emitters))("%s.#emit", name => {
	it.each([
		["throws synchronously", false],
		["rejects asynchronously", true],
	])("delivers to later listeners when an earlier one %s", async (_label, isAsync) => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			emitter = emitters[name]();
			const calls: string[] = [];
			const boom = () => {
				calls.push("A");
				throw new Error("listener A boom");
			};
			emitter.subscribe(isAsync ? async () => boom() : boom);
			emitter.subscribe(() => calls.push("B"));
			emitter.emit();
			// unhandledRejection fires on a later macrotask; no signal exists to await.
			await Bun.sleep(10);
			expect(calls).toEqual(["A", "B"]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});
