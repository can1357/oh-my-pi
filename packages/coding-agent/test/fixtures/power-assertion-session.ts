/**
 * Drives AgentSession's real sleep-prevention path in a process of its own (bun test disables it) and prints the
 * trace of acquires, releases and the hold each probe observed as JSON. `argv[2]` picks the scenario:
 * - `pause`: the agent parks on a process pause, the mode changes while parked, then work resumes.
 * - `user-wait`: a dialog waits for the user alone, then beside a running tool call.
 */
import { spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentPauseGate, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as power from "@oh-my-pi/pi-coding-agent/session/power-assertion-backend";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPowerSleepPrevention } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const events: Array<[string, string | null]> = [];
let held: string | null = null;
const start = spyOn(power, "startPowerAssertion").mockImplementation(options => {
	const mode = options.display ? "display" : "idle";
	held = mode;
	events.push(["acquire", mode]);
	return {
		stop() {
			events.push(["release", mode]);
			held = null;
		},
	};
});

const schema = type({});
function tool(name: string, run: () => Promise<void>): AgentTool<typeof schema> {
	return {
		name,
		label: name,
		description: name,
		parameters: schema,
		async execute() {
			await run();
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	};
}
const call = (...names: string[]): MockResponse => ({
	content: names.map(name => ({ type: "toolCall" as const, name, arguments: {} })),
	stopReason: "toolUse",
});

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Missing bundled test model");
const auth = createInMemoryAuthStorage();
auth.keys.setRuntime("anthropic", "test-key");
using tempDir = TempDir.createSync("omp-power-session-");

function createSession(tools: AgentTool<typeof schema>[], responses: MockResponse[]) {
	const mock = createMockModel({ responses: [...responses, { content: ["finished"] }] });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Power assertion probe"], tools, messages: [] },
		convertToLlm,
		streamFn: (m, c, o) => mock.stream(m, c, o),
	});
	const settings = Settings.isolated({ "compaction.enabled": false, "power.sleepPrevention": "idle" });
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		modelRegistry: new ModelRegistry(auth, tempDir.join("models.yml")),
		settings,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	return { agent, session, settings };
}

/** Parks the agent on a process pause before its tool runs and changes the mode while parked. */
async function pause(): Promise<void> {
	const probe = tool("probe", async () => {
		events.push(["tool", held]);
	});
	const { agent, session, settings } = createSession([probe], [call("probe")]);
	const parked = Promise.withResolvers<void>();
	const originalWait = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	const wait = spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve();
		return originalWait(signal);
	});
	let pauseInjected = false;
	const unsubscribe = agent.subscribe(event => {
		if (event.type === "message_start" && event.message.role === "assistant" && !pauseInjected) {
			pauseInjected = true;
			events.push(["request-pause", held]);
			agentPauseGate.pause();
		}
	});
	let running: Promise<unknown> | undefined;
	try {
		running = session.prompt("Run the probe");
		await parked.promise;
		events.push(["parked", held]);
		cfgPowerSleepPrevention.override(settings, "display");
		events.push(["changed-setting", held]);
		agentPauseGate.resume();
		await running;
		events.push(["settled", held]);
	} finally {
		agentPauseGate.resume();
		await session.abort();
		await running?.catch(() => undefined);
		unsubscribe();
		wait.mockRestore();
		await session.dispose();
	}
}

/**
 * Opens a dialog from an `ask` call alone, then beside a `work` call still running; the dialog lets the work finish
 * before the user answers.
 */
async function userWait(): Promise<void> {
	let work: { release: () => void; ended: Promise<void> } | undefined;
	const ask = tool("ask", async () => {
		await session.waitForUser(async () => {
			events.push(["dialog", held]);
			if (!work) return;
			work.release();
			await work.ended;
			events.push(["work-ended", held]);
		});
		events.push(["answered", held]);
	});
	const ended = Promise.withResolvers<void>();
	const build = tool("work", async () => {
		const gate = Promise.withResolvers<void>();
		work = { release: gate.resolve, ended: ended.promise };
		events.push(["work", held]);
		await gate.promise;
	});
	const { agent, session } = createSession([ask, build], [call("ask"), call("work", "ask")]);
	const unsubscribe = agent.subscribe(event => {
		if (event.type === "tool_execution_end" && event.toolName === "work") ended.resolve();
	});
	try {
		await session.prompt("Ask the user");
		events.push(["settled", held]);
	} finally {
		unsubscribe();
		await session.dispose();
	}
}

try {
	if (process.argv[2] === "pause") await pause();
	else if (process.argv[2] === "user-wait") await userWait();
	else throw new Error(`Unknown scenario: ${process.argv[2]}`);
	process.stdout.write(JSON.stringify(events));
} finally {
	start.mockRestore();
	auth.close();
}
