import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { daemonClient } from "../src/daemon/client";
import { SESSION_LEASES_KIND } from "../src/session/move-control";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
	if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
	closeSessionIndex();
});

/** A persisted session whose history ran `eval`, as the live `omp acp` process left it. */
async function seedEvalSession(cwd: string): Promise<SessionManager> {
	const source = SessionManager.create(cwd);
	source.appendMessage(userMessage("use eval"));
	const call = { type: "toolCall" as const, id: "eval-1", name: "eval", arguments: { code: "print(6*7)" } };
	source.appendMessage(assistantMessage([call], { stopReason: "toolUse" }));
	source.appendMessage({
		role: "toolResult",
		toolCallId: "eval-1",
		toolName: "eval",
		content: [{ type: "text", text: "42" }],
		isError: false,
		timestamp: Date.now(),
	});
	source.appendMessage(assistantMessage("42"));
	await source.flush();
	return source;
}

/** An ACP agent whose sessions are real, eval-capable AgentSessions with no running kernel. */
function evalCapableAgent(): AcpAgent {
	const connection = {
		sessionUpdate: async () => {},
		extNotification: async () => {},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	return new AcpAgent(connection, async cwd => {
		const sessionManager = SessionManager.create(cwd);
		return harness.create({
			mock: { provider: "anthropic", handler: { content: ["OK"] } },
			sessionManager,
			config: {
				evalToolSession: {
					cwd,
					hasUI: false,
					settings: Settings.isolated(),
					getSessionFile: () => sessionManager.getSessionFile() ?? null,
					getSessionSpawns: () => null,
					getEvalSessionId: () => "acp-fork",
				},
			},
		}).session;
	});
}

// #22860: forking a session another live process writes must not write to its file; the snapshot
// the fork's rebuild appends belongs to the fork.
it("forks a session another process holds the publish lease on without writing to it", async () => {
	await using _daemon = await IsolatedDaemon.running();
	setAgentDir(harness.tempDir.join("agent"));
	const cwd = harness.cwd;
	const source = await seedEvalSession(cwd);
	const sourceFile = source.getSessionFile()!;
	await source.close();
	const before = await Bun.file(sourceFile).text();

	const params = { profile: getSessionsDir(), key: `publish:${sourceFile}` };
	const peer = await daemonClient();
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	const agent = evalCapableAgent();
	try {
		const forked = await agent.unstable_forkSession({ sessionId: source.getSessionId(), cwd, mcpServers: [] });
		expect(forked.sessionId).not.toBe(source.getSessionId());
		expect(await Bun.file(sourceFile).text()).toBe(before);

		const forkFile = (await SessionManager.list(cwd)).find(info => info.id === forked.sessionId)!.path;
		const fork = await SessionManager.open(forkFile);
		expect(fork.getHeader()?.parentSession).toBe(source.getSessionId());
		expect(
			fork.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "eval-state-context"),
		).toBe(true);
		await fork.close();
	} finally {
		await agent.dispose();
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
	expect(await Bun.file(sourceFile).text()).toBe(before);
}, 15_000);
